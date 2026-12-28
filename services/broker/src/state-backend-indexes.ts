import type { PoolClient } from "pg";
import { OUTBOX_PENDING_INDEX_SQL } from "./state-backend-outbox.js";

// Incidents holding an assessment the Jev sweep could claim. The sweep runs
// every five seconds across every tenant; repeating this predicate in its query
// lets PostgreSQL read a partial index that is normally empty instead of
// detoasting every incident document to find nothing due.
export const JEV_OPEN_ASSESSMENT_PREDICATE =
  `document @? '$.jevAssessments[*] ? (@.status == "pending" || @.status == "running")'`;

// Developer dispatch runs a recovery and assignment pass for a tenant on agent
// activity and every minute. These predicates match its job and command
// queries, and its triage queries filter on one open state, so each pass reads
// small, normally empty partial indexes. Partial indexes, unlike expression
// index conditions, stay usable under forced row-level security, where
// non-leakproof JSON operators cannot become index conditions.
export const STRANDED_FOLLOW_UP_PREDICATE =
  "jsonb_typeof(document->'pendingEngineFollowUp') = 'object' AND document->>'state' NOT IN ('queued', 'cancelled')";
export const OPEN_COMMAND_PREDICATE =
  "document->>'state' NOT IN ('succeeded', 'failed', 'cancelled', 'rejected', 'expired', 'dead-letter')";

/** Indexes the broker ensures on every start, after schema migrations. */
export async function ensurePostgresHotPathIndexes(
  client: Pick<PoolClient, "query">,
): Promise<void> {
  await client.query(
    "CREATE INDEX IF NOT EXISTS faultline_artifacts_page_idx ON faultline_artifacts (organization_id, ((document->>'createdAt')), ((document->>'id')))"
  );
  await client.query(`
    CREATE INDEX IF NOT EXISTS faultline_jobs_babysitting_idx ON faultline_jobs (organization_id, ((document #>> '{engineWorkspace,stationId}')), ((document #>> '{prBabysitting,nextCheckAt}')), id) WHERE document #>> '{prBabysitting,enabled}' = 'true';
    CREATE INDEX IF NOT EXISTS faultline_jobs_session_cleanup_idx ON faultline_jobs (organization_id, ((document #>> '{engineWorkspace,stationId}'))) WHERE document->>'archivedAt' IS NULL AND coalesce(document #>> '{sessionCleanup,status}', 'pending') <> 'complete';
    CREATE INDEX IF NOT EXISTS faultline_artifacts_operation_key_idx
      ON faultline_artifacts (organization_id, ((document->>'operationKey')));
    CREATE INDEX IF NOT EXISTS faultline_artifact_deletion_jobs_artifact_idx
      ON faultline_artifact_deletion_jobs (organization_id, ((document->>'artifactId')));
    CREATE INDEX IF NOT EXISTS faultline_incidents_jev_open_idx
      ON faultline_incidents (updated_at, id) WHERE ${JEV_OPEN_ASSESSMENT_PREDICATE};
    CREATE INDEX IF NOT EXISTS faultline_jobs_stranded_follow_up_idx
      ON faultline_jobs (organization_id, id) WHERE ${STRANDED_FOLLOW_UP_PREDICATE};
    CREATE INDEX IF NOT EXISTS faultline_commands_open_idx
      ON faultline_commands (organization_id, id) WHERE ${OPEN_COMMAND_PREDICATE};
    CREATE INDEX IF NOT EXISTS faultline_triage_tasks_open_idx
      ON faultline_triage_tasks (organization_id, id) WHERE document->>'state' IN ('queued', 'claimed');
    ${OUTBOX_PENDING_INDEX_SQL}
  `);
}
