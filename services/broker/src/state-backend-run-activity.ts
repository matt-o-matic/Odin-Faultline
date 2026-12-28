import type { Pool } from "pg";
import { isDeepStrictEqual } from "node:util";
import type { EngineActivityEvent } from "@faultline/contracts";
import { setTenantScope, type SqlClient } from "./state-backend-transaction-scope.js";
import { activityLimit, activityPageResult, activityPosition, activityRetentionCutoff, type RunActivityRecord, type RunActivityRequest } from "./run-activity-history.js";

export const RUN_ACTIVITY_SCHEMA_SQL = `
  CREATE SEQUENCE IF NOT EXISTS faultline_run_activity_revision;
  CREATE TABLE IF NOT EXISTS faultline_run_activity (
    organization_id text NOT NULL, job_id text NOT NULL, event_id text NOT NULL,
    thread_id text NOT NULL, position bigint NOT NULL, revision bigint NOT NULL, document jsonb NOT NULL, occurred_at timestamptz NOT NULL,
    PRIMARY KEY (organization_id, job_id, event_id),
    FOREIGN KEY (organization_id, job_id) REFERENCES faultline_jobs (organization_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS faultline_run_activity_page_idx ON faultline_run_activity (organization_id, job_id, thread_id, position DESC);
  CREATE INDEX IF NOT EXISTS faultline_run_activity_revision_idx ON faultline_run_activity (organization_id, job_id, thread_id, revision);
  CREATE INDEX IF NOT EXISTS faultline_run_activity_retention_idx ON faultline_run_activity (organization_id, occurred_at);
  INSERT INTO faultline_run_activity (organization_id, job_id, event_id, thread_id, position, revision, document, occurred_at)
  SELECT organization_id, id, event->>'id', COALESCE(event->>'threadId', document->>'t3ThreadId', document->>'engineSessionId', ''),
    nextval('faultline_run_activity_revision'), currval('faultline_run_activity_revision'),
    CASE WHEN COALESCE(event->>'threadId', document->>'t3ThreadId', document->>'engineSessionId') IS NULL THEN event
      ELSE jsonb_set(event, '{threadId}', to_jsonb(COALESCE(event->>'threadId', document->>'t3ThreadId', document->>'engineSessionId'))) END,
    (event->>'occurredAt')::timestamptz
  FROM faultline_jobs CROSS JOIN LATERAL jsonb_array_elements(COALESCE(document->'engineActivity', '[]'::jsonb)) event
  ON CONFLICT DO NOTHING;
`;

export async function retainPostgresRunActivity(client: SqlClient, job: Record<string, unknown>, previous?: Record<string, unknown>): Promise<void> {
  const prior = new Map((Array.isArray(previous?.engineActivity) ? previous.engineActivity : [])
    .map((event: EngineActivityEvent) => [event.id, event]));
  const events = (Array.isArray(job.engineActivity) ? job.engineActivity : []).filter((event: EngineActivityEvent) =>
    !isDeepStrictEqual(prior.get(event.id), event) || previous?.t3ThreadId !== job.t3ThreadId || previous?.engineSessionId !== job.engineSessionId);
  if (!events.length) return;
  await client.query(`
    INSERT INTO faultline_run_activity (organization_id, job_id, event_id, thread_id, position, revision, document, occurred_at)
    SELECT $1, $2, event->>'id', COALESCE(event->>'threadId', $4, ''),
      nextval('faultline_run_activity_revision'), currval('faultline_run_activity_revision'),
      CASE WHEN COALESCE(event->>'threadId', $4::text) IS NULL THEN event
        ELSE jsonb_set(event, '{threadId}', to_jsonb(COALESCE(event->>'threadId', $4::text))) END,
      (event->>'occurredAt')::timestamptz
    FROM jsonb_array_elements($3::jsonb) event WHERE (event->>'occurredAt')::timestamptz > $5::timestamptz
    ON CONFLICT (organization_id, job_id, event_id) DO UPDATE
      SET document = EXCLUDED.document, revision = EXCLUDED.revision, thread_id = EXCLUDED.thread_id, occurred_at = EXCLUDED.occurred_at
      WHERE faultline_run_activity.document IS DISTINCT FROM EXCLUDED.document
  `, [job.organizationId, job.id, JSON.stringify(events), job.t3ThreadId ?? job.engineSessionId ?? null, activityRetentionCutoff()]);
}

export async function listPostgresRunActivity(pool: Pool, input: RunActivityRequest) {
  const limit = activityLimit(input);
  const before = activityPosition(input, input.before);
  const after = activityPosition(input, input.after);
  const cutoff = activityRetentionCutoff();
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await setTenantScope(client, input.organizationId);
    const job = await client.query("SELECT 1 FROM faultline_jobs WHERE organization_id = $1 AND id = $2", [input.organizationId, input.jobId]);
    if (!job.rows.length) { await client.query("COMMIT"); return undefined; }
    const result = await client.query<{ position: string; revision: string; document: EngineActivityEvent }>(`
      SELECT position::text, revision::text, document FROM faultline_run_activity
      WHERE organization_id = $1 AND job_id = $2 AND ($3::text IS NULL OR thread_id = $3)
        AND ($4::bigint IS NULL OR position < $4) AND ($5::bigint IS NULL OR revision > $5)
        AND occurred_at > $7::timestamptz
      ORDER BY ${after === undefined ? "faultline_run_activity.position DESC" : "faultline_run_activity.revision ASC"} LIMIT $6
    `, [input.organizationId, input.jobId, input.threadId ?? null, before ?? null, after ?? null, limit + 1, cutoff]);
    const rows: RunActivityRecord[] = result.rows.slice(0, limit).map((row) => ({ organizationId: input.organizationId,
      jobId: input.jobId, position: Number(row.position), revision: Number(row.revision), event: row.document }));
    const latest = after === undefined ? await client.query<{ revision: string }>(`
      SELECT COALESCE(max(revision), 0)::text AS revision FROM faultline_run_activity
      WHERE organization_id = $1 AND job_id = $2 AND ($3::text IS NULL OR thread_id = $3) AND occurred_at > $4::timestamptz
    `, [input.organizationId, input.jobId, input.threadId ?? null, cutoff]) : undefined;
    await client.query("COMMIT");
    return activityPageResult(rows, input, result.rows.length > limit,
      latest ? Number(latest.rows[0]?.revision ?? 0) : rows.at(-1)?.revision ?? after ?? 0);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function prunePostgresRunActivity(pool: Pool, organizationId: string, cutoff: string): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN"); await setTenantScope(client, organizationId);
    const result = await client.query(`DELETE FROM faultline_run_activity WHERE (organization_id, job_id, event_id) IN (
      SELECT organization_id, job_id, event_id FROM faultline_run_activity
      WHERE organization_id = $1 AND occurred_at <= $2::timestamptz ORDER BY occurred_at LIMIT 1000
    )`, [organizationId, cutoff]);
    await client.query("COMMIT");
    return result.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK"); throw error;
  } finally { client.release(); }
}
