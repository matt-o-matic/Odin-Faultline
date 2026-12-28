import type { Pool } from "pg";
import { readNormalizedDocument } from "./state-backend-reader.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export interface ConsoleDetailRequest {
  organizationId: string;
  incidentId?: string;
  jobId?: string;
}

export async function findPostgresIncidentById(
  pool: Pool,
  organizationId: string,
  incidentId: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      "SELECT document FROM faultline_incidents WHERE organization_id = $1 AND id = $2",
      [organizationId, incidentId],
    );
    await client.query("COMMIT");
    return result.rows[0]?.document;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function readPostgresConsoleDetail(pool: Pool, input: ConsoleDetailRequest): Promise<unknown> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await setTenantScope(client, input.organizationId);
    const jobs = input.jobId ? await client.query<{ document: Record<string, unknown> }>(`
      SELECT document - 'engineActivity' AS document FROM faultline_jobs WHERE organization_id = $1 AND id = $2
    `, [input.organizationId, input.jobId]) : { rows: [] as Array<{ document: Record<string, unknown> }> };
    const selectedJob = jobs.rows[0]?.document;
    const incidentId = input.incidentId ?? selectedJob?.incidentId;
    const incidents = await client.query<{ document: Record<string, unknown> }>(`
      SELECT document FROM faultline_incidents
      WHERE organization_id = $1 AND id = $2
    `, [input.organizationId, incidentId ?? null]);
    if (input.incidentId) {
      const combined = incidents.rows[0]?.document.combinedInvestigation as { jobId?: string } | undefined;
      const incidentJobs = await client.query<{ document: Record<string, unknown> }>(`
        SELECT document - 'engineActivity' AS document FROM faultline_jobs
        WHERE organization_id = $1 AND (document->>'incidentId' = $2 OR id = $3)
      `, [input.organizationId, input.incidentId, combined?.jobId ?? null]);
      jobs.rows.push(...incidentJobs.rows);
    } else if (selectedJob?.state === "queued") {
      const queued = await client.query<{ document: Record<string, unknown> }>(`
        SELECT document - 'engineActivity' AS document FROM faultline_jobs
        WHERE organization_id = $1 AND document->>'state' = 'queued' AND id <> $2
      `, [input.organizationId, input.jobId]);
      jobs.rows.push(...queued.rows);
    }
    const linked = await client.query<{ count: string; occurrences: string; combined_count: string }>(`
      SELECT count(*) FILTER (WHERE document->>'duplicateOfIncidentId' = $2)::text AS count,
        COALESCE(sum((document->>'occurrences')::bigint) FILTER (WHERE document->>'duplicateOfIncidentId' = $2), 0)::text AS occurrences,
        count(*) FILTER (WHERE document->>'duplicateOfIncidentId' IS NULL AND document#>>'{combinedInvestigation,primaryIncidentId}' = $2)::text AS combined_count
      FROM faultline_incidents WHERE organization_id = $1 AND (document->>'duplicateOfIncidentId' = $2 OR document#>>'{combinedInvestigation,primaryIncidentId}' = $2)
    `, [input.organizationId, incidentId ?? null]);
    const data = await readNormalizedDocument(client, input.organizationId, [
      "agents", "observedStates",
    ]) as Record<string, unknown>;
    const observed = data.observedStates as Array<{ appliedRevisionId?: string }>;
    const desired = await readNormalizedDocument(client, input.organizationId, ["repositoryDesiredStates"], undefined,
      observed.flatMap((state) => state.appliedRevisionId ? [state.appliedRevisionId] : [])) as Record<string, unknown>;
    const approvals = input.jobId ? await client.query<{ document: Record<string, unknown> }>(`
      SELECT document FROM faultline_approvals WHERE organization_id = $1 AND document->>'jobId' = $2
    `, [input.organizationId, input.jobId]) : { rows: [] };
    await client.query("COMMIT");
    return { ...data, ...desired, jobs: jobs.rows.map((row) => row.document), incidents: incidents.rows.map((row) => row.document),
      approvals: approvals.rows.map((row) => row.document),
      linkedDuplicateCount: Number(linked.rows[0]?.count ?? 0),
      combinedIncidentCount: Number(linked.rows[0]?.combined_count ?? 0),
      linkedDuplicateOccurrences: Number(linked.rows[0]?.occurrences ?? 0) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
