import type { Pool } from "pg";
import {
  appendOutboxChanges,
  syncNormalizedTables,
} from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";
import type {
  IncidentWorksetOptions,
  StateLockCollection,
} from "./state-backend-types.js";

export async function transactionPostgresIncidentWorkset<T>(
  pool: Pool,
  instanceId: string,
  organizationId: string,
  incidentId: string,
  operation: (document: unknown) => { document: unknown; result: T },
  options?: IncidentWorksetOptions,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client, organizationId);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`faultline-row:${organizationId}:incidents:${incidentId}`],
    );
    await client.query(
      `SELECT id FROM faultline_incidents
       WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
      [organizationId, incidentId],
    );
    const combined = options?.combinedJobId
      ? await client.query<{ incident_id: string }>(
          `SELECT sibling.value AS incident_id FROM faultline_jobs job
           CROSS JOIN LATERAL jsonb_array_elements_text(
             COALESCE(job.document->'combinedIncidentIds', '[]'::jsonb)
           ) sibling(value)
           WHERE job.organization_id = $1 AND job.id = $2
             AND job.document->>'incidentId' = $3
           LIMIT 10`,
          [organizationId, options.combinedJobId, incidentId],
        )
      : { rows: [] };
    const incidents = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_incidents
       WHERE organization_id = $1
         AND (id = $2 OR ($3::boolean AND document->>'duplicateOfIncidentId' = $2)
           OR (id = ANY($4::text[]) AND document->'combinedInvestigation'->>'jobId' = $5))
       ORDER BY id FOR UPDATE`,
      [organizationId, incidentId, options?.includeLinkedDuplicates ?? false,
        combined.rows.map((row) => row.incident_id), options?.combinedJobId ?? null],
    );
    const incidentIds = incidents.rows.map((row) => String(row.document.id));
    const jobs = incidents.rowCount
      ? await client.query<{ document: Record<string, unknown> }>(
          `SELECT document FROM faultline_jobs
           WHERE organization_id = $1 AND document->>'incidentId' = ANY($2::text[])
           ORDER BY id FOR UPDATE`,
          [organizationId, incidentIds],
        )
      : { rows: [] as Array<{ document: Record<string, unknown> }> };
    const triageTasks = incidents.rowCount
      ? await client.query<{ document: Record<string, unknown> }>(
          `SELECT document FROM faultline_triage_tasks
           WHERE organization_id = $1 AND document->>'incidentId' = ANY($2::text[])
           ORDER BY id FOR UPDATE`,
          [organizationId, incidentIds],
        )
      : { rows: [] as Array<{ document: Record<string, unknown> }> };
    const jobIds = jobs.rows.map((row) => String(row.document.id));
    const approvals = jobIds.length
      ? await client.query<{ document: Record<string, unknown> }>(
          `SELECT document FROM faultline_approvals
           WHERE organization_id = $1 AND document->>'jobId' = ANY($2::text[])
           ORDER BY id FOR UPDATE`,
          [organizationId, jobIds],
        )
      : { rows: [] as Array<{ document: Record<string, unknown> }> };
    const before = {
      schemaVersion: 20,
      incidents: incidents.rows.map((row) => row.document),
      jobs: jobs.rows.map((row) => row.document),
      triageTasks: triageTasks.rows.map((row) => row.document),
      approvals: approvals.rows.map((row) => row.document),
      audits: [],
    };
    const beforeSnapshot = structuredClone(before);
    const outcome = operation(before);
    const selected = new Set<StateLockCollection>([
      "incidents",
      "jobs",
      "triageTasks",
      "approvals",
      "audits",
    ]);
    const appendOnly = new Set<StateLockCollection>(["audits"]);
    const restrictedIds = new Map<string, ReadonlySet<string>>([
      ["incidents", new Set(incidentIds)],
      ["jobs", new Set(jobIds)],
      ["triageTasks", new Set(triageTasks.rows.map((row) => String(row.document.id)))],
      ["approvals", new Set(approvals.rows.map((row) => String(row.document.id)))],
    ]);
    const primaryJobIds = new Set(jobs.rows
      .filter((row) => row.document.incidentId === incidentId)
      .map((row) => String(row.document.id)));
    const outboxRestrictedIds = options?.includeLinkedDuplicates
      ? new Map<string, ReadonlySet<string>>([
          ["incidents", new Set([incidentId])],
          ["jobs", primaryJobIds],
          ["triageTasks", new Set(triageTasks.rows
            .filter((row) => row.document.incidentId === incidentId)
            .map((row) => String(row.document.id)))],
          ["approvals", new Set(approvals.rows
            .filter((row) => primaryJobIds.has(String(row.document.jobId)))
            .map((row) => String(row.document.id)))],
        ])
      : restrictedIds;
    await syncNormalizedTables(
      client,
      outcome.document,
      organizationId,
      beforeSnapshot,
      selected,
      appendOnly,
      restrictedIds,
    );
    await appendOutboxChanges(
      client,
      beforeSnapshot,
      outcome.document,
      instanceId,
      selected,
      outboxRestrictedIds,
    );
    await client.query("COMMIT");
    return outcome.result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
