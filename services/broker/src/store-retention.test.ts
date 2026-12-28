import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import { processArtifactRetention } from "./artifact-retention-worker.js";
import { BrokerStore } from "./store.js";
import { artifactRetentionDays } from "./routes/artifact-routes.js";

const temporaryDirectories: string[] = [];
const displaySecret = "retention-test-pairing-display-secret-with-32-characters";

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("RetentionStore", () => {
  it("applies T3 retention overrides by category and rejects malformed day values", () => {
    vi.stubEnv("T3_RAW_SESSION_RETENTION_DAYS", "29");
    vi.stubEnv("T3_SESSION_ROLLUP_RETENTION_DAYS", "179");
    expect(artifactRetentionDays("t3-transcript", 365)).toBe(29);
    expect(artifactRetentionDays("t3-orchestration-events", 365)).toBe(29);
    expect(artifactRetentionDays("t3-session-rollup", 365)).toBe(179);
    expect(artifactRetentionDays("patch", 365)).toBe(365);
    vi.stubEnv("T3_RAW_SESSION_RETENTION_DAYS", "90junk");
    expect(() => artifactRetentionDays("t3-transcript", 30)).toThrow(/whole number/);
  });

  it("preserves schema-invalid incidents instead of failing or deleting them", async () => {
    const { store } = await temporaryStore();
    const document = await store.backend.read() as {
      incidents: Array<Record<string, unknown>>;
    };
    document.incidents.push({
      id: "inc_invalid-retention",
      organizationId: DEFAULT_ORGANIZATION_ID,
      title: "Preserved invalid incident",
      state: "open",
      status: "new",
      lastSeenAt: "2020-01-01T00:00:00.000Z",
    });
    await store.backend.write(document);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(store.runTenantRetentionSweep(
      DEFAULT_ORGANIZATION_ID,
      new Date("2026-08-18T12:00:00.000Z"),
    )).resolves.toBeDefined();

    const persisted = await store.backend.read() as {
      incidents: Array<{ id?: string; error?: unknown }>;
    };
    const invalid = persisted.incidents.find(
      (incident) => incident.id === "inc_invalid-retention",
    );
    expect(invalid).toBeDefined();
    expect(invalid?.error).toBeUndefined();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(
      "Preserving schema-invalid incident inc_invalid-retention",
    ));
    warning.mockRestore();
  });

  it("sweeps the exact 29/30, 89/90, and 179/180-day artifact boundaries and audits the result", async () => {
    const { store } = await temporaryStore();
    const now = new Date("2026-08-04T16:00:00.000Z");
    const artifacts = [
      { category: "patch" as const, name: "detail-29", days: 29 },
      { category: "patch" as const, name: "detail-30", days: 30 },
      { category: "t3-transcript" as const, name: "raw-89", days: 89 },
      { category: "t3-transcript" as const, name: "raw-90", days: 90 },
      { category: "t3-session-rollup" as const, name: "rollup-179", days: 179 },
      { category: "t3-session-rollup" as const, name: "rollup-180", days: 180 },
    ];
    for (const artifact of artifacts) {
      const expiryDays = artifact.category === "patch"
        ? 30
        : artifact.category === "t3-transcript" ? 90 : 180;
      await store.createArtifact({
        organizationId: DEFAULT_ORGANIZATION_ID,
        actor: "developer:retention-test",
        category: artifact.category,
        operationKey: `retention:boundary:${artifact.name}`,
        objectKey: `org_local/${artifact.name}`,
        contentType: "application/octet-stream",
        byteLength: 1,
        sha256: "d".repeat(64),
        expiresAt: new Date(
          artifact.days === expiryDays
            ? now.getTime() - 1
            : now.getTime() + 1,
        ).toISOString(),
      });
      if (artifact.category !== "patch") {
        await setArtifactCreatedAt(
          store,
          new Date(now.getTime() - artifact.days * 86_400_000).toISOString(),
          `retention:boundary:${artifact.name}`,
        );
      }
    }

    const result = await store.runTenantRetentionSweep(
      DEFAULT_ORGANIZATION_ID,
      now,
      { actor: "system:retention-boundary", correlationId: "corr_boundary" },
    );
    expect(result.queuedArtifactDeletions).toBe(3);
    expect((await store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID)).map((job) => job.category).sort())
      .toEqual([
        "patch", "t3-session-rollup", "t3-transcript",
      ].sort());
    expect(await store.listAudits(DEFAULT_ORGANIZATION_ID)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actor: "system:retention-boundary",
          action: "retention.sweep",
          targetId: DEFAULT_ORGANIZATION_ID,
          correlationId: "corr_boundary",
          outcome: "succeeded",
          counts: expect.objectContaining({ queuedArtifactDeletions: 3 }),
        }),
      ]),
    );
  });

  it("applies changed T3 rolling windows to retained artifacts by createdAt", async () => {
    const now = new Date("2026-08-04T16:00:00.000Z");
    const createdAt = new Date(now.getTime() - 45 * 86_400_000).toISOString();

    vi.stubEnv("T3_RAW_SESSION_RETENTION_DAYS", "30");
    vi.stubEnv("T3_SESSION_ROLLUP_RETENTION_DAYS", "180");
    const shortened = await temporaryStore();
    const shortenedArtifacts = await createT3Artifacts(
      shortened.store,
      "shortened",
      new Date(now.getTime() + 86_400_000).toISOString(),
    );
    await setArtifactCreatedAt(shortened.store, createdAt);

    expect((await shortened.store.runTenantRetentionSweep(
      DEFAULT_ORGANIZATION_ID,
      now,
    )).queuedArtifactDeletions).toBe(2);
    expect((await shortened.store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID))
      .map((job) => job.artifactId)
      .sort()).toEqual(shortenedArtifacts.slice(0, 2).map((artifact) => artifact.id).sort());

    vi.stubEnv("T3_RAW_SESSION_RETENTION_DAYS", "90");
    const extended = await temporaryStore();
    await createT3Artifacts(
      extended.store,
      "extended",
      new Date(now.getTime() - 86_400_000).toISOString(),
    );
    await setArtifactCreatedAt(extended.store, createdAt);

    expect((await extended.store.runTenantRetentionSweep(
      DEFAULT_ORGANIZATION_ID,
      now,
    )).queuedArtifactDeletions).toBe(0);
  });

  it("keeps an expired artifact hidden while durable deletion retries, then retains a content-free tombstone", async () => {
    const { store, path } = await temporaryStore();
    const now = new Date();
    const artifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "patch",
      operationKey: "retention:test:retryable-patch",
      objectKey: "org_local/expired.patch",
      contentType: "text/x-diff",
      byteLength: 42,
      sha256: "a".repeat(64),
      expiresAt: new Date(now.getTime() - 1_000).toISOString(),
    });

    expect((await store.runRetentionSweep(now)).queuedArtifactDeletions).toBe(1);
    expect(await store.getArtifact(DEFAULT_ORGANIZATION_ID, artifact.id)).toBeUndefined();
    const first = (await store.claimArtifactDeletionJobs("worker-a", 10, now))[0]!;
    expect(first).toMatchObject({ artifactId: artifact.id, attempts: 1 });
    expect(await store.claimArtifactDeletionJobs("worker-b", 10, now)).toHaveLength(0);
    expect(await store.failArtifactDeletion(
      DEFAULT_ORGANIZATION_ID,
      first.id,
      first.claimToken,
      now,
    )).toBe(true);
    expect(await store.claimArtifactDeletionJobs(
      "worker-b",
      10,
      new Date(now.getTime() + 59_000),
    )).toHaveLength(0);

    const restarted = new BrokerStore(path, { pairingDisplaySecret: displaySecret });
    await restarted.initialize();
    const retry = (await restarted.claimArtifactDeletionJobs(
      "worker-after-restart",
      10,
      new Date(now.getTime() + 61_000),
    ))[0]!;
    expect(retry).toMatchObject({ artifactId: artifact.id, attempts: 2 });
    expect(await restarted.completeArtifactDeletion(
      DEFAULT_ORGANIZATION_ID,
      retry.id,
      retry.claimToken,
      new Date(now.getTime() + 62_000),
    )).toBe(true);
    expect(await restarted.getArtifact(DEFAULT_ORGANIZATION_ID, artifact.id)).toBeUndefined();
    const tombstones = await restarted.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID);
    expect(tombstones).toEqual([
      expect.objectContaining({
        artifactId: artifact.id,
        state: "completed",
      }),
    ]);
    expect(tombstones[0]).not.toHaveProperty("objectKey");
    expect(tombstones[0]).not.toHaveProperty("failureCode");
    await restarted.runRetentionSweep(new Date(now.getTime() + 364 * 86_400_000));
    expect(await restarted.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID)).toHaveLength(1);
    await restarted.runRetentionSweep(new Date(now.getTime() + 366 * 86_400_000));
    expect(await restarted.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID)).toHaveLength(0);
  });

  it("reports storage deletion failures without returning object keys or storage error detail", async () => {
    const { store } = await temporaryStore();
    const now = new Date();
    await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "raw-log",
      objectKey: "org_local/private/raw.log",
      contentType: "text/plain",
      byteLength: 99,
      sha256: "b".repeat(64),
      expiresAt: new Date(now.getTime() - 1_000).toISOString(),
    });
    await store.runRetentionSweep(now);

    const result = await processArtifactRetention(
      store,
      { delete: async () => { throw new Error("vendor failure containing private/raw.log"); } },
      "worker-safe-error",
      { maximumBatches: 1 },
    );
    expect(result).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
    expect(JSON.stringify(result)).not.toContain("private/raw.log");
    expect(JSON.stringify(result)).not.toContain("vendor failure");
    expect((await store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID))[0]).toMatchObject({
      state: "retry_wait",
      failureCode: "object-delete-failed",
      objectKey: "org_local/private/raw.log",
    });
  });

  it("deletes an object before removing its metadata and retaining a content-free tombstone", async () => {
    const { store } = await temporaryStore();
    const now = new Date();
    const artifact = await store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "verification-output",
      objectKey: "org_local/verification/output.txt",
      contentType: "text/plain",
      byteLength: 72,
      sha256: "c".repeat(64),
      expiresAt: new Date(now.getTime() - 1_000).toISOString(),
    });
    await store.runRetentionSweep(now);
    const deleted: string[] = [];

    const result = await processArtifactRetention(
      store,
      { delete: async (objectKey) => { deleted.push(objectKey); } },
      "worker-success",
    );

    expect(result).toEqual({ claimed: 1, completed: 1, failed: 0, failures: [] });
    expect(deleted).toEqual(["org_local/verification/output.txt"]);
    const persisted = await store.backend.read({ organizationId: DEFAULT_ORGANIZATION_ID }) as {
      artifacts?: Array<{ id?: string }>;
    };
    expect(persisted.artifacts?.some((candidate) => candidate.id === artifact.id)).toBe(false);
    const tombstones = await store.listArtifactDeletionJobs(DEFAULT_ORGANIZATION_ID);
    expect(tombstones).toEqual([
      expect.objectContaining({
        artifactId: artifact.id,
        state: "completed",
      }),
    ]);
    expect(tombstones[0]).not.toHaveProperty("objectKey");
  });

  it("manually sweeps one tenant while retaining high-level incident and agent state", async () => {
    const { store } = await temporaryStore();
    const otherOrganization = "org_retention_other";
    await store.saveRetentionPolicy(
      { detailedDays: 365, highLevelDays: 365 },
      "oidc:other-admin",
      otherOrganization,
    );
    const primary = await store.recordError(observedError(DEFAULT_ORGANIZATION_ID, "primary"));
    const other = await store.recordError(observedError(otherOrganization, "other"));
    const agent = await activeTestAgent(store);
    const observedAt = new Date().toISOString();
    await store.updateObservedState(agent, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: agent.id,
      observedAt,
      activeCommands: [],
      connection: {
        state: "connected",
        transport: "websocket",
        since: observedAt,
        reconnects: 1,
        lastError: "temporary connection detail",
      },
      capacity: { active: 0, maximum: 1 },
      engineAccounts: {
        adapterId: "codex",
        adapterLabel: "Codex",
        supportsLimitReporting: true,
        observedAt,
        accounts: [{
          id: "account-test",
          provider: "codex",
          label: "Test account",
          active: true,
          authenticated: true,
          limits: {
            availability: "available",
            source: "app-server",
            collectedAt: observedAt,
            windows: [{
              id: "five-hour",
              label: "Five hour",
              usedPercent: 10,
              resetsAt: new Date(Date.now() + 60_000).toISOString(),
            }],
          },
        }],
      },
      update: {
        currentVersion: "0.1.0",
        state: "healthy",
        lastCheckedAt: observedAt,
      },
    });

    const result = await store.runTenantRetentionSweep(
      DEFAULT_ORGANIZATION_ID,
      new Date(Date.now() + 31 * 86_400_000),
    );
    expect(result.organizationsProcessed).toBe(1);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).find(
      (audit) => audit.action === "retention.sweep",
    )).toMatchObject({
      actor: "system:retention",
      reason: "Tenant retention policy enforced.",
      counts: {
        queuedArtifactDeletions: result.queuedArtifactDeletions,
        detailedRecordsPruned: result.detailedRecordsPruned,
        highLevelRecordsDeleted: result.highLevelRecordsDeleted,
      },
    });
    const retained = await store.getIncident(primary.incident.id, DEFAULT_ORGANIZATION_ID);
    expect(retained).toMatchObject({
      id: primary.incident.id,
      error: { attributes: {} },
    });
    expect(retained?.error.stack).toBeUndefined();
    expect(retained?.error.message).toBe(retained?.title);
    expect(retained?.recurrence?.recentOccurrences).toBeUndefined();
    expect((await store.getIncident(other.incident.id, otherOrganization))?.error.attributes)
      .toMatchObject({ requestId: "other-request" });
    const observed = (await store.listObservedStates(DEFAULT_ORGANIZATION_ID))[0]!;
    expect(observed.engineAccounts).toBeUndefined();
    expect(observed.connection?.lastError).toBeUndefined();
    expect(observed.update).toMatchObject({ currentVersion: "0.1.0", state: "healthy" });
  });

  it("keeps Device and pairing tombstones for the high-level period, then removes them", async () => {
    const { store } = await temporaryStore();
    const agent = await activeTestAgent(store);
    const device = (await store.listDevices(DEFAULT_ORGANIZATION_ID))[0]!;
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"] },
      "oidc:test:admin",
    );
    await store.revokePairingKey(DEFAULT_ORGANIZATION_ID, pairing.pairingKeyId, "oidc:test:admin");
    await store.forceRemoveDevice(DEFAULT_ORGANIZATION_ID, device.deviceId, "oidc:test:admin");
    const now = new Date();

    await store.runRetentionSweep(new Date(now.getTime() + 364 * 86_400_000));
    expect(await store.getDevice(DEFAULT_ORGANIZATION_ID, device.deviceId)).toBeDefined();
    expect((await store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]).toMatchObject({
      pairingKeyId: pairing.pairingKeyId,
      status: "revoked",
    });
    const retainedDocument = await store.backend.read({ organizationId: DEFAULT_ORGANIZATION_ID }) as {
      pairingKeys?: Array<{ pairingKeyId?: string; secretHash?: string; retentionPrunedAt?: string }>;
    };
    const retainedPairing = retainedDocument.pairingKeys?.find(
      (key) => key.pairingKeyId === pairing.pairingKeyId,
    );
    expect(retainedPairing?.secretHash).toBeUndefined();
    expect(retainedPairing?.retentionPrunedAt).toEqual(expect.any(String));

    await store.runRetentionSweep(new Date(now.getTime() + 366 * 86_400_000));
    expect(await store.getDevice(DEFAULT_ORGANIZATION_ID, device.deviceId)).toBeUndefined();
    expect(await store.listPairingKeys(DEFAULT_ORGANIZATION_ID)).toHaveLength(0);
    expect((await store.listAgents(DEFAULT_ORGANIZATION_ID)).some((item) => item.id === agent.id)).toBe(false);
  });
});

