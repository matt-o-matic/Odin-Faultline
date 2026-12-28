import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { brokerStore } from "./state-backend-test-fixtures.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;

it.runIf(Boolean(databaseUrl))("groups combined incident pages before filtering and pagination in PostgreSQL", async () => {
  const organizationId = `org_combined_list_${randomUUID()}`;
  const backend = new PostgresStateBackend(databaseUrl!);
  const pool = new Pool({ connectionString: databaseUrl! });
  await backend.initialize({ schemaVersion: 13 });
  const client = await pool.connect();
  await client.query("SELECT set_config('faultline.organization_id', $1, false)", [organizationId]);
  const store = brokerStore(backend);
  try {
    const incidents = [];
    for (const service of ["primary", "child-one", "child-two"]) {
      incidents.push((await store.recordError({
        organizationId, source: "flat-file", service, environment: "production", severity: "error",
        message: service === "primary" ? "Primary report" : "Follow-up evidence", occurredAt: "2026-09-25T00:00:00.000Z",
        repository: { slug: "acme/app" }, attributes: { sourceId: service },
      })).incident);
    }
    const [primary, first, second] = incidents;
    const job = await store.createJob(primary!.id, organizationId);
    await store.updateJob(job!.id, { state: "blocked" });
    for (const child of [first!, second!]) {
      await client.query(`UPDATE faultline_incidents SET document = jsonb_set(document, '{combinedInvestigation}', $3::jsonb)
        WHERE organization_id = $1 AND id = $2`, [organizationId, child.id, JSON.stringify({
        jobId: job!.id, primaryIncidentId: primary!.id, combinedBy: "operator", combinedAt: job!.createdAt,
      })]);
    }
    const options = { organizationId, page: 1, pageSize: 1, sort: "newest" as const };
    expect(await store.listIncidents(options)).toMatchObject({ total: 1, items: [{ id: primary!.id, combinedIncidentCount: 2 }] });
    expect((await store.listIncidents({ ...options, attention: true })).total).toBe(1);
    expect((await store.listIncidents({ ...options, query: "Follow-up", sourceId: "child-two" })).items.map((incident) => incident.id)).toEqual([primary!.id]);
    const children = await store.listIncidentLinkedDuplicates(organizationId, primary!.id, 2, 1, "combined");
    expect(children).toMatchObject({ total: 2, page: 2, pageSize: 1 });
    expect(children!.items).toHaveLength(1);
    expect(children!.items[0]!.combinedInvestigation?.jobId).toBe(job!.id);
    expect(await store.listIncidentLinkedDuplicates("org_foreign", primary!.id, 1, 10, "combined")).toBeUndefined();
    await client.query(`UPDATE faultline_incidents SET document = jsonb_set(document, '{state}', '"closed"')
      WHERE organization_id = $1 AND id = $2`, [organizationId, primary!.id]);
    expect((await store.listIncidents({ ...options, sourceId: "child-one", states: ["open"] })).items.map((incident) => incident.id)).toEqual([primary!.id]);
  } finally {
    await client.query("DELETE FROM faultline_incidents WHERE organization_id = $1", [organizationId]);
    await client.query("DELETE FROM faultline_jobs WHERE organization_id = $1", [organizationId]);
    client.release();
    await pool.end();
    await backend.close();
  }
});
