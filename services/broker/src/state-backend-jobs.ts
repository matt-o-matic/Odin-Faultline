import type { Pool } from "pg";
import type {
  InvestigationLeaseRenewalInput,
  InvestigationLeaseRenewalResult,
} from "./state-backend-types.js";
import { setTenantScope } from "./state-backend-transaction-scope.js";

export async function renewPostgresInvestigationLeases(
  pool: Pool,
  input: InvestigationLeaseRenewalInput,
): Promise<InvestigationLeaseRenewalResult> {
  if (input.claims.length === 0) return { renewed: [] };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await setTenantScope(client, input.organizationId);
    const result = await client.query<{ job_id: string; claim_attempt: number }>(
      `WITH claims AS (
        SELECT job_id, claim_attempt
        FROM jsonb_to_recordset($3::jsonb)
          AS claim(job_id text, claim_attempt integer)
      )
      UPDATE faultline_jobs AS job
      SET document = jsonb_set(
        jsonb_set(
          jsonb_set(
            job.document,
            '{leaseExpiresAt}',
            to_jsonb($4::text),
            true
          ),
          '{executionChargedMilliseconds}',
          to_jsonb(
            COALESCE((job.document->>'executionChargedMilliseconds')::bigint, 0)
            + CASE
                WHEN job.document ? 'executionAccountingAt'
                THEN GREATEST(0, floor(extract(epoch FROM (
                  $5::timestamptz
                  - (job.document->>'executionAccountingAt')::timestamptz
                )) * 1000))::bigint
                ELSE 0
              END
          ),
          true
        ),
        '{executionAccountingAt}',
        to_jsonb($7::text),
        true
      )
      FROM claims, faultline_incidents AS incident
      WHERE job.organization_id = $1
        AND job.id = claims.job_id
        AND incident.organization_id = job.organization_id
        AND incident.id = job.document->>'incidentId'
        AND (
          COALESCE(
            incident.document->>'state',
            CASE
              WHEN incident.document->>'status' = 'investigating' THEN 'active'
              WHEN incident.document->>'status' IN ('blocked', 'failed') THEN 'blocked'
              WHEN incident.document->>'status' IN ('closed', 'resolved') THEN 'closed'
              ELSE 'open'
            END
          ) = 'active'
          OR job.document ? 'cancellationRequestedAt'
        )
        AND job.document->>'claimedBy' = $2
        AND (job.document->>'attempts')::integer = claims.claim_attempt
        AND NOT ((job.document->>'state') = ANY($6::text[]))
        AND (job.document->>'leaseExpiresAt')::timestamptz > $5::timestamptz
      RETURNING job.id AS job_id, claims.claim_attempt`,
      [
        input.organizationId,
        input.agentId,
        JSON.stringify(input.claims.map((claim) => ({
          job_id: claim.jobId,
          claim_attempt: claim.claimAttempt,
        }))),
        input.leaseExpiresAt,
        input.observedAt,
        ["duplicate", "possible-duplicate", "blocked", "cancelled", "failed", "complete"],
        input.observedAt,
      ],
    );
    await client.query("COMMIT");
    return {
      renewed: result.rows.map((row) => ({
        jobId: row.job_id,
        claimAttempt: row.claim_attempt,
      })),
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function findPostgresJobById(
  pool: Pool,
  organizationId: string,
  jobId: string,
): Promise<Record<string, unknown> | undefined> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await setTenantScope(client, organizationId);
    const result = await client.query<{ document: Record<string, unknown> }>(
      `SELECT document FROM faultline_jobs
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, jobId],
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
