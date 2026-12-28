import type { PoolClient } from "pg";
import type { Incident, InvestigationJob } from "@faultline/contracts";
import { attentionJobJoin } from "./incident-attention.js";
import { reconcilePublicationOutcome, reconcileRecordedPublication } from "./publication-outcome.js";

export async function backfillPublicationOutcomes(client: PoolClient): Promise<void> {
  let after = "";
  const now = new Date().toISOString();
  for (;;) {
    const result = await client.query<{ id: string; incident: Incident; job: InvestigationJob }>(`
      SELECT incident.id, incident.document AS incident, attention_job.document AS job
      FROM faultline_incidents incident ${attentionJobJoin}
      WHERE incident.id > $1 AND attention_job.document->>'state' IN ('complete', 'awaiting-publication-approval')
        AND incident.document->>'duplicateOfIncidentId' IS NULL
        AND (incident.document->'closure' IS NULL OR incident.document->'closure' = 'null'::jsonb)
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(attention_job.document->'providerReferences', '[]'::jsonb)) reference
          WHERE reference->>'kind' IN ('pull-request','merge-request'))
      ORDER BY incident.id LIMIT 100
    `, [after]);
    if (!result.rows.length) return;
    for (const row of result.rows) {
      if (reconcileRecordedPublication(row.job, now)) {
        await client.query(`UPDATE faultline_jobs SET document = $1, updated_at = now()
          WHERE organization_id = $2 AND id = $3`, [row.job, row.job.organizationId, row.job.id]);
        await client.query(`UPDATE faultline_approvals SET document = document || $1::jsonb, updated_at = now()
          WHERE organization_id = $2 AND document->>'jobId' = $3
            AND document->>'type' = 'change-request-publication'
            AND document->>'status' IN ('pending', 'approved')`, [{
          status: "cancelled", decidedBy: "system:existing-review-request", decidedAt: now,
          decisionReason: row.job.message,
        }, row.job.organizationId, row.job.id]);
      }
      reconcilePublicationOutcome(row.incident, row.job, now);
      await client.query(`UPDATE faultline_incidents SET document = $1, updated_at = now()
        WHERE organization_id = $2 AND id = $3`, [row.incident, row.incident.organizationId, row.id]);
    }
    after = result.rows.at(-1)!.id;
  }
}
