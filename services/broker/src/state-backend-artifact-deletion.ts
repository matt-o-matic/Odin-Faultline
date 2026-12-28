import type { Pool } from "pg";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";
import { appendOutboxChanges, syncNormalizedTables } from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";
import type { ArtifactDeletionWorkset } from "./state-backend-types.js";

export async function transactionPostgresArtifactDeletion<T>(
  pool: Pool,
  instanceId: string,
  input: ArtifactDeletionWorkset,
  operation: (document: unknown) => { document: unknown; result: T },
): Promise<T> {
  return retryPostgresTransaction(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, input.organizationId);
      const jobs = "jobId" in input
        ? await client.query<{ document: Record<string, unknown> }>(
            `SELECT document FROM faultline_artifact_deletion_jobs
             WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
            [input.organizationId, input.jobId])
        : await client.query<{ document: Record<string, unknown> }>(
            `SELECT document FROM faultline_artifact_deletion_jobs
             WHERE organization_id = $1 AND coalesce(document->>'objectKey', '') <> ''
               AND (document->>'state' = 'queued'
                 OR (document->>'state' = 'retry_wait'
                   AND (document->>'nextAttemptAt' IS NULL OR document->>'nextAttemptAt' <= $2))
                 OR (document->>'state' = 'leased' AND document->>'leaseExpiresAt' <= $2))
             ORDER BY coalesce(document->>'nextAttemptAt', document->>'createdAt'), id
             LIMIT $3 FOR UPDATE SKIP LOCKED`,
            [input.organizationId, input.now, input.limit]);
      const artifactIds = "jobId" in input && input.includeArtifact
        ? jobs.rows.map((row) => String(row.document.artifactId)) : [];
      const artifacts = artifactIds.length
        ? await client.query<{ document: Record<string, unknown> }>(
            `SELECT document FROM faultline_artifacts
             WHERE organization_id = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
            [input.organizationId, artifactIds])
        : { rows: [] };
      const before = {
        artifactDeletionJobs: jobs.rows.map((row) => row.document),
        artifacts: artifacts.rows.map((row) => row.document),
      };
      const snapshot = structuredClone(before);
      const outcome = operation(before);
      const selected = new Set(["artifactDeletionJobs", "artifacts"]);
      const restricted = new Map<string, ReadonlySet<string>>([
        ["artifactDeletionJobs", new Set(jobs.rows.map((row) => String(row.document.id)))],
        ["artifacts", new Set(artifactIds)],
      ]);
      await syncNormalizedTables(client, outcome.document, input.organizationId,
        snapshot, selected, new Set(), restricted);
      await appendOutboxChanges(client, snapshot, outcome.document, instanceId, selected, restricted);
      await client.query("COMMIT");
      return outcome.result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
}
