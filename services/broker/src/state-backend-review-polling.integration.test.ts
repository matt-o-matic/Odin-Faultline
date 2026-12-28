import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { withSearchPath } from "./state-backend-test-fixtures.js";
import { PostgresStateBackend } from "./state-backend.js";
import { listPostgresPrBabysittingJobIds, readPostgresSessionCleanupDocument } from "./state-backend-review-polling.js";
import { SessionCleanupStore } from "./store-session-cleanup.js";
import type { StoreContext } from "./store-context.js";
import type { AgentInventory } from "@faultline/contracts";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `faultline_migration_review_poll_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
let admin: Pool;
let pool: Pool;
const now = "2026-09-23T04:00:00.000Z";

describe.runIf(Boolean(databaseUrl))("PostgreSQL review polling", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: withSearchPath(databaseUrl!, schema) });
    await pool.query(`CREATE TABLE faultline_jobs (organization_id text, id text, document jsonb, PRIMARY KEY (organization_id, id));
      CREATE TABLE faultline_incidents (organization_id text, id text, document jsonb, PRIMARY KEY (organization_id, id));`);
    for (const organizationId of ["org_one", "org_other"]) {
      await pool.query("INSERT INTO faultline_incidents VALUES ($1, 'inc_one', $2)", [organizationId, { id: "inc_one", organizationId }]);
    }
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });

  it("adds polling indexes when the database already has the current schema version", async () => {
    const upgradeSchema = `${schema}_upgrade`;
    await admin.query(`CREATE SCHEMA ${upgradeSchema}`);
    const url = withSearchPath(databaseUrl!, upgradeSchema);
    const backend = new PostgresStateBackend(url);
    const upgrade = new Pool({ connectionString: url });
    try {
      await backend.initialize({ schemaVersion: 13 });
      await upgrade.query("DROP INDEX faultline_jobs_babysitting_idx, faultline_jobs_session_cleanup_idx, faultline_outbox_pending_push_idx");
      await backend.initialize({ schemaVersion: 13 });
      const indexes = await upgrade.query("SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND indexname = ANY($2::text[])",
        [upgradeSchema, ["faultline_jobs_babysitting_idx", "faultline_jobs_session_cleanup_idx", "faultline_outbox_pending_push_idx"]]);
      expect(indexes.rows).toHaveLength(3);
    } finally {
      await backend.close();
      await upgrade.end();
      await admin.query(`DROP SCHEMA ${upgradeSchema} CASCADE`);
    }
  });

  it("returns only enabled babysitting IDs belonging to the requesting station and tenant", async () => {
    await job("watch", { prBabysitting: { enabled: true, nextCheckAt: now } });
    await job("off", { prBabysitting: { enabled: false, nextCheckAt: now } });
    await job("other-station", { engineWorkspace: { stationId: "dev_other" }, prBabysitting: { enabled: true, nextCheckAt: now } });
    await job("other-tenant", { organizationId: "org_other", prBabysitting: { enabled: true, nextCheckAt: now } });
    expect(await listPostgresPrBabysittingJobIds(pool, "org_one", "dev_one")).toEqual(["watch"]);
    expect(await listPostgresPrBabysittingJobIds(pool, "org_empty", "dev_one")).toEqual([]);
  });

  it("filters history, ownership, due dates and terminal cleanup before returning documents", async () => {
    await pool.query("DELETE FROM faultline_jobs");
    const cleanup = { status: "pending", eligibleAt: now, nextCheckAt: now };
    const open = [{ kind: "pull-request", status: "OPEN" }];
    await job("legacy", { state: "failed", providerReferences: open });
    await job("due", { sessionCleanup: cleanup });
    await job("future", { sessionCleanup: { ...cleanup, nextCheckAt: "2026-09-23T04:01:00.000Z" } });
    await job("done", { sessionCleanup: { ...cleanup, status: "complete" }, providerReferences: open });
    await job("archived", { sessionCleanup: cleanup, archivedAt: now });
    await job("other-station", { sessionCleanup: cleanup, engineWorkspace: { stationId: "dev_other" } });
    await job("other-tenant", { organizationId: "org_other", sessionCleanup: cleanup });
    await job("not-complete", { state: "failed", sessionCleanup: cleanup });
    await job("timed-out", { sessionCleanup: { ...cleanup, status: "timed-out" } });
    await job("merged", { providerReferences: [{ kind: "pull-request", status: "MERGED" }] });
    const closed = { kind: "pull-request", status: "CLOSED" };
    await job("closed", { providerReferences: [closed], sessionCleanup: cleanup });
    await job("closed-failed", { state: "failed", providerReferences: [closed] });
    await job("closed-and-open", { state: "failed", providerReferences: [closed, ...open] });
    await job("recent-review", { providerReferences: open, sessionCleanup: { ...cleanup, lastCheckedAt: "2026-09-23T03:55:00.001Z" } });
    await job("due-review", { providerReferences: open, sessionCleanup: { ...cleanup, status: "timed-out", lastCheckedAt: "2026-09-23T03:55:00.000Z", nextCheckAt: "2026-09-24T00:00:00.000Z" } });
    const retained = { state: "failed", repositorySlug: "acme/api", engineWorkspace: { stationId: "dev_one", status: "retained" } };
    await job("takeover", retained);
    await job("takeover-recent", { ...retained, sessionCleanup: { ...cleanup, lastCheckedAt: "2026-09-23T03:59:00.000Z" } });
    await job("takeover-active", { ...retained, state: "running-engine" });
    await job("takeover-archived", { ...retained, archivedAt: now });
    await job("takeover-other-owner", { ...retained, engineWorkspace: { stationId: "dev_other", status: "retained" } });
    const result = await readPostgresSessionCleanupDocument(pool, "org_one", "dev_one", now, 20) as { jobs: { id: string }[]; incidents: { organizationId: string }[] };
    expect(result.jobs.map(value => value.id)).toEqual(["due-review", "closed-and-open", "due", "legacy", "takeover"]);
    expect(result.incidents).toEqual([{ id: "inc_one", organizationId: "org_one" }]);
    const limited = await readPostgresSessionCleanupDocument(pool, "org_one", "dev_one", now, 1) as { jobs: { id: string }[] };
    expect(limited.jobs.map(value => value.id)).toEqual(["due-review"]);
  });

  it("paces PR discovery by the run's last Hub activity, in SQL and in the store alike", async () => {
    await pool.query("DELETE FROM faultline_jobs");
    await pool.query(`UPDATE faultline_incidents SET document = document || '{"error": {}}'`);
    const ago = (milliseconds: number) => new Date(Date.parse(now) - milliseconds).toISOString();
    const minute = 60_000;
    const day = 24 * 60 * minute;
    const retained = { state: "failed", repositorySlug: "acme/api", engineWorkspace: { stationId: "dev_one", status: "retained" } };
    const checked = (milliseconds: number) => ({ sessionCleanup: { status: "pending", eligibleAt: ago(40 * day),
      nextCheckAt: ago(milliseconds), lastCheckedAt: ago(milliseconds), attempts: 1, archivedSessionIds: [] } });
    await job("active-due", { ...retained, lastActivityAt: ago(60 * minute), ...checked(5 * minute) });
    await job("active-recent", { ...retained, lastActivityAt: ago(60 * minute), ...checked(4 * minute) });
    await job("idle-recent", { ...retained, lastActivityAt: ago(2 * day), ...checked(59 * minute) });
    await job("idle-due", { ...retained, lastActivityAt: ago(2 * day), ...checked(61 * minute) });
    await job("updated-fallback", { ...retained, updatedAt: ago(29 * day), ...checked(62 * minute) });
    await job("stale", { ...retained, lastActivityAt: ago(30 * day), ...checked(day) });
    await job("stale-unchecked", { ...retained, lastActivityAt: ago(31 * day) });
    await job("removed-backoff", { engineWorkspace: { stationId: "dev_one", status: "removed" }, lastActivityAt: ago(2 * day),
      sessionCleanup: { ...checked(10 * minute).sessionCleanup, nextCheckAt: ago(minute) } });
    await job("open-pr-old", { lastActivityAt: ago(60 * day), providerReferences: [{ kind: "pull-request", status: "OPEN" }], ...checked(6 * minute) });
    const expected = ["updated-fallback", "idle-due", "open-pr-old", "active-due"];
    const result = await readPostgresSessionCleanupDocument(pool, "org_one", "dev_one", now, 20) as { jobs: { id: string }[] };
    expect(result.jobs.map(value => value.id)).toEqual(expected);
    const store = new SessionCleanupStore({ backend: { readSessionCleanupDocument: (organizationId: string, agentId: string, at: string, limit: number) =>
      readPostgresSessionCleanupDocument(pool, organizationId, agentId, at, limit) } } as unknown as StoreContext);
    const everything = await pool.query<{ document: Record<string, unknown> }>("SELECT document FROM faultline_jobs");
    const unfiltered = new SessionCleanupStore({ backend: {}, read: async () => ({
      jobs: everything.rows.map(row => row.document), incidents: [{ id: "inc_one", organizationId: "org_one", error: {} }] }) } as unknown as StoreContext);
    for (const candidate of [store, unfiltered]) {
      const candidates = await candidate.listSessionCleanupCandidates({ id: "dev_one", organizationId: "org_one" } as AgentInventory, now);
      expect(candidates.map(({ job }) => job.id).sort()).toEqual([...expected].sort());
    }
  });
});

async function job(id: string, changes: Record<string, unknown>) {
  const document = { id, organizationId: "org_one", incidentId: "inc_one", state: "complete", engineWorkspace: { stationId: "dev_one" }, providerReferences: [], ...changes };
  await pool.query("INSERT INTO faultline_jobs VALUES ($1, $2, $3)", [document.organizationId, id, document]);
}