async function temporaryStore(): Promise<{ store: BrokerStore; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-retention-store-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "store.json");
  const store = new BrokerStore(path, { pairingDisplaySecret: displaySecret });
  await store.initialize();
  return { store, path };
}

async function createT3Artifacts(
  store: BrokerStore,
  prefix: string,
  expiresAt: string,
) {
  return Promise.all([
    store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "t3-transcript",
      operationKey: `retention:${prefix}:transcript`,
      objectKey: `org_local/${prefix}.transcript`,
      contentType: "application/x-ndjson",
      byteLength: 1,
      sha256: "e".repeat(64),
      expiresAt,
    }),
    store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "t3-orchestration-events",
      operationKey: `retention:${prefix}:events`,
      objectKey: `org_local/${prefix}.events`,
      contentType: "application/x-ndjson",
      byteLength: 1,
      sha256: "f".repeat(64),
      expiresAt,
    }),
    store.createArtifact({
      organizationId: DEFAULT_ORGANIZATION_ID,
      actor: "developer:retention-test",
      category: "t3-session-rollup",
      operationKey: `retention:${prefix}:rollup`,
      objectKey: `org_local/${prefix}.rollup`,
      contentType: "application/json",
      byteLength: 1,
      sha256: "0".repeat(64),
      expiresAt,
    }),
  ]);
}

async function setArtifactCreatedAt(
  store: BrokerStore,
  createdAt: string,
  operationKey?: string,
): Promise<void> {
  const document = await store.backend.read() as {
    artifacts: Array<{ createdAt: string; operationKey?: string }>;
  };
  for (const artifact of document.artifacts) {
    if (!operationKey || artifact.operationKey === operationKey) {
      artifact.createdAt = createdAt;
    }
  }
  await store.backend.write(document);
}

async function activeTestAgent(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Retention test station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [{ id: "developer.status", version: 1 }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    enrolled.id,
    "active",
    "oidc:test:admin",
  ))!;
}

function observedError(organizationId: string, service: string): ObservedError {
  return {
    organizationId,
    source: "flat-file",
    service,
    environment: "production",
    severity: "error",
    message: `Error: ${service} failed for request`,
    stack: `Error: ${service} failed\n    at test.ts:1:1`,
    occurredAt: new Date().toISOString(),
    repository: { slug: `example/${service}` },
    attributes: { requestId: `${service}-request` },
  };
}
