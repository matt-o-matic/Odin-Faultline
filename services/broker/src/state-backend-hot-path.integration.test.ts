import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { Pool, type PoolClient } from "pg";
import { AgentInventorySchema, CONTRACT_VERSION } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { brokerStore } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const describeDatabase = databaseUrl ? describe : describe.skip;
const organizationId = `org_hot_path_${randomUUID()}`;
const sessionId = `ses_${randomUUID()}`;
const agentId = `dev_${randomUUID()}`;
const publicKeyJwk = generateKeyPairSync("ed25519").publicKey.export({
  format: "jwk",
});
let backend: PostgresStateBackend;

describeDatabase("PostgreSQL broker hot paths", () => {
  beforeAll(async () => {
    backend = new PostgresStateBackend(databaseUrl!);
    await backend.initialize({ schemaVersion: 13 });
  });

  afterAll(async () => {
    await backend?.close();
  });

  it("reads current configuration without hydrating historical revisions", async () => {
    const tenant = `org_desired_poll_${randomUUID()}`;
    const store = brokerStore(backend);
    const current = await store.getRepositoryDesiredState(tenant);
    // Tenant tables force row-level security, so direct fixture writes need the tenant scope.
    const pool = new Pool({ connectionString: databaseUrl!, options: `-c faultline.organization_id=${tenant}` });
    try {
      await pool.query(`INSERT INTO faultline_desired_states
        (organization_id, id, document, updated_at)
        VALUES ($1, 'historical-invalid', $2, '2000-01-01')`,
      [tenant, { organizationId: tenant, revisionId: "historical-invalid", configuration: "not loaded" }]);
      await expect(store.getRepositoryDesiredState(tenant)).resolves.toEqual(current);
      for (const includeRuntime of [true, false]) {
        await expect(store.listAzureDevOpsConfiguration(tenant, includeRuntime)).resolves.toMatchObject({
          revisionId: current.revisionId, repositories: current.configuration.repositories,
        });
      }
      const agent = AgentInventorySchema.parse({
        id: `dev_${randomUUID()}`, organizationId: tenant, type: "developer",
        displayName: "Configuration polling station", platform: { os: "linux", architecture: "x64", version: "test" },
        capabilities: [], supportedContractVersions: [CONTRACT_VERSION], status: "active",
        enrolledAt: current.authoredAt, lastHeartbeatAt: current.authoredAt, publicKeyJwk,
      });
      await pool.query("INSERT INTO faultline_agents (organization_id, id, document, updated_at) VALUES ($1, $2, $3, now())",
        [tenant, agent.id, { ...agent, publicKeyJwk }]);
      const applied = { ...current, revisionId: `rev_${randomUUID()}`, authoredAt: "2001-01-01T00:00:00.000Z", authoredBy: "test:historical" };
      const rejected = { ...applied, revisionId: `rev_${randomUUID()}` };
      for (const revision of [applied, rejected]) {
        await pool.query("INSERT INTO faultline_desired_states (organization_id, id, document, updated_at) VALUES ($1, $2, $3, $4)",
          [tenant, revision.revisionId, revision, revision.authoredAt]);
      }
      const observed = { organizationId: tenant, agentId: agent.id, observedAt: new Date().toISOString(),
        activeCommands: [], appliedRevisionId: applied.revisionId, appliedRevisionAuthor: applied.authoredBy,
        rejectedRevisionId: rejected.revisionId, rejectionReason: "Test rejected revision" };
      await expect(store.updateObservedState(agent, observed)).resolves.toMatchObject(observed);
      await expect(store.updateObservedState(agent, { ...observed, appliedRevisionAuthor: "forged" }))
        .rejects.toThrow(/known tenant revision/);
      await expect(store.updateObservedState(agent, { ...observed, rejectedRevisionId: "rev_unknown" }))
        .rejects.toThrow(/known tenant revision/);
      expect((await pool.query("SELECT count(*)::int AS count FROM faultline_desired_states WHERE organization_id = $1", [tenant])).rows[0].count).toBe(4);
    } finally {
      await pool.query("DELETE FROM faultline_observed_states WHERE organization_id = $1", [tenant]);
      await pool.query("DELETE FROM faultline_agents WHERE organization_id = $1", [tenant]);
      await pool.query("DELETE FROM faultline_desired_states WHERE organization_id = $1", [tenant]);
      await pool.end();
    }
  });

  it("updates selected session state without hydrating or deleting tenant audit data", async () => {
    await backend.transaction((document) => {
      const data = document as {
        agents: Array<Record<string, unknown>>;
        observedStates: Array<Record<string, unknown>>;
        agentSessions: Array<Record<string, unknown>>;
        audits: Array<Record<string, unknown>>;
      };
      data.agents.push({
        id: agentId,
        organizationId,
        type: "developer",
        displayName: "Hot path integration station",
        platform: {
          os: "linux",
          architecture: "x64",
          version: "test",
        },
        capabilities: [],
        supportedContractVersions: [CONTRACT_VERSION],
        status: "active",
        enrolledAt: "2099-01-01T00:00:00.000Z",
        lastHeartbeatAt: "2099-01-01T00:00:00.000Z",
        publicKeyJwk,
      });
      data.observedStates.push({
        agentId,
        organizationId,
        observedAt: "2099-01-01T00:00:00.000Z",
      });
      data.agentSessions.push({
        organizationId,
        sessionId,
        agentId,
        transport: "websocket",
        brokerInstanceId: "broker_test",
        state: "active",
        openedAt: "2099-01-01T00:00:00.000Z",
        lastHeartbeatAt: "2099-01-01T00:00:00.000Z",
      });
      data.audits.push({
        id: `aud_${randomUUID()}`,
        organizationId,
        actor: "test",
        action: "test.seed",
        targetType: "agent-session",
        targetId: sessionId,
        outcome: "succeeded",
        at: "2099-01-01T00:00:00.000Z",
      });
      return { document: data, result: undefined };
    }, {
      organizationId,
      locks: [
        { collection: "agents", ids: [agentId] },
        { collection: "observedStates", ids: [agentId] },
        { collection: "agentSessions", ids: [sessionId] },
      ],
      appendOnlyCollections: ["audits"],
    });

    await expect(backend.heartbeatAgentSession({
      organizationId,
      agentId,
      endpointId: agentId,
      sessionId,
      observedAt: "2099-01-01T00:00:15.000Z",
      leaseExpiresAt: "2099-01-01T00:01:00.000Z",
      activeCommandIds: [],
    })).resolves.toMatchObject({
      session: {
        lastHeartbeatAt: "2099-01-01T00:00:15.000Z",
      },
      renewedCommandIds: [],
    });
    await expect(backend.touchObservedState(
      organizationId,
      agentId,
      "2099-01-01T00:00:16.000Z",
    )).resolves.toBe(true);

    const afterHeartbeat = await backend.read({ organizationId }) as {
      agentSessions: Array<Record<string, unknown>>;
      observedStates: Array<Record<string, unknown>>;
      audits: Array<Record<string, unknown>>;
    };
    expect(afterHeartbeat.agentSessions[0]?.lastHeartbeatAt)
      .toBe("2099-01-01T00:00:15.000Z");
    expect(afterHeartbeat.observedStates[0]?.observedAt)
      .toBe("2099-01-01T00:00:16.000Z");
    expect(afterHeartbeat.audits).toHaveLength(1);

    expect(await backend.expireStaleAgentSessions(
      "2100-01-01T00:00:00.000Z",
      "2100-01-01T00:00:01.000Z",
    )).toBe(1);
    const afterReaper = await backend.read({ organizationId }) as {
      agentSessions: Array<Record<string, unknown>>;
      audits: Array<Record<string, unknown>>;
    };
    expect(afterReaper.agentSessions[0]).toMatchObject({
      state: "stale",
      closeReason: "stale",
    });
    expect(afterReaper.audits).toHaveLength(2);

    const replacementId = `ses_${randomUUID()}`;
    const authoritativeId = `ses_${randomUUID()}`;
    await expect(backend.openAgentSession({
      organizationId,
      agentId,
      endpointId: agentId,
      sessionId: replacementId,
      transport: "websocket",
      brokerInstanceId: "broker_hot_path",
      observedAt: "2100-01-01T00:00:02.000Z",
    })).resolves.toMatchObject({
      session: { sessionId: replacementId, state: "active" },
      replacedSessionIds: [],
    });
    await expect(backend.openAgentSession({
      organizationId,
      agentId,
      endpointId: agentId,
      sessionId: authoritativeId,
      transport: "websocket",
      brokerInstanceId: "broker_hot_path",
      observedAt: "2100-01-01T00:00:03.000Z",
    })).resolves.toMatchObject({
      session: { sessionId: authoritativeId, state: "active" },
      replacedSessionIds: [replacementId],
    });
    await expect(backend.closeAgentSession({
      organizationId,
      agentId,
      sessionId: authoritativeId,
      state: "closed",
      reason: "client-close",
      observedAt: "2100-01-01T00:00:04.000Z",
    })).resolves.toMatchObject({
      sessionId: authoritativeId,
      state: "closed",
      closeReason: "client-close",
    });
    const afterDirectSessionLifecycle = await backend.read({
      organizationId,
    }) as {
      agentSessions: Array<Record<string, unknown>>;
      audits: Array<Record<string, unknown>>;
    };
    expect(afterDirectSessionLifecycle.agentSessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: replacementId,
          state: "superseded",
          replacedBySessionId: authoritativeId,
        }),
        expect.objectContaining({
          sessionId: authoritativeId,
          state: "closed",
        }),
      ]),
    );
    expect(afterDirectSessionLifecycle.audits).toHaveLength(6);
  });

  it("renews a job lease without waiting for unrelated tenant state", async () => {
    const scopedOrganizationId = `org_lease_${randomUUID()}`;
    const scopedAgentId = `dev_lease_${randomUUID()}`;
    const jobId = `job_${randomUUID()}`;
    const incidentId = `inc_${randomUUID()}`;
    await backend.transaction((document) => {
      const data = document as {
        incidents: Array<Record<string, unknown>>;
        jobs: Array<Record<string, unknown>>;
      };
      data.incidents.push({
        id: incidentId,
        organizationId: scopedOrganizationId,
        status: "investigating",
      });
      data.jobs.push({
        id: jobId,
        organizationId: scopedOrganizationId,
        incidentId,
        repository: "example/repository",
        state: "verifying",
        claimedBy: scopedAgentId,
        attempts: 2,
        leaseExpiresAt: "2099-01-01T00:01:00.000Z",
        createdAt: "2099-01-01T00:00:00.000Z",
        updatedAt: "2099-01-01T00:00:00.000Z",
      });
      return { document: data, result: undefined };
    }, {
      organizationId: scopedOrganizationId,
      locks: [
        { collection: "incidents", ids: [incidentId] },
        { collection: "jobs", ids: [jobId] },
      ],
    });

    const blockerPool = new Pool({ connectionString: databaseUrl! });
    const blocker = await blockerPool.connect();
    let renewal: ReturnType<PostgresStateBackend["renewInvestigationLeases"]> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `faultline-broker-tenant:${scopedOrganizationId}`,
      ]);
      renewal = backend.renewInvestigationLeases({
        organizationId: scopedOrganizationId,
        agentId: scopedAgentId,
        claims: [{ jobId, claimAttempt: 2 }],
        observedAt: "2099-01-01T00:00:15.000Z",
        leaseExpiresAt: "2099-01-01T00:01:15.000Z",
      });
      const outcome = await Promise.race([
        renewal.then(() => "renewed" as const),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
      ]);
      expect(outcome).toBe("renewed");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await blockerPool.end();
    }
    await expect(renewal!).resolves.toEqual({
      renewed: [{ jobId, claimAttempt: 2 }],
    });

    const stored = await backend.read({
      organizationId: scopedOrganizationId,
      collections: ["jobs"],
    }) as { jobs: Array<{
      leaseExpiresAt: string;
      executionAccountingAt?: string;
    }> };
    expect(stored.jobs[0]?.leaseExpiresAt).toBe("2099-01-01T00:01:15.000Z");
    expect(stored.jobs[0]?.executionAccountingAt).toBe("2099-01-01T00:00:15.000Z");
  });

  it("appends scoped audit data without hydrating or replacing prior records", async () => {
    const scopedOrganizationId = `org_append_${randomUUID()}`;
    const audit = (suffix: string) => ({
      id: `aud_${randomUUID()}`,
      organizationId: scopedOrganizationId,
      actor: "test",
      action: `test.${suffix}`,
      targetType: "configuration",
      targetId: suffix,
      outcome: "succeeded",
      at: "2099-01-01T00:00:00.000Z",
    });
    await backend.transaction((document) => {
      const data = document as { audits: Array<Record<string, unknown>> };
      data.audits.push(audit("seed"));
      return { document: data, result: undefined };
    }, {
      organizationId: scopedOrganizationId,
      collections: ["audits"],
      locks: [{ collection: "audits" }],
    });

    await backend.transaction((document) => {
      const data = document as { audits: Array<Record<string, unknown>> };
      expect(data.audits).toEqual([]);
      data.audits.push(audit("append"));
      return { document: data, result: undefined };
    }, {
      organizationId: scopedOrganizationId,
      collections: ["audits"],
      appendOnlyCollections: ["audits"],
    });

    const stored = await backend.read({
      organizationId: scopedOrganizationId,
      collections: ["audits"],
    }) as { audits: Array<{ action: string }> };
    expect(stored.audits.map((entry) => entry.action).sort()).toEqual([
      "test.append",
      "test.seed",
    ]);
  });

  it("updates only its incident and approval workset, including approvals created while it waits", async () => {
    const scopedOrganizationId = `org_job_workset_${randomUUID()}`;
    const store = brokerStore(backend);
    const selected = await store.recordError({
      organizationId: scopedOrganizationId,
      source: "flat-file",
      service: "selected-job",
      environment: "production",
      severity: "error",
      message: "Selected job failed",
      occurredAt: "2026-08-18T18:00:00.000Z",
      repository: { slug: "example/selected-job" },
      attributes: {},
    });
    const unrelated = await store.recordError({
      organizationId: scopedOrganizationId,
      source: "flat-file",
      service: "unrelated-job",
      environment: "production",
      severity: "error",
      message: "Unrelated job failed",
      occurredAt: "2026-08-18T18:00:00.000Z",
      repository: { slug: "example/unrelated-job" },
      attributes: {},
    });
    const selectedJob = await store.createJob(
      selected.incident.id,
      scopedOrganizationId,
    );
    const unrelatedJob = await store.createJob(
      unrelated.incident.id,
      scopedOrganizationId,
    );
    const selectedApprovalId = `apr_${randomUUID()}`;
    const unrelatedApprovalId = `apr_${randomUUID()}`;
    const racedApprovalId = `apr_${randomUUID()}`;
    const blockerPool = new Pool({ connectionString: databaseUrl! });
    const blocker = await blockerPool.connect();
    const writer = await blockerPool.connect();
    try {
      await insertApproval(
        writer,
        scopedOrganizationId,
        selectedApprovalId,
        selectedJob!.id,
        selected.incident.id,
      );
      await insertApproval(
        writer,
        scopedOrganizationId,
        unrelatedApprovalId,
        unrelatedJob!.id,
        unrelated.incident.id,
      );
      const unrelatedIncidentBefore = await store.getIncident(
        unrelated.incident.id,
        scopedOrganizationId,
      );

      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT set_config('faultline.organization_id', $1, true)",
        [scopedOrganizationId],
      );
      await blocker.query(
        `SELECT id FROM faultline_incidents
         WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [scopedOrganizationId, unrelated.incident.id],
      );
      await blocker.query(
        `SELECT id FROM faultline_approvals
         WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [scopedOrganizationId, unrelatedApprovalId],
      );
      const unrelatedUpdate = store.updateJob(selectedJob!.id, {
        state: "failed",
        message: "Selected work failed deterministically.",
      });
      expect(await Promise.race([
        unrelatedUpdate.then(() => "updated" as const),
        new Promise<"blocked">((resolve) =>
          setTimeout(() => resolve("blocked"), 1_000)),
      ])).toBe("updated");
      await expect(unrelatedUpdate).resolves.toMatchObject({ state: "failed" });
      await blocker.query("ROLLBACK");

      await expect(store.getApproval(
        selectedApprovalId,
        scopedOrganizationId,
      )).resolves.toMatchObject({ status: "cancelled" });
      await expect(store.getApproval(
        unrelatedApprovalId,
        scopedOrganizationId,
      )).resolves.toMatchObject({ status: "pending" });
      await expect(store.getIncident(
        unrelated.incident.id,
        scopedOrganizationId,
      )).resolves.toEqual(unrelatedIncidentBefore);

      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT set_config('faultline.organization_id', $1, true)",
        [scopedOrganizationId],
      );
      const blockerPid = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      await blocker.query(
        `SELECT id FROM faultline_incidents
         WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [scopedOrganizationId, selected.incident.id],
      );
      const racedUpdate = store.updateJob(selectedJob!.id, {
        state: "cancelled",
        message: "Selected work was cancelled.",
      });
      await waitForBlockedClient(writer, blockerPid.rows[0]!.pid);
      await insertApproval(
        writer,
        scopedOrganizationId,
        racedApprovalId,
        selectedJob!.id,
        selected.incident.id,
      );
      await blocker.query("ROLLBACK");

      await expect(racedUpdate).resolves.toMatchObject({ state: "cancelled" });
      await expect(store.getApproval(
        racedApprovalId,
        scopedOrganizationId,
      )).resolves.toMatchObject({ status: "cancelled" });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      writer.release();
      await blockerPool.end();
    }
  });

  it("closes only the selected incident work-set without waiting on unrelated jobs", async () => {
    const scopedOrganizationId = `org_incident_close_${randomUUID()}`;
    const store = brokerStore(backend);
    const record = (service: string) => store.recordError({
      organizationId: scopedOrganizationId,
      source: "flat-file" as const,
      service,
      environment: "production",
      severity: "error" as const,
      message: `${service} failed`,
      occurredAt: "2026-08-12T12:00:00.000Z",
      repository: { slug: `example/${service}` },
      attributes: {},
    });
    const selected = await record("selected");
    const linkedDuplicate = await record("linked-duplicate");
    const unrelated = await record("unrelated");
    const selectedJob = await store.createJob(
      selected.incident.id,
      scopedOrganizationId,
    );
    const unrelatedJob = await store.createJob(
      unrelated.incident.id,
      scopedOrganizationId,
    );
    const duplicateJob = await store.createJob(
      linkedDuplicate.incident.id,
      scopedOrganizationId,
    );
    await store.linkIncidentDuplicate(
      scopedOrganizationId,
      linkedDuplicate.incident.id,
      selected.incident.id,
      "oidc:test:admin",
      "mark-duplicate",
    );
    const blockerPool = new Pool({ connectionString: databaseUrl! });
    const blocker = await blockerPool.connect();
    try {
      await blocker.query(
        "SELECT set_config('faultline.organization_id', $1, false)",
        [scopedOrganizationId],
      );
      const beforeClose = await blocker.query<{ sequence: string }>(
        "SELECT coalesce(max(sequence), 0)::text AS sequence FROM faultline_outbox",
      );
      await blocker.query("BEGIN");
      await blocker.query(
        `SELECT id FROM faultline_jobs
         WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [scopedOrganizationId, unrelatedJob!.id],
      );
      const closing = store.closeIncident(
        scopedOrganizationId,
        selected.incident.id,
        { code: "irrelevant" },
        "oidc:test:admin",
      );
      expect(await Promise.race([
        closing.then(() => "closed" as const),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
      ])).toBe("closed");
      await expect(closing).resolves.toMatchObject({
        state: "closed",
        closure: { code: "irrelevant" },
      });
      const duplicateEvents = await blocker.query(
        `SELECT sequence FROM faultline_outbox
         WHERE sequence > $1 AND entity_id = $2`,
        [beforeClose.rows[0]!.sequence, linkedDuplicate.incident.id],
      );
      expect(duplicateEvents.rowCount).toBe(0);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await blockerPool.end();
    }
    expect(await store.getJob(selectedJob!.id, scopedOrganizationId))
      .toMatchObject({ state: "cancelled" });
    expect(await store.getJob(unrelatedJob!.id, scopedOrganizationId))
      .toMatchObject({ state: "queued" });
    expect(await store.getIncident(
      linkedDuplicate.incident.id,
      scopedOrganizationId,
    )).toBeUndefined();
    expect(await store.getJob(duplicateJob!.id, scopedOrganizationId))
      .toBeUndefined();
    expect(await store.getTriageTask(linkedDuplicate.triageTask!.id))
      .toBeUndefined();
  });

  it("deletes a duplicate linked while closure waits for the primary row", async () => {
    const scopedOrganizationId = `org_incident_close_race_${randomUUID()}`;
    const store = brokerStore(backend);
    const record = (service: string) => store.recordError({
      organizationId: scopedOrganizationId,
      source: "flat-file" as const,
      service,
      environment: "production",
      severity: "error" as const,
      message: `${service} failed`,
      occurredAt: "2026-08-29T12:00:00.000Z",
      repository: { slug: `example/${service}` },
      attributes: {},
    });
    const primary = await record("race-primary");
    const duplicate = await record("race-duplicate");
    const probePool = new Pool({ connectionString: databaseUrl! });
    const linker = await probePool.connect();
    const observer = await probePool.connect();
    try {
      await linker.query("BEGIN");
      await linker.query(
        "SELECT set_config('faultline.organization_id', $1, true)",
        [scopedOrganizationId],
      );
      await linker.query(
        `SELECT id FROM faultline_incidents
         WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [scopedOrganizationId, primary.incident.id],
      );
      await linker.query(
        `UPDATE faultline_incidents
         SET document = jsonb_set(
           document,
           '{duplicateOfIncidentId}',
           to_jsonb($3::text),
           true
         )
         WHERE organization_id = $1 AND id = $2`,
        [
          scopedOrganizationId,
          duplicate.incident.id,
          primary.incident.id,
        ],
      );
      const linkerPid = await linker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      const closing = store.closeIncident(
        scopedOrganizationId,
        primary.incident.id,
        { code: "not-an-issue" },
        "oidc:test:admin",
      );
      await waitForBlockedClient(observer, linkerPid.rows[0]!.pid);
      await linker.query("COMMIT");

      await expect(closing).resolves.toMatchObject({ state: "closed" });
      expect(await store.getIncident(
        duplicate.incident.id,
        scopedOrganizationId,
      )).toBeUndefined();
    } finally {
      await linker.query("ROLLBACK");
      linker.release();
      observer.release();
      await probePool.end();
    }
  });

  it("retries primary closure after a deadlock victim error", async () => {
    const scopedOrganizationId = `org_incident_close_retry_${randomUUID()}`;
    const store = brokerStore(backend);
    const recorded = await store.recordError({
      organizationId: scopedOrganizationId,
      source: "flat-file",
      service: "retry-primary",
      environment: "production",
      severity: "error",
      message: "retry-primary failed",
      occurredAt: "2026-08-29T12:00:00.000Z",
      repository: { slug: "example/retry-primary" },
      attributes: {},
    });
    const probe = new Pool({ connectionString: databaseUrl! });
    const suffix = randomUUID().replaceAll("-", "");
    const sequenceName = `incident_close_retry_${suffix}`;
    const functionName = `incident_close_retry_${suffix}`;
    const triggerName = `incident_close_retry_${suffix}`;
    try {
      await probe.query(`
        CREATE SEQUENCE ${sequenceName};
        CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('${sequenceName}') = 1 THEN
            RAISE EXCEPTION 'forced incident closure deadlock'
              USING ERRCODE = '40P01';
          END IF;
          RETURN NEW;
        END
        $$;
        CREATE TRIGGER ${triggerName}
        BEFORE UPDATE ON faultline_incidents
        FOR EACH ROW WHEN (NEW.id = '${recorded.incident.id}')
        EXECUTE FUNCTION ${functionName}();
      `);

      await expect(store.closeIncident(
        scopedOrganizationId,
        recorded.incident.id,
        { code: "not-an-issue" },
        "oidc:test:admin",
      )).resolves.toMatchObject({ state: "closed" });
      expect(await store.getIncident(
        recorded.incident.id,
        scopedOrganizationId,
      )).toMatchObject({ state: "closed" });
    } finally {
      await probe.query(`
        DROP TRIGGER IF EXISTS ${triggerName} ON faultline_incidents;
        DROP FUNCTION IF EXISTS ${functionName}();
        DROP SEQUENCE IF EXISTS ${sequenceName};
      `);
      await probe.end();
    }
  });

  it("creates an artifact without re-inserting retained artifact or audit history", async () => {
    const scopedOrganizationId = `org_artifact_append_${randomUUID()}`;
    const store = brokerStore(backend);
    const artifact = (suffix: string) => ({
      organizationId: scopedOrganizationId,
      actor: "test",
      category: "engine-limit-snapshot" as const,
      operationKey: `artifact-hot-path:${suffix}`,
      objectKey: `${scopedOrganizationId}/${suffix}`,
      contentType: "application/json",
      byteLength: 128,
      sha256: suffix.repeat(64).slice(0, 64),
      expiresAt: "2100-01-01T00:00:00.000Z",
    });
    const retained = await store.createArtifact(artifact("a"));
    const before = await backend.read({
      organizationId: scopedOrganizationId,
      collections: ["audits"],
    }) as { audits: Array<{ id: string }> };
    const retainedAuditId = before.audits[0]!.id;
    const probe = new Pool({ connectionString: databaseUrl! });
    const suffix = randomUUID().replaceAll("-", "");
    const artifactTriggerName = `reject_retained_artifact_${suffix}`;
    const auditTriggerName = `reject_retained_audit_${suffix}`;
    const functionName = `reject_retained_artifact_${suffix}`;
    try {
      await probe.query(`
        CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'retained artifact was re-inserted';
        END
        $$;
        CREATE TRIGGER ${artifactTriggerName}
        BEFORE INSERT ON faultline_artifacts
        FOR EACH ROW WHEN (NEW.id = '${retained.id}')
        EXECUTE FUNCTION ${functionName}();
        CREATE TRIGGER ${auditTriggerName}
        BEFORE INSERT ON faultline_audits
        FOR EACH ROW WHEN (NEW.id = '${retainedAuditId}')
        EXECUTE FUNCTION ${functionName}();
      `);

      const created = await store.createArtifact(artifact("b"));
      const stored = await backend.read({
        organizationId: scopedOrganizationId,
        collections: ["artifacts", "audits"],
      }) as {
        artifacts: Array<{ id: string }>;
        audits: Array<{ action: string }>;
      };
      expect(stored.artifacts.map((entry) => entry.id).sort()).toEqual([
        created.id,
        retained.id,
      ].sort());
      expect(stored.audits.filter((entry) => entry.action === "artifact.create"))
        .toHaveLength(2);
    } finally {
      await probe.query(`DROP TRIGGER IF EXISTS ${artifactTriggerName} ON faultline_artifacts`);
      await probe.query(`DROP TRIGGER IF EXISTS ${auditTriggerName} ON faultline_audits`);
      await probe.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      await probe.end();
    }
  });
});

async function insertApproval(
  client: PoolClient,
  organizationId: string,
  approvalId: string,
  jobId: string,
  incidentId: string,
): Promise<void> {
  const approval = {
    id: approvalId,
    organizationId,
    jobId,
    incidentId,
    repositorySlug: "example/selected-job",
    type: "issue-publication",
    status: "pending",
    requestedBy: "dev_job_workset_test",
    requestedAt: "2026-08-18T18:05:00.000Z",
    summary: "Publish the selected issue.",
  };
  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT set_config('faultline.organization_id', $1, true)",
      [organizationId],
    );
    await client.query(
      `INSERT INTO faultline_approvals
         (organization_id, id, document, updated_at)
       VALUES ($1, $2, $3::jsonb, $4::timestamptz)`,
      [
        organizationId,
        approvalId,
        JSON.stringify(approval),
        approval.requestedAt,
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function waitForBlockedClient(
  probe: PoolClient,
  blockerPid: number,
): Promise<void> {
  const timeoutAt = Date.now() + 5_000;
  while (Date.now() < timeoutAt) {
    const result = await probe.query<{ blocked: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
         WHERE $1 = ANY(pg_blocking_pids(pid))
       ) AS blocked`,
      [blockerPid],
    );
    if (result.rows[0]?.blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the job update to reach the row lock.");
}
