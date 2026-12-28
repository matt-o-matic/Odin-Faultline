import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  CONTRACT_VERSION,
  DeviceReleaseStateSchema,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";
import { sealToken } from "./sealed-token.js";
import {
  POSTGRES_TEST_DISPLAY_SECRET,
  brokerStore,
  document,
  enroll,
  enrollmentBegin,
  ids,
  observedError,
  p256Key,
  records,
  withSearchPath,
} from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
let backend: PostgresStateBackend;
let store: BrokerStore;
const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const alphaOrganization = `org_alpha_${runId}`;
const betaOrganization = `org_beta_${runId}`;
const displaySecret = POSTGRES_TEST_DISPLAY_SECRET;

integration("PostgreSQL canonical state", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
  });

  afterAll(async () => backend?.close());

  it("persists tenant-partitioned incidents and outbox messages across a broker restart", async () => {
    await store.recordError(observedError(alphaOrganization, "alpha-service"));
    await store.recordError(observedError(betaOrganization, "beta-service"));
    expect((await store.listIncidents({ organizationId: alphaOrganization, page: 1, pageSize: 20, sort: "newest" })).items.map((item) => item.error.service)).toEqual(["alpha-service"]);
    await backend.close();

    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    expect((await store.listIncidents({ organizationId: betaOrganization, page: 1, pageSize: 20, sort: "newest" })).items.map((item) => item.error.service)).toEqual(["beta-service"]);
    const outbox = await backend.claimOutbox(100);
    expect(outbox.some((item) => item.organizationId === alphaOrganization && item.topic === "incidents.created")).toBe(true);
    expect(outbox.some((item) => item.organizationId === betaOrganization && item.topic === "incidents.created")).toBe(true);
    const byClaim = new Map<string, typeof outbox>();
    for (const item of outbox) byClaim.set(item.claimToken, [...(byClaim.get(item.claimToken) ?? []), item]);
    for (const [claim, items] of byClaim) await backend.acknowledgeOutbox(claim, items.map((item) => item.sequence));
  });

  it("serializes OIDC replay and portal-session rotation across brokers", async () => {
    const organizationId = `org_identity_${runId}`;
    const otherOrganizationId = `org_identity_other_${runId}`;
    let peerBackend = new PostgresStateBackend(databaseUrl!);
    let peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      const authorization = await store.beginOidcAuthorization({
        issuer: "https://identity.example.test",
        clientId: "faultline-browser",
        redirectUri: "https://faultline.example.test/api/auth/oidc/callback",
        returnTo: "/incidents",
        protectedPayload: sealToken({
          codeVerifier: "postgres-verifier",
          nonce: "postgres-nonce",
        }, displaySecret),
      });
      const consumptions = await Promise.allSettled([
        store.consumeOidcAuthorization(authorization.state),
        peerStore.consumeOidcAuthorization(authorization.state),
      ]);
      expect(consumptions.filter(
        (result) => result.status === "fulfilled",
      )).toHaveLength(1);

      const memberships = await Promise.all([
        store.establishTenantMembership({
          organizationId,
          issuer: "https://identity.example.test",
          subject: "postgres-user",
          displayName: "PostgreSQL User",
          providerRoles: ["viewer"],
        }),
        peerStore.establishTenantMembership({
          organizationId,
          issuer: "https://identity.example.test",
          subject: "postgres-user",
          displayName: "PostgreSQL User",
          providerRoles: ["viewer"],
        }),
      ]);
      expect(new Set(memberships.map(
        (membership) => membership.membershipId,
      )).size).toBe(1);
      expect(await store.listTenantMemberships(organizationId))
        .toHaveLength(1);
      expect(await store.setTenantMembershipRoles(
        organizationId,
        memberships[0]!.membershipId,
        ["operator"],
        "oidc:tenant-admin",
      )).toMatchObject({
        roles: ["operator"],
        providerRoles: ["viewer"],
        roleSource: "broker",
      });
      await peerStore.establishTenantMembership({
        organizationId,
        issuer: "https://identity.example.test",
        subject: "postgres-user",
        displayName: "PostgreSQL User",
        providerRoles: ["approver"],
      });
      expect((await store.listTenantMemberships(organizationId))[0])
        .toMatchObject({
          roles: ["operator"],
          providerRoles: ["approver"],
          roleSource: "broker",
        });
      expect(await peerStore.restoreTenantMembershipProviderRoles(
        organizationId,
        memberships[0]!.membershipId,
        "oidc:tenant-admin",
      )).toMatchObject({
        roles: ["approver"],
        roleSource: "provider",
      });
      const otherMembership = await peerStore.establishTenantMembership({
        organizationId: otherOrganizationId,
        issuer: "https://identity.example.test",
        subject: "other-user",
        displayName: "Other User",
        providerRoles: ["viewer"],
      });

      const issued = await store.createPortalSession({
        organizationId,
        membershipId: memberships[0]!.membershipId,
      });
      await peerBackend.close();
      peerBackend = new PostgresStateBackend(databaseUrl!);
      peerStore = brokerStore(peerBackend);
      await peerStore.initialize();
      expect(await peerStore.authenticatePortalSession(issued.token))
        .toMatchObject({
          membership: { membershipId: memberships[0]!.membershipId },
          session: { sessionId: issued.session.sessionId },
        });

      const rotations = await Promise.all([
        store.rotatePortalSession(issued.token),
        peerStore.rotatePortalSession(issued.token),
      ]);
      expect(rotations.filter(Boolean)).toHaveLength(1);
      expect(await store.authenticatePortalSession(issued.token))
        .toBeUndefined();
      const replacement = rotations.find(Boolean)!;
      await peerStore.disableTenantMembership(
        organizationId,
        memberships[0]!.membershipId,
        "oidc:tenant-admin",
      );
      expect(await store.authenticatePortalSession(replacement.token))
        .toBeUndefined();
      await store.enableTenantMembership(
        organizationId,
        memberships[0]!.membershipId,
        "oidc:tenant-admin",
      );

      const otherSession = await peerStore.createPortalSession({
        organizationId: otherOrganizationId,
        membershipId: otherMembership.membershipId,
      });
      expect(await store.revokePortalSession(
        otherOrganizationId,
        issued.session.sessionId,
        "oidc:cross-tenant",
      )).toBe(false);
      const tenantDocument = document(await backend.read({
        organizationId,
      }));
      expect(ids(tenantDocument.tenantMemberships, "membershipId"))
        .toEqual([memberships[0]!.membershipId]);
      expect(ids(tenantDocument.portalSessions, "sessionId"))
        .not.toContain(otherSession.session.sessionId);
      const persisted = JSON.stringify(await backend.read());
      expect(persisted).not.toContain(authorization.state);
      expect(persisted).not.toContain(issued.token);
      expect(persisted).not.toContain(otherSession.token);

      const sql = new Pool({ connectionString: databaseUrl! });
      const client = await sql.connect();
      try {
        const protections = await client.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(`
          SELECT relname, relrowsecurity, relforcerowsecurity
          FROM pg_class
          WHERE relname = ANY($1::text[])
            AND relnamespace = current_schema()::regnamespace
          ORDER BY relname
        `, [[
          "faultline_oidc_authorizations",
          "faultline_portal_sessions",
          "faultline_tenant_memberships",
        ]]);
        expect(protections.rows).toEqual([
          {
            relname: "faultline_oidc_authorizations",
            relrowsecurity: true,
            relforcerowsecurity: true,
          },
          {
            relname: "faultline_portal_sessions",
            relrowsecurity: true,
            relforcerowsecurity: true,
          },
          {
            relname: "faultline_tenant_memberships",
            relrowsecurity: true,
            relforcerowsecurity: true,
          },
        ]);
        expect((await client.query(
          "SELECT count(*)::text AS count FROM faultline_portal_sessions",
        )).rows[0]?.count).toBe("0");
        await client.query("BEGIN");
        await client.query(
          "SELECT set_config('faultline.organization_id', $1, true)",
          [organizationId],
        );
        expect((await client.query<{ organization_id: string }>(
          "SELECT DISTINCT organization_id FROM faultline_portal_sessions",
        )).rows.map((row) => row.organization_id)).toEqual([
          organizationId,
        ]);
        await expect(client.query(
          "INSERT INTO faultline_portal_sessions (organization_id, id, document, updated_at) VALUES ($1, $2, '{}'::jsonb, now())",
          [otherOrganizationId, "pss_forbidden_rls_insert"],
        )).rejects.toThrow(/row-level security policy/i);
        await client.query("ROLLBACK");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
        await sql.end();
      }
    } finally {
      await peerBackend.close();
    }
  });

  it("persists tenant provider registrations and dual bindings across brokers", async () => {
    const organizationId = `org_provider_${runId}`;
    const githubState = await store.saveProviderRegistration({
      adapterId: "github",
      label: "Integration GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "integration",
      enabled: true,
    }, "oidc:integration:admin", organizationId);
    const github = githubState.configuration.providerRegistrations[0]!;
    const jiraState = await store.saveProviderRegistration({
      adapterId: "jira",
      label: "Integration Jira",
      baseUrl: "https://integration.atlassian.net",
      organizationOrProject: "OPS",
      enabled: true,
    }, "oidc:integration:admin", organizationId);
    const jira = jiraState.configuration.providerRegistrations.find(
      (registration) => registration.adapterId === "jira",
    )!;
    await store.saveRepositoryPolicy({
      slug: "integration/payments",
      scm: { adapterId: "github", registrationId: github.id },
      tracker: { adapterId: "jira", registrationId: jira.id },
    }, "oidc:integration:admin", organizationId);

    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      expect((await peerStore.getRepositoryDesiredState(organizationId))
        .configuration.repositories[0]).toMatchObject({
        slug: "integration/payments",
        scm: { registrationId: github.id },
        tracker: { registrationId: jira.id, projectKey: "OPS" },
      });
      expect((await peerStore.getRepositoryDesiredState(betaOrganization))
        .configuration.providerRegistrations).toEqual([]);
      await expect(peerStore.saveProviderRegistration({
        id: github.id,
        adapterId: "github",
        label: "Cross-tenant copy",
        enabled: true,
      }, "oidc:beta:admin", betaOrganization)).rejects.toThrow(/this tenant/i);
    } finally {
      await peerBackend.close();
    }
  });

  it("serializes compare-and-publish configuration revisions across brokers", async () => {
    const organizationId = `org_configuration_${runId}`;
    const current = await store.getRepositoryDesiredState(organizationId);
    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      const publication = (reason: string) => ({
        expectedRevisionId: current.revisionId,
        auditReason: reason,
        configuration: {
          ...current.configuration,
          triage: {
            ...current.configuration.triage,
            recurrenceWindowMinutes: 720,
          },
        },
      });
      const results = await Promise.allSettled([
        store.publishRepositoryConfiguration(
          publication("Primary broker edit"),
          "oidc:integration:admin",
          organizationId,
        ),
        peerStore.publishRepositoryConfiguration(
          publication("Peer broker edit"),
          "oidc:integration:admin",
          organizationId,
        ),
      ]);
      expect(results.filter((result) =>
        result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) =>
        result.status === "rejected")).toHaveLength(1);
      const persisted = await peerStore.getRepositoryDesiredState(
        organizationId,
      );
      expect(persisted).toMatchObject({
        schemaVersion: 1,
        authoredBy: "oidc:integration:admin",
      });
      expect(persisted.auditReason).toMatch(/broker edit/i);
    } finally {
      await peerBackend.close();
    }
  });

  it("fans committed outbox events to every broker instance while retaining single-consumer delivery", async () => {
    const peer = new PostgresStateBackend(databaseUrl!);
    await peer.initialize({});
    const service = `fanout-${Date.now()}`;
    let acceptEvent!: (event: { organizationId: string; topic: string }) => void;
    let timeout!: NodeJS.Timeout;
    const received = new Promise<{ organizationId: string; topic: string }>((resolveEvent, reject) => {
      acceptEvent = resolveEvent;
      timeout = setTimeout(() => reject(new Error("Timed out waiting for PostgreSQL outbox notification")), 5_000);
    });
    const unsubscribe = await peer.subscribeOutbox((event) => {
      if (event.organizationId === alphaOrganization && event.topic === "incidents.created") acceptEvent(event);
    });
    await store.recordError(observedError(alphaOrganization, service));
    await expect(received).resolves.toMatchObject({ organizationId: alphaOrganization, topic: "incidents.created" });
    clearTimeout(timeout);
    await unsubscribe();
    await peer.close();
  });

  it("replays only safe tenant outbox projections from a retained cursor", async () => {
    const firstService = `replay-first-${Date.now()}`;
    await store.recordError(observedError(
      alphaOrganization,
      firstService,
    ));
    const claimed = await backend.claimOutbox(1_000);
    const cursor = claimed.find((event) =>
      event.organizationId === alphaOrganization
      && event.topic === "incidents.created");
    expect(cursor).toBeDefined();
    const claims = new Map<string, typeof claimed>();
    for (const event of claimed) {
      claims.set(
        event.claimToken,
        [...(claims.get(event.claimToken) ?? []), event],
      );
    }
    for (const [claimToken, events] of claims) {
      await backend.acknowledgeOutbox(
        claimToken,
        events.map((event) => event.sequence),
      );
    }

    await store.recordError(observedError(
      alphaOrganization,
      `replay-alpha-${Date.now()}`,
    ));
    await store.recordError(observedError(
      betaOrganization,
      `replay-beta-${Date.now()}`,
    ));
    const replay = await backend.readOutboxEvents(
      alphaOrganization,
      cursor!.sequence,
      100,
    );

    expect(replay.resetRequired).toBe(false);
    expect(replay.events.length).toBeGreaterThan(0);
    expect(replay.events.every(
      (event) => event.organizationId === alphaOrganization,
    )).toBe(true);
    expect(JSON.stringify(replay.events)).not.toMatch(
      /message|stack|attributes|secret|token/i,
    );
    expect(replay.latestSequence).toBeGreaterThan(cursor!.sequence);
    await expect(backend.readOutboxEvents(
      alphaOrganization,
      replay.latestSequence! + 10_000,
      100,
    )).resolves.toMatchObject({
      events: [],
      resetRequired: true,
    });
  });

  it("persists retention deletion of append-only audit rows instead of resurrecting them", async () => {
    const organizationId = `org_retention_${Date.now()}`;
    await store.saveRetentionPolicy({ detailedDays: 30, highLevelDays: 365 }, "oidc:test:admin", organizationId);
    const originalAuditIds = (await store.listAudits(organizationId))
      .map((audit) => audit.id);
    expect(originalAuditIds).not.toHaveLength(0);

    await store.runRetentionSweep(new Date(Date.now() + 366 * 86_400_000));
    const afterSweep = await store.listAudits(organizationId);
    expect(afterSweep.some((audit) => originalAuditIds.includes(audit.id)))
      .toBe(false);
    expect(afterSweep).toEqual([
      expect.objectContaining({
        action: "retention.sweep",
        actor: "system:retention",
        counts: expect.objectContaining({
          highLevelRecordsDeleted: expect.any(Number),
        }),
      }),
    ]);
    expect(await store.metricsSnapshot(organizationId)).toMatchObject({
      retention: {
        sweeps: 1,
        highLevelRecordsDeleted: expect.any(Number),
      },
    });
    await backend.close();

    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    expect(await store.listAudits(organizationId)).toEqual(afterSweep);
  });

  it("isolates tenant-scoped reads and rejects a foreign-tenant write at the persistence boundary", async () => {
    const alpha = await store.createPairingKey(alphaOrganization, { roles: ["developer"] }, "oidc:alpha-admin");
    const beta = await store.createPairingKey(betaOrganization, { roles: ["intake"] }, "oidc:beta-admin");

    expect(await store.revealPairingKey(alphaOrganization, beta.pairingKeyId, "oidc:alpha-admin")).toBeUndefined();
    expect(await store.revokePairingKey(alphaOrganization, beta.pairingKeyId, "oidc:alpha-admin")).toBeUndefined();

    const alphaDocument = document(await backend.read({ organizationId: alphaOrganization }));
    const betaDocument = document(await backend.read({ organizationId: betaOrganization }));
    expect(ids(alphaDocument.pairingKeys, "pairingKeyId")).toContain(alpha.pairingKeyId);
    expect(ids(alphaDocument.pairingKeys, "pairingKeyId")).not.toContain(beta.pairingKeyId);
    expect(ids(betaDocument.pairingKeys, "pairingKeyId")).toContain(beta.pairingKeyId);

    const sql = new Pool({ connectionString: databaseUrl! });
    const client = await sql.connect();
    try {
      const unscoped = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM faultline_pairing_keys");
      expect(unscoped.rows[0]?.count).toBe("0");
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [alphaOrganization]);
      const visible = await client.query<{ organization_id: string }>(
        "SELECT DISTINCT organization_id FROM faultline_pairing_keys",
      );
      expect(visible.rows.map((row) => row.organization_id)).toEqual([alphaOrganization]);
      await expect(client.query(
        "INSERT INTO faultline_pairing_keys (organization_id, id, document, updated_at) VALUES ($1, $2, '{}'::jsonb, now())",
        [betaOrganization, "pkey_forbidden_rls_insert"],
      )).rejects.toThrow(/row-level security policy/i);
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await sql.end();
    }

    await expect(backend.transaction((value) => {
      const injected = document(value);
      injected.devices = [...records(injected.devices), {
        organizationId: betaOrganization,
        deviceId: "dev_foreign_injection",
      }];
      return { document: injected, result: undefined };
    }, {
      organizationId: alphaOrganization,
      locks: [{ collection: "devices" }],
    })).rejects.toThrow(/another organization/i);
  });

  it("awards a pairing reservation to one machine across independent broker instances", async () => {
    const pairing = await store.createPairingKey(alphaOrganization, { roles: ["developer"] }, "oidc:alpha-admin");
    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      const first = enrollmentBegin(pairing.secret, p256Key(), ["developer"], "a".repeat(64), "first-install");
      const second = enrollmentBegin(pairing.secret, p256Key(), ["developer"], "b".repeat(64), "second-install");
      const outcomes = await Promise.allSettled([
        store.beginEnrollment(first),
        peerStore.beginEnrollment(second),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
      expect(await store.listPairingKeys(alphaOrganization)).toEqual(expect.arrayContaining([
        expect.objectContaining({ pairingKeyId: pairing.pairingKeyId, status: "reserved" }),
      ]));
    } finally {
      await peerBackend.close();
    }
  });

  it("atomically persists enrollment, decommission, audit, and Device-release state across restart", async () => {
    const completed = await enroll(store, alphaOrganization, ["developer"]);
    await expect(store.createDecommission(
      betaOrganization,
      completed.device.deviceId,
      { mode: "drain", removeWorktrees: false, removeMetadata: true },
      "oidc:beta-admin",
    )).rejects.toThrow(/unavailable/i);

    const decommission = await store.createDecommission(
      alphaOrganization,
      completed.device.deviceId,
      { mode: "drain", removeWorktrees: false, removeMetadata: true },
      "oidc:alpha-admin",
    );
    await store.cancelDecommission(alphaOrganization, decommission.decommissionRequestId, "oidc:alpha-admin");
    const release = DeviceReleaseStateSchema.parse({
      deviceId: completed.device.deviceId,
      organizationId: alphaOrganization,
      desiredVersion: "0.2.0",
      currentVersion: "0.1.0",
      platform: completed.device.platform,
      manifestSha256: "a".repeat(64),
      rolloutRing: "canary",
      state: "pending",
      requestedAt: new Date().toISOString(),
    });
    await backend.transaction((value) => {
      const data = document(value);
      data.deviceReleaseStates = records(data.deviceReleaseStates).concat(release);
      return { document: data, result: undefined };
    }, {
      organizationId: alphaOrganization,
      locks: [{ collection: "deviceReleaseStates", ids: [completed.device.deviceId] }],
    });

    await backend.close();
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    expect(await store.getDevice(alphaOrganization, completed.device.deviceId)).toMatchObject({
      deviceId: completed.device.deviceId,
      lifecycleState: "active",
    });
    expect(await store.getDevice(betaOrganization, completed.device.deviceId)).toBeUndefined();
    expect((await store.listAudits(alphaOrganization)).some((audit) =>
      audit.targetId === decommission.decommissionRequestId && audit.action === "device.decommission.cancel")).toBe(true);
    const scoped = document(await backend.read({ organizationId: alphaOrganization }));
    expect(records(scoped.deviceReleaseStates)).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: completed.device.deviceId, desiredVersion: "0.2.0" }),
    ]));
    await store.runRetentionSweep(new Date(Date.now() + 31 * 86_400_000));
    const pruned = records(document(await backend.read({
      organizationId: alphaOrganization,
    })).enrollmentTransactions).find((transaction) =>
      transaction.state === "completed" && transaction.pairingKeyId);
    expect(pruned?.state).toBe("completed");
    expect(pruned?.proofNonceHash).toBeUndefined();
    expect(pruned?.proofNonceExpiresAt).toBeUndefined();
    expect(pruned?.setupTokenHash).toBeUndefined();
    expect(pruned?.finalizeNonceHash).toBeUndefined();
    expect(pruned?.retentionPrunedAt).toEqual(expect.any(String));
  });

  it("serializes canary staging and promotion inside the owning tenant", async () => {
    const enrollment = await store.createEnrollmentToken({
      organizationId: alphaOrganization,
      agentType: "developer",
      actor: "oidc:alpha-admin",
    });
    const { publicKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "PostgreSQL canary",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    });
    const canary = await store.setAgentStatus(alphaOrganization, enrolled.id, "active", "oidc:alpha-admin");
    expect(canary).toBeDefined();
    await expect(store.stageAgentRelease({
      version: "0.4.0",
      canaryAgentId: enrolled.id,
      minimumVersion: "0.3.0",
      updatePolicy: "drain",
    }, "oidc:beta-admin", betaOrganization)).rejects.toThrow(/active developer station/i);

    const staged = await store.stageAgentRelease({
      version: "0.4.0",
      canaryAgentId: enrolled.id,
      minimumVersion: "0.3.0",
      updatePolicy: "drain",
    }, "oidc:alpha-admin", alphaOrganization);
    expect(staged.configuration.agentRelease).toMatchObject({ version: "0.4.0", phase: "canary" });
    await store.updateObservedState(canary!, {
      organizationId: alphaOrganization,
      agentId: enrolled.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      update: {
        currentVersion: "0.4.0",
        requestedVersion: "0.4.0",
        state: "healthy",
        lastCheckedAt: new Date().toISOString(),
      },
    });
    const heartbeatAt = (await store.listAgents(alphaOrganization))
      .find((agent) => agent.id === enrolled.id)?.lastHeartbeatAt;
    expect(heartbeatAt).toEqual(expect.any(String));
    const promoted = await store.promoteAgentRelease(
      { version: "0.4.0" },
      "oidc:alpha-admin",
      alphaOrganization,
    );
    expect(promoted.configuration.agentRelease?.phase).toBe("stable");

    await backend.close();
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    expect((await store.listAgents(alphaOrganization))
      .find((agent) => agent.id === enrolled.id)?.lastHeartbeatAt)
      .toBe(heartbeatAt);
    expect((await store.getRepositoryDesiredState(alphaOrganization)).configuration.agentRelease)
      .toMatchObject({ version: "0.4.0", phase: "stable" });
    expect((await store.getRepositoryDesiredState(betaOrganization)).configuration.agentRelease).toBeUndefined();
  });

  it("leases one durable artifact cleanup across broker instances and survives retry/restart", async () => {
    const artifact = await store.createArtifact({
      organizationId: alphaOrganization,
      actor: "developer:postgres-test",
      category: "engine-event-stream",
      operationKey: `retention:${runId}:engine-stream`,
      objectKey: `${alphaOrganization}/expired-engine-stream`,
      contentType: "application/x-ndjson",
      byteLength: 128,
      sha256: "b".repeat(64),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    const sweepAt = new Date();
    try {
      const sweeps = await Promise.all([
        store.runRetentionSweep(sweepAt),
        peerStore.runRetentionSweep(sweepAt),
      ]);
      expect(sweeps.reduce((sum, result) => sum + result.queuedArtifactDeletions, 0)).toBe(1);
      expect(await store.getArtifact(alphaOrganization, artifact.id)).toBeUndefined();

      const [firstClaims, secondClaims] = await Promise.all([
        store.claimArtifactDeletionJobs("broker-a", 10, sweepAt),
        peerStore.claimArtifactDeletionJobs("broker-b", 10, sweepAt),
      ]);
      const claims = [...firstClaims, ...secondClaims];
      expect(claims).toHaveLength(1);
      const first = claims[0]!;
      expect(first).toMatchObject({ artifactId: artifact.id, attempts: 1 });
      expect(await store.failArtifactDeletion(
        first.organizationId,
        first.id,
        first.claimToken,
        sweepAt,
      )).toBe(true);
      expect(await peerStore.claimArtifactDeletionJobs(
        "broker-b",
        10,
        new Date(sweepAt.getTime() + 59_000),
      )).toHaveLength(0);
    } finally {
      await peerBackend.close();
    }

    await backend.close();
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    const retry = await store.claimArtifactDeletionJobs(
      "broker-after-restart",
      10,
      new Date(sweepAt.getTime() + 61_000),
    );
    expect(retry).toHaveLength(1);
    expect(retry[0]).toMatchObject({ artifactId: artifact.id, attempts: 2 });
    expect(await store.completeArtifactDeletion(
      retry[0]!.organizationId,
      retry[0]!.id,
      retry[0]!.claimToken,
      new Date(sweepAt.getTime() + 62_000),
    )).toBe(true);
    expect(await store.getArtifact(alphaOrganization, artifact.id)).toBeUndefined();
    const tombstones = await store.listArtifactDeletionJobs(alphaOrganization);
    expect(tombstones).toEqual(expect.arrayContaining([
      expect.objectContaining({
        artifactId: artifact.id,
        state: "completed",
      }),
    ]));
    const completed = tombstones.find((job) => job.artifactId === artifact.id);
    expect(completed).not.toHaveProperty("objectKey");
    expect(completed).not.toHaveProperty("failureCode");
  });

  it("serializes per-station investigation capacity across broker instances", async () => {
    const organizationId = `org_capacity_${runId}`;
    const repositories = new Set(["example/job-a", "example/job-b"]);
    for (const service of ["job-a", "job-b"]) {
      await store.recordError(observedError(organizationId, service));
      const task = await store.claimNextTriageTask("triage-worker", organizationId);
      await store.updateTriageTask(task!.id, {
        state: "complete",
        claimAttempt: task!.attempts,
        result: {
          engine: {
            adapterId: "codex",
            accountId: "acct_integration",
          },
          nano: {
            classification: "fatal",
            confidence: 0.99,
            rationale: "PostgreSQL capacity integration.",
            resolvedModel: "integration-nano",
          },
          mini: {
            severity: "critical",
            recovery: "unhandled",
            userImpact: "high",
            confidence: 0.99,
            rationale: "PostgreSQL capacity integration.",
            resolvedModel: "integration-mini",
          },
        },
      });
    }
    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    await peerStore.initialize();
    try {
      const outcomes = await Promise.all([
        store.claimNextJob("dev_capacity", repositories, organizationId, 60, 1),
        peerStore.claimNextJob("dev_capacity", repositories, organizationId, 60, 1),
      ]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(await store.claimNextJob("dev_capacity", repositories, organizationId, 60, 1)).toBeUndefined();
    } finally {
      await peerBackend.close();
    }
  });

  it("retains an unclaimed recurrence queue across broker restart until tenant cleanup", async () => {
    const organizationId = `org_queue_${runId}`;
    const service = `queue-${runId}`;
    const firstError = {
      ...observedError(organizationId, service),
      occurredAt: "2026-07-24T00:00:00.000Z",
    };
    await store.recordError(firstError);
    const firstTask = await store.claimNextTriageTask(
      "triage-postgres-first",
      organizationId,
    );
    await store.updateTriageTask(firstTask!.id, {
      state: "complete",
      claimAttempt: firstTask!.attempts,
      result: {
        engine: {
          adapterId: "codex",
          accountId: "acct_postgres-queue",
        },
        nano: {
          classification: "non-fatal",
          confidence: 0.9,
          rationale: "Handled first occurrence.",
          resolvedModel: "integration-nano",
        },
        mini: {
          severity: "warning",
          recovery: "recovered",
          userImpact: "none",
          confidence: 0.8,
          rationale: "Recovered with no immediate user impact.",
          resolvedModel: "integration-mini",
        },
      },
    });
    await store.recordError({
      ...firstError,
      occurredAt: "2026-07-24T00:05:00.000Z",
    });
    const repeatTask = await store.claimNextTriageTask(
      "triage-postgres-repeat",
      organizationId,
    );
    const promoted = await store.updateTriageTask(repeatTask!.id, {
      state: "complete",
      claimAttempt: repeatTask!.attempts,
      result: {
        engine: {
          adapterId: "codex",
          accountId: "acct_postgres-queue",
        },
        nano: {
          classification: "non-fatal",
          confidence: 0.9,
          rationale: "Repeated but non-fatal.",
          resolvedModel: "integration-nano",
        },
      },
    });
    expect(promoted?.job).toMatchObject({
      state: "queued",
      promotionReason: "recurrence",
    });

    await backend.close();
    backend = new PostgresStateBackend(databaseUrl!);
    store = brokerStore(backend);
    await store.initialize();
    const restartedJob = await store.getJob(promoted!.job!.id);
    expect(restartedJob).toMatchObject({
      state: "queued",
    });
    expect(restartedJob?.leaseExpiresAt).toBeUndefined();
    expect(await store.removeQueuedJobs(
      betaOrganization,
      "oidc:beta-admin",
      { scope: "all" },
    )).toEqual({ removed: 0 });
    expect(await store.removeQueuedJobs(
      organizationId,
      "oidc:queue-admin",
      { scope: "selected", jobIds: [promoted!.job!.id] },
    )).toEqual({ removed: 1 });
    expect((await store.listAudits(organizationId)).some((audit) =>
      audit.action === "investigation.queue.cleanup")).toBe(true);
  });

  it("serializes authoritative agent-session replacement across brokers", async () => {
    const organizationId = `org_session_${runId}`;
    const enrollment = await store.createEnrollmentToken({
      organizationId,
      agentType: "developer",
      actor: "oidc:session-admin",
    });
    const { publicKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Session integration station",
      publicKeyJwk: publicKey.export({
        format: "jwk",
      }) as Record<string, unknown>,
      platform: {
        os: "linux",
        architecture: "x64",
        version: "test",
      },
      capabilities: [{
        id: "developer.status",
        version: 1,
      }],
      supportedContractVersions: [CONTRACT_VERSION],
    });
    const agent = (await store.setAgentStatus(
      organizationId,
      enrolled.id,
      "active",
      "oidc:session-admin",
    ))!;
    const firstId = `ses_${"f".repeat(24)}`;
    const secondId = `ses_${"g".repeat(24)}`;
    await store.openAgentSession(agent, {
      sessionId: firstId,
      transport: "websocket",
      brokerInstanceId: "broker_first",
    });

    const peerBackend = new PostgresStateBackend(databaseUrl!);
    const peerStore = brokerStore(peerBackend);
    try {
      await peerStore.initialize();
      expect((await peerStore.openAgentSession(agent, {
        sessionId: secondId,
        transport: "websocket",
        brokerInstanceId: "broker_second",
      })).replacedSessionIds).toEqual([firstId]);
      expect(await store.heartbeatAgentSession(
        agent,
        firstId,
        { activeCommands: [] },
      )).toBeUndefined();
      expect(await peerStore.heartbeatAgentSession(
        agent,
        secondId,
        { activeCommands: [] },
      )).toMatchObject({
        session: {
          sessionId: secondId,
          state: "active",
        },
      });
      expect(await store.listAgentSessions(
        organizationId,
      )).toEqual(expect.arrayContaining([
        expect.objectContaining({
          sessionId: firstId,
          state: "superseded",
          replacedBySessionId: secondId,
        }),
        expect.objectContaining({
          sessionId: secondId,
          state: "active",
        }),
      ]));
    } finally {
      await peerStore.closeAgentSession(agent, secondId, "client-close").catch(() => undefined);
      await peerBackend.close();
    }
  });

  it("deterministically upgrades the supported legacy document schema in an isolated database schema", async () => {
    const schema = `faultline_migration_${runId}`.replace(/[^a-z0-9_]/g, "_");
    const admin = new Pool({ connectionString: databaseUrl! });
    const legacyDocument = await backend.read();
    let migrated: PostgresStateBackend | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await admin.query(`CREATE TABLE "${schema}".faultline_fabric_state (document jsonb NOT NULL)`);
      await admin.query(`INSERT INTO "${schema}".faultline_fabric_state (document) VALUES ($1::jsonb)`, [
        JSON.stringify(legacyDocument),
      ]);
      migrated = new PostgresStateBackend(withSearchPath(databaseUrl!, schema));
      await migrated.initialize({});
      const migratedAlpha = document(await migrated.read({ organizationId: alphaOrganization }));
      expect(records(migratedAlpha.devices)).not.toHaveLength(0);
      const versions = await admin.query<{ version: number }>(
        `SELECT version FROM "${schema}".faultline_schema_migrations ORDER BY version`,
      );
      expect(versions.rows.map((row) => row.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24,
      ]);
    } finally {
      await migrated?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});
