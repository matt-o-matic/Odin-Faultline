import type { Pool } from "pg";
import { retryPostgresTransaction } from "./postgres-transaction-retry.js";
import { appendOutboxChanges, syncNormalizedTables } from "./state-backend-sync.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function transactionPostgresArtifactCreation<T>(
  pool: Pool,
  instanceId: string,
  input: { organizationId: string; operationKey?: string; jobId?: string; incidentId?: string },
  operation: (document: unknown, artifactCount: number) => { document: unknown; result: T },
): Promise<T> {
  return retryPostgresTransaction(async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await setTenantScope(client, input.organizationId);
      // Serialize quota checks with other artifact writers without locking
      // every artifact, investigation, and retention job in the tenant.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `faultline-collection:${input.organizationId}:artifacts`,
      ]);
      const artifacts = input.operationKey
        ? await client.query<{ document: Record<string, unknown> }>(
            `SELECT document FROM faultline_artifacts
             WHERE organization_id = $1 AND document->>'operationKey' = $2
             ORDER BY id FOR UPDATE`, [input.organizationId, input.operationKey])
        : { rows: [] };
      const deletionJobs = artifacts.rows.length
        ? await client.query<{ document: Record<string, unknown> }>(
            `SELECT document FROM faultline_artifact_deletion_jobs
             WHERE organization_id = $1 AND document->>'artifactId' = ANY($2::text[])
               AND document->>'state' <> 'completed'`,
            [input.organizationId, artifacts.rows.map((row) => row.document.id)])
        : { rows: [] };
      const jobs = input.jobId
        ? await client.query<{ document: unknown }>(
            "SELECT document FROM faultline_jobs WHERE organization_id = $1 AND id = $2",
            [input.organizationId, input.jobId])
        : { rows: [] };
      const incidents = input.incidentId
        ? await client.query<{ document: unknown }>(
            "SELECT document FROM faultline_incidents WHERE organization_id = $1 AND id = $2",
            [input.organizationId, input.incidentId])
        : { rows: [] };
      const count = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM faultline_artifacts WHERE organization_id = $1",
        [input.organizationId]);
      const before = {
        artifacts: artifacts.rows.map((row) => row.document),
        artifactDeletionJobs: deletionJobs.rows.map((row) => row.document),
        jobs: jobs.rows.map((row) => row.document),
        incidents: incidents.rows.map((row) => row.document),
        audits: [],
      };
      const snapshot = structuredClone(before);
      const outcome = operation(before, Number(count.rows[0]!.count));
      const selected = new Set(["artifacts", "audits"]);
      await syncNormalizedTables(client, outcome.document, input.organizationId,
        snapshot, selected, new Set(["audits"]));
      await appendOutboxChanges(client, snapshot, outcome.document, instanceId, selected);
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
