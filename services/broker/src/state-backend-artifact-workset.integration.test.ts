import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { BrokerStore } from "./store.js";
import { brokerStore, withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `faultline_migration_artifact_workset_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;
let backend: PostgresStateBackend;

function artifact(organizationId: string, operationKey: string) {
  return {
    organizationId, operationKey, actor: "test", category: "verification-output" as const,
    objectKey: `${organizationId}/${operationKey}`, contentType: "application/json",
    byteLength: 1, sha256: "a".repeat(64), expiresAt: "2099-01-01T00:00:00.000Z",
  };
}

describe.runIf(Boolean(databaseUrl))("bounded artifact transactions", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl! });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connectionString = withSearchPath(databaseUrl!, schema);
    pool = new Pool({ connectionString });
    const previousTimeout = process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS;
    process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS = "2000";
    try { backend = new PostgresStateBackend(connectionString); }
    finally {
      if (previousTimeout === undefined) delete process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS;
      else process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS = previousTimeout;
    }
    await backend.initialize({ schemaVersion: 23 });
  });
  afterAll(async () => {
    await backend?.close();
    await pool?.end();
    try { await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin?.end(); }
  });

  it("uploads with 72,000 retained artifacts while unrelated collections are locked", async () => {
    const org = "org_scale";
    const store = brokerStore(backend);
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT set_config('faultline.organization_id', $1, true)", [org]);
      const seed = { ...artifact(org, "retained"), createdAt: new Date().toISOString() };
      await blocker.query(`INSERT INTO faultline_artifacts (organization_id, id, document, expires_at)
        SELECT $1, 'art_retained_' || n,
          $2::jsonb || jsonb_build_object('id', 'art_retained_' || n, 'operationKey', 'retained:' || n), $3
        FROM generate_series(1, 72000) n`, [org, JSON.stringify(seed), seed.expiresAt]);
      await blocker.query("COMMIT");
      await blocker.query("BEGIN");
      await blocker.query("SELECT set_config('faultline.organization_id', $1, true)", [org]);
      for (const collection of ["artifactDeletionJobs", "jobs", "incidents"]) {
        await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`faultline-collection:${org}:${collection}`]);
      }
      await blocker.query("SELECT id FROM faultline_artifacts WHERE organization_id = $1 AND id = 'art_retained_1' FOR UPDATE", [org]);
      const created = await store.createArtifact(artifact(org, "new-upload"));
      expect(await store.getArtifactByOperationKey(org, "new-upload")).toEqual(created);
      expect(await store.getArtifactByOperationKey("org_other", "new-upload")).toBeUndefined();
      const count = await blocker.query("SELECT count(*)::int AS count FROM faultline_artifacts WHERE organization_id = $1", [org]);
      expect(count.rows[0].count).toBe(72001);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
  });

  it("serializes identical retries and enforces quota across concurrent creates", async () => {
    const store = new BrokerStore(backend, { tenantLimits: { artifacts: 1 } });
    const input = artifact("org_quota", "same-upload");
    const results = await Promise.all([store.createArtifact(input), store.createArtifact(input)]);
    expect(results[0]!.id).toBe(results[1]!.id);
    await expect(store.createArtifact({ ...input, sha256: "b".repeat(64) })).rejects.toThrow("different content");
    await expect(store.createArtifact(artifact("org_quota", "another-upload"))).rejects.toThrow("quota reached");
    const competing = await Promise.allSettled([
      store.createArtifact(artifact("org_race", "upload-one")),
      store.createArtifact(artifact("org_race", "upload-two")),
    ]);
    expect(competing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await expect(store.createArtifact({ ...artifact("org_bad_job", "upload"), jobId: "job_missing" })).rejects.toThrow("does not belong");
  });

  it("claims disjoint batches, checks claim tokens, and completes only the selected deletion", async () => {
    const org = "org_delete";
    const store = brokerStore(backend);
    const retained = await store.createArtifact(artifact(org, "retained"));
    const doomed = await store.createArtifact(artifact(org, "doomed-upload"));
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT set_config('faultline.organization_id', $1, true)", [org]);
      for (let n = 0; n < 4; n++) {
        const id = `del_${n}`;
        const now = new Date().toISOString();
        const document = { id, organizationId: org, artifactId: n === 0 ? doomed.id : `art_old_${n}`,
          category: "verification-output", objectKey: `${org}/${n}`, state: "queued", attempts: 0,
          createdAt: now, updatedAt: now };
        await writer.query("INSERT INTO faultline_artifact_deletion_jobs VALUES ($1, $2, $3::jsonb, $4)",
          [org, id, JSON.stringify(document), now]);
      }
      await writer.query("COMMIT");
      await expect(store.createArtifact(artifact(org, "doomed-upload"))).rejects.toThrow("retention deletion has started");
      const batches = await Promise.all([store.claimArtifactDeletionJobs("worker_a", 2), store.claimArtifactDeletionJobs("worker_b", 2)]);
      const claims = batches.flat();
      expect(claims).toHaveLength(4);
      expect(new Set(claims.map((claim) => claim.id)).size).toBe(4);
      const claim = claims.find((candidate) => candidate.artifactId === doomed.id)!;
      await writer.query("BEGIN");
      await writer.query("SELECT set_config('faultline.organization_id', $1, true)", [org]);
      await writer.query("SELECT id FROM faultline_artifacts WHERE organization_id = $1 AND id = $2 FOR UPDATE", [org, retained.id]);
      expect(await store.completeArtifactDeletion(org, claim.id, "wrong-token")).toBe(false);
      expect(await store.completeArtifactDeletion(org, claim.id, claim.claimToken)).toBe(true);
      expect(await store.getArtifact(org, retained.id)).toBeDefined();
      expect(await store.getArtifact(org, doomed.id)).toBeUndefined();
      const retry = claims.find((candidate) => candidate.id !== claim.id)!;
      expect(await store.failArtifactDeletion(org, retry.id, retry.claimToken)).toBe(true);
      const jobs = await store.listArtifactDeletionJobs(org);
      expect(jobs.find((job) => job.id === retry.id)?.state).toBe("retry_wait");
      expect(jobs.filter((job) => job.state === "leased")).toHaveLength(2);
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });
});
