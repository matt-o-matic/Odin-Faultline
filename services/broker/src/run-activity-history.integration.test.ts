import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";
import { syncNormalizedTables } from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `faultline_migration_activity_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;
let backend: PostgresStateBackend;
const at = new Date().toISOString();
const event = (index: number, summary = `Message ${index}`) => ({ id: `eng_evt_history_${index}`, kind: "assistant", occurredAt: at, summary });

describe.runIf(Boolean(databaseUrl))("PostgreSQL transcript history and bounded console details", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl! });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const connectionString = withSearchPath(databaseUrl!, schema);
    pool = new Pool({ connectionString });
    backend = new PostgresStateBackend(connectionString);
    await backend.initialize({ schemaVersion: 24 });
  });
  afterAll(async () => {
    await backend?.close(); await pool?.end();
    try { await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin?.end(); }
  });

  it("stores live windows atomically, pages stable history, isolates tenants, and resumes changed events", async () => {
    const job = { id: "job_history", organizationId: "org_history", incidentId: "inc_history", state: "running-engine", createdAt: at,
      updatedAt: at, t3ThreadId: "thread_history" };
    const client = await pool.connect();
    try {
      for (let page = 0; page < 3; page++) {
        await client.query("BEGIN"); await setTenantScope(client, job.organizationId);
        await syncNormalizedTables(client, { jobs: [{ ...job, engineActivity: Array.from({ length: 100 }, (_, index) => event(page * 100 + index)) }] },
          job.organizationId, undefined, new Set(["jobs"]));
        await client.query("COMMIT");
      }
      const input = { organizationId: job.organizationId, jobId: job.id, threadId: job.t3ThreadId };
      const latest = (await backend.listRunActivity(input))!;
      expect(latest.items).toHaveLength(100);
      expect(latest.items[0]?.summary).toBe("Message 200");
      expect(latest.items[0]?.threadId).toBe(job.t3ThreadId);
      await client.query("BEGIN"); await setTenantScope(client, job.organizationId);
      await syncNormalizedTables(client, { jobs: [{ ...job, engineActivity: [event(10, "Edited older message"), event(300)] }] },
        job.organizationId, undefined, new Set(["jobs"]));
      await client.query("COMMIT");
      const middle = (await backend.listRunActivity({ ...input, before: latest.nextCursor }))!;
      const first = (await backend.listRunActivity({ ...input, before: middle.nextCursor }))!;
      expect(first.items[0]?.summary).toBe("Message 0");
      expect(first.nextCursor).toBeUndefined();
      expect(new Set([...first.items, ...middle.items, ...latest.items].map((item) => item.id)).size).toBe(300);
      const changes = (await backend.listRunActivity({ ...input, after: latest.liveCursor }))!;
      expect(changes.items.map((item) => item.summary)).toEqual(["Edited older message", "Message 300"]);
      expect(await backend.listRunActivity({ ...input, organizationId: "org_other" })).toBeUndefined();
      expect((await backend.listRunActivity({ ...input, after: changes.liveCursor }))!.items).toEqual([]);
      await client.query("BEGIN"); await setTenantScope(client, job.organizationId);
      await client.query("DELETE FROM faultline_jobs WHERE organization_id=$1 AND id=$2", [job.organizationId, job.id]);
      await client.query("COMMIT");
      expect(await backend.listRunActivity(input)).toBeUndefined();
    } finally { client.release(); }
  });

  it("reads a selected run without other transcripts and aggregates duplicate and combined children", async () => {
    const organizationId = "org_detail";
    const incident = { id: "inc_detail", organizationId, occurrences: 1 };
    const job = { id: "job_detail", organizationId, incidentId: incident.id, state: "running-engine", engineActivity: Array.from({ length: 100 }, (_, index) => event(index)) };
    const client = await pool.connect();
    try {
      await client.query("BEGIN"); await setTenantScope(client, organizationId);
      await client.query("INSERT INTO faultline_incidents VALUES ($1,$2,$3::jsonb,$4)", [organizationId, incident.id, JSON.stringify(incident), at]);
      await client.query("INSERT INTO faultline_jobs VALUES ($1,$2,$3::jsonb,$4)", [organizationId, job.id, JSON.stringify(job), at]);
      await client.query(`INSERT INTO faultline_incidents SELECT $1, 'inc_child_' || n,
        jsonb_build_object('id','inc_child_' || n,'organizationId',$1::text,'duplicateOfIncidentId',$2::text,'occurrences',2), $3
        FROM generate_series(1,6000) n`, [organizationId, incident.id, at]);
      await client.query(`INSERT INTO faultline_incidents VALUES ($1,'inc_combined', $2::jsonb, $3)`, [organizationId,
        JSON.stringify({ ...incident, id: "inc_combined", combinedInvestigation: { jobId: job.id, primaryIncidentId: incident.id } }), at]);
      await client.query(`INSERT INTO faultline_jobs SELECT $1,'job_other_' || n,
        $2::jsonb || jsonb_build_object('id','job_other_' || n,'incidentId','inc_unrelated'),$3 FROM generate_series(1,200) n`, [organizationId, JSON.stringify(job), at]);
      await client.query("COMMIT");
      const detail = await backend.readConsoleDetail({ organizationId, jobId: job.id }) as Record<string, any>;
      expect(detail.jobs).toHaveLength(1);
      expect(detail.jobs[0].engineActivity).toBeUndefined();
      expect(detail.incidents).toHaveLength(1);
      expect(detail.linkedDuplicateCount).toBe(6000);
      expect(detail.linkedDuplicateOccurrences).toBe(12000);
      expect(detail.combinedIncidentCount).toBe(1);
      const child = await backend.readConsoleDetail({ organizationId, incidentId: "inc_combined" }) as Record<string, any>;
      expect(child.jobs.map((item: any) => item.id)).toEqual([job.id]);
      expect((await backend.readConsoleDetail({ organizationId: "org_other", jobId: job.id }) as Record<string, any>).jobs).toEqual([]);
    } finally { client.release(); }
  });

  it("backfills an existing retained window on migration and prunes expired raw history", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN"); await setTenantScope(client);
      await client.query("INSERT INTO faultline_desired_states VALUES ('org_detail','cfg_history','{}'::jsonb,now())");
      await client.query("DROP TABLE faultline_run_activity");
      await client.query("DELETE FROM faultline_schema_migrations WHERE version=24");
      await client.query("COMMIT");
      await backend.initialize({ schemaVersion: 23 });
      const input = { organizationId: "org_detail", jobId: "job_detail" };
      const page = (await backend.listRunActivity(input))!;
      expect(page.items).toHaveLength(100);
      expect(page.nextCursor).toBeUndefined();
      await client.query("BEGIN"); await setTenantScope(client, input.organizationId);
      await client.query("UPDATE faultline_run_activity SET occurred_at = '2000-01-01' WHERE organization_id=$1 AND job_id=$2", [input.organizationId, input.jobId]);
      await client.query("COMMIT");
      expect((await backend.listRunActivity(input))!.items).toEqual([]);
      expect(await backend.pruneRunActivity(input.organizationId, "2001-01-01T00:00:00Z")).toBe(100);
    } finally { client.release(); }
  });
});
