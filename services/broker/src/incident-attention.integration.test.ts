import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IncidentSchema, IncidentAttentionSchema, JobStateSchema, type Incident, type InvestigationJob } from "@faultline/contracts";
import { attentionInvestigation, incidentAttention } from "./incident-attention.js";
import { emptyData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";
import { WorkQueryStore } from "./store-work-query.js";
import { listPostgresAuditDocumentsPage, listPostgresIncidentDocumentPage, listPostgresJobDocumentPage } from "./state-backend-pages.js";
import { runMode } from "./store-run-projection.js";
import { backfillPublicationOutcomes } from "./state-backend-publication-outcome.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const schema = `attention_test_${randomUUID().replaceAll("-", "")}`;
let admin: Pool;
let pool: Pool;
const org = "org_attention";
const at = "2026-09-09T12:00:00.000Z";
const data = emptyData();
const memory = new WorkQueryStore({ backend: {}, read: async () => data } as unknown as StoreContext);

describe.runIf(Boolean(databaseUrl))("PostgreSQL attention parity", () => {
  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    for (const table of ["faultline_incidents", "faultline_jobs", "faultline_audits", "faultline_approvals", "faultline_commands"]) {
      await pool.query(`CREATE TABLE ${table} (id text PRIMARY KEY, organization_id text NOT NULL, document jsonb NOT NULL, created_at timestamptz DEFAULT now())`);
    }
    for (const [index, state] of JobStateSchema.options.entries()) {
      const incident = IncidentSchema.parse({
        correlationId: `cor_${index}`, traceId: `trace_${index}`, severity: "error", timeline: [],
        id: `inc_${index}`, organizationId: org, title: `Incident ${index}`, state: "active", status: "investigating", occurrences: 1,
        fingerprint: `fingerprint_${index}`, lastSeenAt: at, firstSeenAt: at,
        error: { organizationId: org, source: "flat-file", occurredAt: at, message: "Synthetic failure", service: "payments", repository: { slug: "acme/payments" }, attributes: { sourceId: index % 2 ? "src_one" : "src_two" } },
      });
      const job = {
        id: `job_${index}`, incidentId: incident.id, organizationId: org, state, createdAt: at, updatedAt: at, engineSessionId: `session_${index}`,
        control: index % 2 ? "operator" : "automatic", claimedBy: "dev_one",
        providerReferences: [] as InvestigationJob["providerReferences"],
        ...(state === "failed" ? { failureCheckpoint: { stage: "verification" } } : {}),
      } as InvestigationJob;
      data.incidents.push(incident);
      data.jobs.push(job);
    }
    const base = data.incidents[0]!;
    for (const status of ["OPEN", "CLOSED", "MERGED"]) {
      data.incidents.push({ ...base, id: `inc_pr_${status}` });
      data.jobs.push({ ...data.jobs[0]!, id: `job_pr_${status}`, incidentId: `inc_pr_${status}`, state: "complete",
        providerReferences: [{ organizationId: org, adapterId: "github", kind: "pull-request",
          externalId: status, url: `https://github.com/acme/payments/pull/${status}`, status }],
      });
    }
    data.incidents.push({ ...base, id: "inc_suggestion", duplicateSuggestion: { incidentId: base.id, rationale: "Same failure", createdAt: at } });
    data.incidents.push({ ...base, id: "inc_other", organizationId: "org_other" });
    data.jobs.push({ ...data.jobs[0]!, id: "job_other", incidentId: "inc_other", organizationId: "org_other", state: "failed" });
    data.incidents.push({ ...base, id: "inc_closed", state: "closed" });
    data.jobs.push({ ...data.jobs[0]!, id: "job_closed", incidentId: "inc_closed", state: "awaiting-publication-approval" });
    data.jobs.push({ ...data.jobs[0]!, id: "job_newer_history", state: "complete", createdAt: "2026-09-10T12:00:00.000Z" });
    for (const [index, checkpoint] of [true, false].entries()) {
      data.incidents.push({ ...base, id: `inc_cancelled_${index}` });
      data.jobs.push({ ...data.jobs[0]!, id: `job_cancelled_${index}`, incidentId: `inc_cancelled_${index}`, state: "cancelled",
        engineWorkspace: { status: "retained", stationId: "dev_two", retainedAt: at },
        ...(checkpoint ? { failureCheckpoint: { stage: "verification", recoverableFrom: "verification", failedAt: at, detail: "Failed" } } : {}),
      });
    }
    for (const incident of data.incidents) await pool.query("INSERT INTO faultline_incidents VALUES ($1,$2,$3)", [incident.id, incident.organizationId, incident]);
    for (const job of data.jobs) await pool.query("INSERT INTO faultline_jobs VALUES ($1,$2,$3)", [job.id, job.organizationId, job]);
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) { await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  });

  it("matches all attention pages, counts, reasons, source scopes and repository scopes", async () => {
    for (const extra of [{}, { sourceId: "src_one" }, { repositoryId: "acme/missing" }, { operatorHoldOnly: true }, ...IncidentAttentionSchema.shape.reason.options.map((attentionReason) => ({ attentionReason }))]) {
      const options = { organizationId: org, page: 1, pageSize: 3, sort: "attention" as const, attention: true, ...extra };
      const first = await memory.listIncidents(options);
      for (let page = 1; page <= Math.max(1, Math.ceil(first.total / 3)); page++) {
        const expected = await memory.listIncidents({ ...options, page });
        const actual = await listPostgresIncidentDocumentPage(pool, { ...options, page });
        expect(actual.total).toBe(expected.total);
        expect(actual.items.map((item) => item.id)).toEqual(expected.items.map((item) => item.id));
        for (const item of actual.items) {
          const jobs = (actual.attentionJobs ?? []) as unknown as InvestigationJob[];
          expect(incidentAttention(item as unknown as Incident, attentionInvestigation(jobs.filter((job) => job.incidentId === item.id))))
            .toEqual(expected.items.find((candidate) => candidate.id === item.id)?.attention);
        }
      }
    }
  });

  it("matches every projected mode and exact run scope before pagination", async () => {
    for (const mode of new Set(data.jobs.map(runMode))) {
      for (const extra of [{}, { developerId: "dev_two" }, { incidentId: "inc_cancelled_0" }, { repositoryId: "acme/missing" }]) {
        const options = { organizationId: org, page: 1, pageSize: 100, sort: "newest" as const, modes: [mode], ...extra };
        const expected = await memory.listJobs(options);
        const actual = await listPostgresJobDocumentPage(pool, options);
        expect(actual.total, `${mode} ${JSON.stringify(extra)}`).toBe(expected.total);
        expect(actual.items.map((item) => item.job.id)).toEqual(expected.items.map((item) => item.id));
      }
    }
  });

  it("limits incident audit history to that incident and its related jobs", async () => {
    const records = [
      { id: "aud_incident", targetType: "incident", targetId: "inc_0" },
      { id: "aud_job", targetType: "job", targetId: "job_0" },
      { id: "aud_unrelated", targetType: "incident", targetId: "inc_other" },
    ];
    for (const record of records) await pool.query("INSERT INTO faultline_audits VALUES ($1,$2,$3)", [record.id, org, { ...record, organizationId: org, at }]);
    const page = await listPostgresAuditDocumentsPage(pool, org, { page: 1, pageSize: 20, incidentId: "inc_0" });
    expect(page.items.map((item) => item.id).sort()).toEqual(["aud_incident", "aud_job"]);
  });

  it("repairs premature closures and missing links without changing operator closures", async () => {
    await pool.query("ALTER TABLE faultline_incidents ADD COLUMN updated_at timestamptz DEFAULT now()");
    await pool.query(`UPDATE faultline_incidents SET document = document || '{"state":"closed","status":"resolved"}'::jsonb
      WHERE id LIKE 'inc_pr_%'`);
    const operatorClosed = { ...data.incidents[0]!, id: "inc_operator_closed", state: "closed", status: "resolved",
      closure: { code: "already-addressed", closedAt: at, closedBy: "operator" } };
    await pool.query("INSERT INTO faultline_incidents (id,organization_id,document) VALUES ($1,$2,$3)", [operatorClosed.id, org, operatorClosed]);
    const published = data.jobs.find((job) => job.id === "job_pr_OPEN")!;
    await pool.query("INSERT INTO faultline_jobs (id,organization_id,document) VALUES ($1,$2,$3)", ["job_operator_closed", org,
      { ...published, id: "job_operator_closed", incidentId: operatorClosed.id }]);
    const client = await pool.connect();
    try { await backfillPublicationOutcomes(client); } finally { client.release(); }
    const result = await pool.query<{ document: Incident }>("SELECT document FROM faultline_incidents WHERE id LIKE 'inc_pr_%' OR id = 'inc_operator_closed'");
    const byId = new Map(result.rows.map(({ document }) => [document.id, document]));
    expect(byId.get("inc_pr_OPEN")).toMatchObject({ state: "active", pullRequestUrl: published.providerReferences[0]!.url });
    expect(byId.get("inc_pr_CLOSED")?.state).toBe("active");
    expect(byId.get("inc_pr_MERGED")).toMatchObject({ state: "closed", closure: { closedBy: "system:pr-merge" } });
    expect(byId.get(operatorClosed.id)).toEqual(operatorClosed);
  });
});
