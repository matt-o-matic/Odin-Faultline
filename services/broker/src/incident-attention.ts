import type { Incident, IncidentAttention, InvestigationJob } from "@faultline/contracts";
import { isAuthoritativeInvestigation } from "./store-work-helpers.js";

export function attentionInvestigation(jobs: InvestigationJob[]): InvestigationJob | undefined {
  const ordered = [...jobs].sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
  return ordered.find(isAuthoritativeInvestigation) ?? ordered[0];
}

export function incidentAttention(incident: Incident, job?: InvestigationJob): IncidentAttention[] {
  if (incident.state === "closed" || incident.duplicateOfIncidentId) return [];
  const reasons: IncidentAttention[] = [];
  const add = (reason: IncidentAttention["reason"], label: string, priority: number, actor?: string) => {
    reasons.push({ reason, label, priority, ...(job ? { runId: job.id } : {}), ...(actor ? { actor } : {}) });
  };
  if (incident.duplicateSuggestion && !incident.duplicateSuggestion.dismissedAt) {
    add("duplicate-suggestion", "Duplicate suggestion", 4);
  }
  if (!job) return reasons;
  const unmergedChanges = job.providerReferences?.filter((reference) =>
    ["pull-request", "merge-request"].includes(reference.kind) && reference.status.toUpperCase() !== "MERGED") ?? [];
  if (job.state === "complete" && unmergedChanges.length) {
    add("pull-request", unmergedChanges.some((reference) => reference.status.toUpperCase() === "CLOSED")
      ? "PR closed without merge. Follow-up required" : "PR awaiting merge", 2);
  }
  if (!["complete", "duplicate", "cancelled"].includes(job.state)
    && (job.state === "awaiting-operator-submission" || job.control === "operator" || ["pause-after-turn", "paused"].includes(job.t3Automation?.mode ?? ""))) {
    // requestedBy is recorded by the authenticated control route, not a viewer lease.
    const actor = ["operator", "stop-now"].includes(job.t3Automation?.reason ?? "") ? job.t3Automation?.requestedBy : undefined;
    add("operator-hold", actor ? `Operator hold by ${actor}` : "Operator hold", 1, actor);
  }
  if (["awaiting-issue-approval", "awaiting-publication-approval"].includes(job.state)) add("approval", "Approval required", 2);
  if (job.state === "awaiting-recurrence-decision") add("recurrence", "Recurrence decision", 3);
  if (job.state === "possible-duplicate") add("duplicate-review", "Duplicate review", 4);
  if (job.state === "checkout-required") add("checkout-required", "Checkout required", 5);
  if (job.state === "blocked") add("blocked", "Investigation blocked", 6);
  if (job.state === "failed" && job.failureCheckpoint?.stage === "verification") add("verification-failed", "Verification failed", 7);
  else if (job.state === "failed") add("failed", "Investigation failed", 8);
  return reasons.sort((left, right) => left.priority - right.priority || left.reason.localeCompare(right.reason));
}

// The paginated PostgreSQL path uses the same authoritative-run selection and
// priority as the document projection, before applying LIMIT or OFFSET.
export const attentionJobJoin = `LEFT JOIN LATERAL (
  SELECT candidate.document FROM faultline_jobs candidate
  WHERE candidate.organization_id = incident.organization_id
    AND candidate.document->>'incidentId' = incident.id
  ORDER BY CASE WHEN candidate.document->>'state' IN ('blocked','cancelled','duplicate','failed','complete') THEN 1 ELSE 0 END,
    candidate.document->>'createdAt' DESC, candidate.id DESC
  LIMIT 1
) attention_job ON true`;

export const operatorHoldSql = `(attention_job.document->>'state' NOT IN ('complete','duplicate','cancelled')
  AND (attention_job.document->>'state' = 'awaiting-operator-submission' OR attention_job.document->>'control' = 'operator'
    OR attention_job.document#>>'{t3Automation,mode}' IN ('pause-after-turn','paused')))`;

export const unmergedPullRequestSql = `(attention_job.document->>'state' = 'complete' AND EXISTS (
  SELECT 1 FROM jsonb_array_elements(COALESCE(attention_job.document->'providerReferences', '[]'::jsonb)) reference
  WHERE reference->>'kind' IN ('pull-request','merge-request') AND upper(reference->>'status') <> 'MERGED'))`;

export const attentionPrioritySql = `(CASE
  WHEN incident.document->>'state' = 'closed' OR incident.document->>'duplicateOfIncidentId' IS NOT NULL THEN 99
  WHEN ${operatorHoldSql} THEN 1
  WHEN attention_job.document->>'state' IN ('awaiting-issue-approval','awaiting-publication-approval') THEN 2
  WHEN ${unmergedPullRequestSql} THEN 2
  WHEN attention_job.document->>'state' = 'awaiting-recurrence-decision' THEN 3
  WHEN attention_job.document->>'state' = 'possible-duplicate' OR (incident.document ? 'duplicateSuggestion' AND incident.document#>>'{duplicateSuggestion,dismissedAt}' IS NULL) THEN 4
  WHEN attention_job.document->>'state' = 'checkout-required' THEN 5
  WHEN attention_job.document->>'state' = 'blocked' THEN 6
  WHEN attention_job.document->>'state' = 'failed' AND attention_job.document#>>'{failureCheckpoint,stage}' = 'verification' THEN 7
  WHEN attention_job.document->>'state' = 'failed' THEN 8
  ELSE 99 END)`;

export function attentionReasonSql(reason: IncidentAttention["reason"]): string {
  const state = "attention_job.document->>'state'";
  switch (reason) {
    case "operator-hold": return operatorHoldSql;
    case "approval": return `${state} IN ('awaiting-issue-approval','awaiting-publication-approval')`;
    case "pull-request": return unmergedPullRequestSql;
    case "recurrence": return `${state} = 'awaiting-recurrence-decision'`;
    case "duplicate-review": return `${state} = 'possible-duplicate'`;
    case "duplicate-suggestion": return "incident.document ? 'duplicateSuggestion' AND incident.document#>>'{duplicateSuggestion,dismissedAt}' IS NULL";
    case "checkout-required": return `${state} = 'checkout-required'`;
    case "blocked": return `${state} = 'blocked'`;
    case "verification-failed": return `${state} = 'failed' AND attention_job.document#>>'{failureCheckpoint,stage}' = 'verification'`;
    case "failed": return `${state} = 'failed' AND COALESCE(attention_job.document#>>'{failureCheckpoint,stage}', '') <> 'verification'`;
  }
}
