import type { Pool } from "pg";
import { PULL_REQUEST_DISCOVERY_SCHEDULE as schedule } from "./pull-request-discovery-schedule.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function listPostgresPrBabysittingJobIds(pool: Pool, organizationId: string, agentId: string): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ id: string }>(`
      SELECT id FROM faultline_jobs
      WHERE organization_id = $1
        AND document #>> '{engineWorkspace,stationId}' = $2
        AND document #>> '{prBabysitting,enabled}' = 'true'
      ORDER BY document #>> '{prBabysitting,nextCheckAt}', id
    `, [organizationId, agentId]);
    await client.query("COMMIT");
    return result.rows.map(row => row.id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function readPostgresSessionCleanupDocument(pool: Pool, organizationId: string, agentId: string, now: string, limit: number): Promise<unknown> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ job: Record<string, unknown>; incident: Record<string, unknown> }>(`
      SELECT job.document AS job, incident.document AS incident
      FROM (
        -- Job documents are large and TOASTed. Detoast each one once here so
        -- the predicates below read this copy instead of decompressing the
        -- stored document again for every JSON operator.
        SELECT id, organization_id, document - 'engineActivity' AS document
        FROM faultline_jobs
        WHERE organization_id = $1
          AND document #>> '{engineWorkspace,stationId}' = $2
          AND document->>'archivedAt' IS NULL
          AND coalesce(document #>> '{sessionCleanup,status}', 'pending') <> 'complete'
        OFFSET 0
      ) job
      JOIN faultline_incidents incident
        ON incident.organization_id = job.organization_id
        AND incident.id = job.document->>'incidentId'
      CROSS JOIN LATERAL (
        SELECT
          count(*) FILTER (WHERE reference->>'kind' IN ('pull-request', 'merge-request')) = 0 AS none,
          coalesce(bool_or(reference->>'kind' = 'pull-request' AND coalesce(upper(reference->>'status'), '') NOT IN ('MERGED', 'CLOSED')), false) AS unmerged,
          coalesce(bool_or(reference->>'kind' = 'pull-request' AND upper(reference->>'status') = 'CLOSED'), false) AS closed
        FROM jsonb_array_elements(coalesce(job.document->'providerReferences', '[]'::jsonb)) reference
      ) changes
      CROSS JOIN LATERAL (
        SELECT job.document #>> '{engineWorkspace,status}' = 'retained'
          AND job.document->>'state' IN ('failed', 'blocked', 'cancelled', 'complete', 'awaiting-operator-submission', 'awaiting-publication-approval')
          AND job.document->>'repositorySlug' IS NOT NULL
          AND changes.none AS eligible
      ) discovery
      CROSS JOIN LATERAL (
        SELECT coalesce(job.document #>> '{sessionCleanup,status}', 'pending') AS status,
          (job.document #>> '{sessionCleanup,lastCheckedAt}')::timestamptz AS last_checked,
          coalesce((job.document #>> '{sessionCleanup,nextCheckAt}')::timestamptz, $3::timestamptz) AS next_check,
          $3::timestamptz - coalesce((job.document->>'lastActivityAt')::timestamptz,
            (job.document->>'updatedAt')::timestamptz, $3::timestamptz) AS idle
      ) cleanup
      CROSS JOIN LATERAL (
        SELECT CASE WHEN cleanup.idle >= interval '${schedule.activeWindowSeconds} seconds'
          THEN interval '${schedule.idleIntervalSeconds} seconds'
          ELSE interval '${schedule.activeIntervalSeconds} seconds' END AS discovery_interval
      ) pace
      WHERE
        -- A PR closed without merging, with none still open, ends watching for good.
        (changes.unmerged OR NOT changes.closed)
        AND ((job.document->>'state' = 'complete' AND jsonb_typeof(job.document->'sessionCleanup') = 'object') OR changes.unmerged OR discovery.eligible)
        AND CASE
          -- Without a recorded PR the station can only look for one, at the
          -- pace the run's last Hub activity allows.
          WHEN changes.none THEN cleanup.idle < interval '${schedule.stopAfterSeconds} seconds'
            AND CASE WHEN discovery.eligible AND cleanup.last_checked IS NOT NULL
              THEN cleanup.last_checked <= $3::timestamptz - pace.discovery_interval
              ELSE cleanup.status <> 'timed-out' AND cleanup.next_check <= $3::timestamptz
                AND (cleanup.last_checked IS NULL OR cleanup.last_checked <= $3::timestamptz - pace.discovery_interval)
              END
          WHEN changes.unmerged AND cleanup.last_checked IS NOT NULL
            THEN cleanup.last_checked <= $3::timestamptz - interval '300 seconds'
          ELSE cleanup.status <> 'timed-out' AND cleanup.next_check <= $3::timestamptz
          END
      ORDER BY coalesce(cleanup.last_checked, (job.document #>> '{sessionCleanup,eligibleAt}')::timestamptz, $3::timestamptz), job.id
      LIMIT $4
    `, [organizationId, agentId, now, Math.max(1, Math.min(100, limit))]);
    await client.query("COMMIT");
    return { jobs: result.rows.map(row => row.job), incidents: [...new Map(result.rows.map(row => [row.incident.id, row.incident])).values()] };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}
