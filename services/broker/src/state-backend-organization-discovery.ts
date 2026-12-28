import type { Pool } from "pg";
import { JEV_OPEN_ASSESSMENT_PREDICATE } from "./state-backend-indexes.js";
import { TENANT_TABLES } from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function listPostgresOrganizationIds(
  pool: Pool,
): Promise<string[]> {
  const unions = [...new Set(TENANT_TABLES)].map((table) =>
    `SELECT organization_id FROM ${table}`).join(" UNION ");
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ organization_id: string }>(
      `SELECT organization_id FROM (${unions}) organizations
       ORDER BY organization_id`,
    );
    await client.query("COMMIT");
    return result.rows.map((row) => row.organization_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Exported so the hot-path test can prove PostgreSQL plans it on the partial index.
export const DUE_JEV_ASSESSMENT_SQL = `
      SELECT incident.organization_id,
             incident.id AS incident_id,
             assessment.value->>'id' AS assessment_id
      FROM faultline_incidents AS incident
      CROSS JOIN LATERAL jsonb_array_elements(
        COALESCE(incident.document->'jevAssessments', '[]'::jsonb)
      ) AS assessment(value)
      WHERE incident.${JEV_OPEN_ASSESSMENT_PREDICATE} AND ((
        assessment.value->>'status' = 'pending'
        AND COALESCE(assessment.value->>'retryAt', $1) <= $1
        AND (assessment.value->>'attempts')::int < 3
      ) OR (
        assessment.value->>'status' = 'running'
        AND assessment.value->>'updatedAt' < $2
      ))
      ORDER BY incident.updated_at, incident.id
      LIMIT 1
`;

export async function nextPostgresDueJevAssessmentRef(
  pool: Pool,
  now: string,
  staleBefore: string,
): Promise<{ organizationId: string; incidentId: string; assessmentId: string } | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{
      organization_id: string;
      incident_id: string;
      assessment_id: string;
    }>(DUE_JEV_ASSESSMENT_SQL, [now, staleBefore]);
    await client.query("COMMIT");
    const row = result.rows[0];
    return row ? {
      organizationId: row.organization_id,
      incidentId: row.incident_id,
      assessmentId: row.assessment_id,
    } : undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listPostgresRecentMergedJevCandidates(
  pool: Pool,
  limit: number,
): Promise<Array<{ organizationId: string; incidentId: string; job: Record<string, unknown> }>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{
      organization_id: string;
      incident_id: string;
      job: Record<string, unknown>;
    }>(`
      SELECT organization_id, incident_id, job FROM (
        SELECT incident.organization_id,
               incident.id AS incident_id,
               job.document AS job,
               incident.document#>>'{closure,closedAt}' AS closed_at,
               row_number() OVER (
                 PARTITION BY incident.organization_id, incident.id
                 ORDER BY job.updated_at DESC, job.id DESC
               ) AS job_rank
        FROM faultline_incidents incident
        JOIN faultline_jobs job ON job.organization_id = incident.organization_id
          AND job.document->>'incidentId' = incident.id
        WHERE incident.document#>>'{closure,closedBy}' = 'system:pr-merge'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(
              COALESCE(job.document->'providerReferences', '[]'::jsonb)
            ) AS reference(value)
            WHERE reference.value->>'kind' IN ('pull-request', 'merge-request')
              AND upper(reference.value->>'status') = 'MERGED'
          )
      ) merged
      WHERE job_rank = 1
      ORDER BY closed_at DESC, incident_id DESC
      LIMIT $1
    `, [limit]);
    await client.query("COMMIT");
    return result.rows.map((row) => ({
      organizationId: row.organization_id,
      incidentId: row.incident_id,
      job: row.job,
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listPostgresArtifactDeletionOrganizationIds(
  pool: Pool,
  now: string,
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client);
    const result = await client.query<{ organization_id: string }>(
      `SELECT DISTINCT organization_id
       FROM faultline_artifact_deletion_jobs
       WHERE document ? 'objectKey'
         AND (
           document->>'state' = 'queued'
           OR (
             document->>'state' = 'retry_wait'
             AND COALESCE(document->>'nextAttemptAt', $1) <= $1
           )
           OR (
             document->>'state' = 'leased'
             AND COALESCE(document->>'leaseExpiresAt', $1) <= $1
           )
         )
       ORDER BY organization_id`,
      [now],
    );
    await client.query("COMMIT");
    return result.rows.map((row) => row.organization_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
