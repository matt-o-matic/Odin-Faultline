import type { Pool } from "pg";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export interface ApprovedParkedApprovalRef {
  approvalId: string;
  jobId: string;
  incidentId: string;
}

export async function findPostgresApprovalById(
  pool: Pool,
  organizationId: string,
  approvalId: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_approvals
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, approvalId],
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

export async function listPostgresApprovedParkedApprovalRefs(
  pool: Pool,
  organizationId: string,
): Promise<ApprovedParkedApprovalRef[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{
      approval_id: string;
      job_id: string;
      incident_id: string;
    }>(
      `SELECT approval.id AS approval_id,
              approval.document->>'jobId' AS job_id,
              job.document->>'incidentId' AS incident_id
       FROM faultline_approvals AS approval
       JOIN faultline_jobs AS job
         ON job.organization_id = approval.organization_id
        AND job.id = approval.document->>'jobId'
       WHERE approval.organization_id = $1
         AND approval.document->>'status' = 'approved'
         AND job.document->>'state' IN (
           'awaiting-issue-approval',
           'awaiting-publication-approval'
         )
         AND NULLIF(job.document->>'claimedBy', '') IS NULL
         AND (
           approval.document->>'type' = 'issue-publication'
           OR job.document ? 'pendingVerificationResume'
         )
       ORDER BY approval.id
       LIMIT 100`,
      [organizationId],
    );
    await client.query("COMMIT");
    return result.rows.map((row) => ({
      approvalId: row.approval_id,
      jobId: row.job_id,
      incidentId: row.incident_id,
    }));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
