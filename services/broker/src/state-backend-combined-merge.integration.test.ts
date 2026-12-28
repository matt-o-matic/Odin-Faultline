import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IncidentSchema, InvestigationJobSchema, type AgentInventory } from "@faultline/contracts";
import { PostgresStateBackend } from "./state-backend.js";
import { brokerStore, withSearchPath } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `faultline_migration_combined_merge_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;
let backend: PostgresStateBackend;
const at = "2026-09-19T12:00:00.000Z";

describe.runIf(Boolean(databaseUrl))("bounded combined incident merge propagation", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl! });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connectionString = withSearchPath(databaseUrl!, schema);
    pool = new Pool({ connectionString });
    const oldTimeout = process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS;
    process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS = "2000";
    try { backend = new PostgresStateBackend(connectionString); }
    finally {
      if (oldTimeout === undefined) delete process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS;
      else process.env.FAULTLINE_POSTGRES_STATEMENT_TIMEOUT_MS = oldTimeout;
    }
    await backend.initialize({ schemaVersion: 23 });
  });
  afterAll(async () => {
    await backend?.close();
    await pool?.end();
    try { await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin?.end(); }
  });

  it.each(["manual", "automatic"])("closes linked siblings through %s refresh while unrelated tenant rows stay locked", async (mode) => {
    const organizationId = `org_${mode}`;
    const primary = IncidentSchema.parse({
      id: "inc_primary", organizationId, correlationId: "cor_test", traceId: "trace_test",
      title: "Combined failure", fingerprint: "combined", state: "active", status: "triaged", severity: "error",
      occurrences: 1, firstSeenAt: at, lastSeenAt: at, timeline: [],
      error: { organizationId, source: "flat-file", service: "api", environment: "production", severity: "error",
        message: "Failure", occurredAt: at, repository: { slug: "acme/api" }, attributes: {} },
    });
    const reference = { organizationId, adapterId: "github", kind: "pull-request", externalId: "42",
      url: "https://github.com/acme/api/pull/42", status: "OPEN" };
    const job = InvestigationJobSchema.parse({
      id: "job_combined", organizationId, incidentId: primary.id, correlationId: "cor_test", traceId: "trace_test",
      repositorySlug: "acme/api", createdAt: at, updatedAt: at, attempts: 1, state: "complete", claimedBy: "dev_owner",
      engineWorkspace: { stationId: "dev_owner", status: "retained", retainedAt: at },
      combinedIncidentIds: ["inc_linked", "inc_newer", "inc_reassigned"], providerReferences: [reference],
      sessionCleanup: { status: "pending", attempts: 0, eligibleAt: at, nextCheckAt: at, archivedSessionIds: [] },
    });
    const siblings = job.combinedIncidentIds!.map((id) => ({
      ...structuredClone(primary), id, combinedInvestigation: {
        jobId: id === "inc_reassigned" ? "job_other" : job.id, primaryIncidentId: primary.id,
        combinedAt: at, combinedBy: "operator",
      },
    }));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      for (const incident of [primary, ...siblings]) {
        await client.query("INSERT INTO faultline_incidents VALUES ($1, $2, $3::jsonb, $4)",
          [organizationId, incident.id, JSON.stringify(incident), at]);
      }
      const newer = { ...job, id: "job_newer", incidentId: "inc_newer", combinedIncidentIds: [], state: "queued", createdAt: "2026-09-19T13:00:00.000Z" };
      for (const record of [job, newer]) {
        await client.query("INSERT INTO faultline_jobs VALUES ($1, $2, $3::jsonb, $4)",
          [organizationId, record.id, JSON.stringify(record), at]);
      }
      await client.query(`INSERT INTO faultline_incidents SELECT $1, 'inc_unrelated_' || n,
        $2::jsonb || jsonb_build_object('id', 'inc_unrelated_' || n), $3 FROM generate_series(1, 1000) n`,
      [organizationId, JSON.stringify(primary), at]);
      await client.query("COMMIT");
      await client.query("BEGIN");
      await client.query("SELECT set_config('faultline.organization_id', $1, true)", [organizationId]);
      await client.query("SELECT id FROM faultline_incidents WHERE organization_id = $1 AND id IN ('inc_unrelated_1', 'inc_reassigned') FOR UPDATE", [organizationId]);
      const store = brokerStore(backend);
      const agent = { id: "dev_owner", organizationId } as AgentInventory;
      const merged = { ...job.providerReferences[0]!, status: "MERGED" };
      if (mode === "manual") await store.setPullRequestStatus(agent, job.id, merged);
      else await store.setSessionCleanup(agent, job.id, { cleanup: job.sessionCleanup!, providerReferences: [merged] });
      const result = await client.query<{ id: string; document: Record<string, unknown> }>(
        "SELECT id, document FROM faultline_incidents WHERE organization_id = $1 AND id = ANY($2::text[]) ORDER BY id",
        [organizationId, [primary.id, ...job.combinedIncidentIds!, "inc_unrelated_1"]],
      );
      const states = new Map(result.rows.map((row) => [row.id, row.document]));
      for (const id of [primary.id, "inc_linked"]) {
        expect(states.get(id)).toMatchObject({ state: "closed", status: "resolved", closure: { closedBy: "system:pr-merge" } });
      }
      for (const id of ["inc_newer", "inc_reassigned", "inc_unrelated_1"]) {
        expect(states.get(id)).toMatchObject({ state: "active", status: "triaged" });
        expect(states.get(id)?.closure).toBeUndefined();
      }
      const desired = await store.getRepositoryDesiredState(organizationId);
      expect(await backend.readTicketClosureDocument(organizationId, job.id)).toMatchObject({
        job: { id: job.id }, incident: { id: primary.id, state: "closed" },
        authoritativeJobId: job.id, newestJobId: job.id, desiredState: { revisionId: desired.revisionId },
      });
      expect(await backend.readTicketClosureDocument("org_other", job.id)).toBeUndefined();
      expect(await backend.readTicketClosureDocument(organizationId, "job_missing")).toBeUndefined();
      const running = { ...job, id: "job_running", state: "running-engine",
        createdAt: "2026-09-19T14:00:00.000Z", providerReferences: [] };
      const newestPrimary = { ...job, id: "job_latest", state: "failed",
        createdAt: "2026-09-19T15:00:00.000Z", providerReferences: [] };
      for (const record of [running, newestPrimary]) {
        await client.query("INSERT INTO faultline_jobs VALUES ($1, $2, $3::jsonb, $4)",
          [organizationId, record.id, JSON.stringify(record), at]);
      }
      await client.query("COMMIT");
      expect(await backend.readTicketClosureDocument(organizationId, job.id)).toMatchObject({
        job: { id: job.id }, authoritativeJobId: running.id, newestJobId: newestPrimary.id,
        desiredState: { revisionId: desired.revisionId },
      });
      await client.query("BEGIN");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
