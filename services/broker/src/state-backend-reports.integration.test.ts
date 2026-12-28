import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { PostgresStateBackend } from "./state-backend.js";
import { withSearchPath } from "./state-backend-test-fixtures.js";
import { buildReports, REPORT_INCIDENT_LIMIT, REPORT_RUN_LIMIT } from "./reports.js";

const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;

it.runIf(Boolean(databaseUrl))("projects bounded Reports cohorts with tenant isolation, retained effort and global PR ownership", async () => {
  const schema = `faultline_migration_reports_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: databaseUrl! });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const backend = new PostgresStateBackend(withSearchPath(databaseUrl!, schema));
  const pool = new Pool({ connectionString: withSearchPath(databaseUrl!, schema), max: 1 });
  try {
    await backend.initialize({ schemaVersion: 13 });
    await pool.query("SELECT set_config('faultline.organization_id', '*', false)");
    const add = async (table: string, id: string, organizationId: string, document: unknown) => {
      await pool.query(`INSERT INTO ${table} (organization_id, id, document, updated_at) VALUES ($1, $2, $3::jsonb, now())`,
        [organizationId, id, JSON.stringify(document)]);
    };
    const incident = (id: string, firstSeenAt: string, extra = {}) => ({ id, title: id, firstSeenAt,
      error: { source: "email", attributes: { sourceId: "source-one" }, repository: { slug: "owner/repo" } }, ...extra });
    await add("faultline_incidents", "inc_one", "org_one", incident("inc_one", "2026-09-28T23:59:59Z"));
    await add("faultline_incidents", "inc_combined", "org_one", incident("inc_combined", "2026-09-29T01:00:00+02:00", { combinedInvestigation: { jobId: "job_one", primaryIncidentId: "inc_one" } }));
    await add("faultline_incidents", "inc_duplicate", "org_one", incident("inc_duplicate", "2026-09-28T10:00:00Z", { duplicateOfIncidentId: "inc_one" }));
    await add("faultline_incidents", "inc_old", "org_one", incident("inc_old", "2026-08-01T00:00:00Z"));
    await add("faultline_incidents", "inc_foreign", "org_other", incident("inc_foreign", "2026-09-28T12:00:00Z"));
    const mergedAt = "2026-09-30T12:00:00.000Z";
    const pr = { organizationId: "org_one", adapterId: "github", kind: "pull-request", externalId: "1", status: "MERGED", mergedAt,
      url: "https://github.com/owner/repo/pull/1" };
    const job = { id: "job_one", incidentId: "inc_one", combinedIncidentIds: ["inc_combined"], createdAt: "2026-09-28T12:00:00Z",
      engineWorkspace: { stationId: "agt_one", worktreePath: "/private/path" }, engineActivity: [{ detail: "must not project" }],
      manifest: { capturedAt: "2026-09-29T12:00:00Z", files: [{ path: "src/binary-parser.ts", state: "added" }], preexistingFiles: [],
        diffSummary: " src/binary-parser.ts | 5 +++++\n 1 file changed, 5 insertions(+)" },
      cost: { estimatedUsd: 2, sessions: [{ sessionId: "session_one", modelId: "model-one", estimatedUsd: 2 }] },
      followUps: { count: 4, status: "complete", observedAt: mergedAt, mergedAt, sessions: [] },
      providerReferences: [pr], t3Sessions: [],
      engineRoutes: [{ engineSessionId: "session_one", selection: { selectionId: "route_one", modelId: "model-one", reasoningEffort: "high", requirement: { secret: true } } }] };
    await add("faultline_jobs", "job_one", "org_one", job);
    await add("faultline_agents", "agt_one", "org_one", { id: "agt_one", deviceId: "dvc_one", displayName: "One" });
    await add("faultline_t3_session_records", "record_one", "org_one", { jobId: "job_one", updatedAt: mergedAt,
      session: { sessionId: "session_one", modelId: "model-one", reasoningEffort: "high", routeSelectionId: "route_one", commandLedger: [{ secret: true }] } });
    const request = { organizationId: "org_one", from: "2026-09-28T00:00:00.000Z", to: "2026-09-28T23:59:59.999Z" };
    const document = await backend.readReports(request);
    expect(document.incidents.map((entry) => entry.id).sort()).toEqual(["inc_combined", "inc_one"]);
    expect(document.jobs).toHaveLength(1);
    expect(JSON.stringify(document)).not.toMatch(/private\/path|must not project|commandLedger|secret|binary-parser/);
    expect(buildReports(document).runs[0]).toMatchObject({ incidentIds: ["inc_one", "inc_combined"],
      sessions: [{ modelId: "model-one", effort: "high" }], complexity: { score: 30, additions: 5, files: 1, addedFiles: 1 }, landscapeExclusion: null });
    // A second owner outside the selected dates must still prevent duplicate model credit.
    await add("faultline_jobs", "job_old", "org_one", { ...job, id: "job_old", incidentId: "inc_old", combinedIncidentIds: [], createdAt: "2026-08-01T00:00:00Z" });
    expect(buildReports(await backend.readReports(request)).runs[0]!.landscapeExclusion).toBe("PR shared by multiple investigations");
    const foreign = await backend.readReports({ ...request, organizationId: "org_other" });
    expect(foreign.incidents.map((entry) => entry.id)).toEqual(["inc_foreign"]);
    expect(foreign.jobs).toEqual([]);
    // Bound row counts before expensive session/manifest projections, and expose truncation.
    await pool.query(`INSERT INTO faultline_incidents (organization_id, id, document, updated_at)
      SELECT 'org_one', 'inc_limit_' || n, jsonb_build_object('id', 'inc_limit_' || n, 'title', 'Limit',
        'firstSeenAt', '2026-09-28T12:00:00Z', 'error', '{}'::jsonb), now() FROM generate_series(1, $1) n`, [REPORT_INCIDENT_LIMIT + 1]);
    const limited = await backend.readReports(request);
    expect(limited.incidents).toHaveLength(REPORT_INCIDENT_LIMIT);
    expect(limited.truncated).toBe(true);
    await pool.query(`INSERT INTO faultline_jobs (organization_id, id, document, updated_at)
      SELECT 'org_one', 'job_limit_' || n, jsonb_build_object('id', 'job_limit_' || n, 'incidentId', 'inc_one',
        'createdAt', '2026-09-29T12:00:00Z', 'providerReferences', '[]'::jsonb), now() FROM generate_series(1, $1) n`, [REPORT_RUN_LIMIT + 1]);
    const runLimited = await backend.readReports(request);
    expect(runLimited.jobs).toHaveLength(REPORT_RUN_LIMIT);
    expect(runLimited.truncated).toBe(true);
  } finally {
    await backend.close();
    await pool.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
