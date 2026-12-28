import type { Pool } from "pg";
import { attentionJobJoin } from "./incident-attention.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export interface TicketClosureDocument {
  job: Record<string, unknown>;
  incident: Record<string, unknown>;
  authoritativeJobId: string | null;
  newestJobId: string | null;
  desiredState: Record<string, unknown> | undefined;
}

export async function readPostgresTicketClosureDocument(
  pool: Pool,
  organizationId: string,
  jobId: string,
): Promise<TicketClosureDocument | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await setTenantScope(client, organizationId);
    const job = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_jobs WHERE organization_id = $1 AND id = $2`,
      [organizationId, jobId],
    );
    const document = job.rows[0]?.document;
    const incident = document ? await client.query<{
      document: Record<string, unknown>;
      authoritative_job_id: string | null;
      newest_job_id: string | null;
    }>(
      `SELECT incident.document, attention_job.document->>'id' AS authoritative_job_id,
         (SELECT newest.id FROM faultline_jobs newest
          WHERE newest.organization_id = incident.organization_id AND newest.document->>'incidentId' = incident.id
          ORDER BY newest.document->>'createdAt' DESC, newest.id DESC LIMIT 1) AS newest_job_id
       FROM faultline_incidents incident ${attentionJobJoin}
       WHERE incident.organization_id = $1 AND incident.id = $2`,
      [organizationId, document.incidentId],
    ) : undefined;
    const desired = document ? await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_desired_states WHERE organization_id = $1
       ORDER BY updated_at DESC, id DESC LIMIT 1`, [organizationId],
    ) : undefined;
    await client.query("COMMIT");
    const found = incident?.rows[0];
    return document && found ? { job: document, incident: found.document,
      authoritativeJobId: found.authoritative_job_id, newestJobId: found.newest_job_id,
      desiredState: desired?.rows[0]?.document } : undefined;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
