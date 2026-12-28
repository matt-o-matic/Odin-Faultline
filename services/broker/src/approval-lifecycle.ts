import { createHash } from "node:crypto";
import {
  canonicalJson,
  type ApprovalRecord,
  type ApprovalSubject,
  type ApprovalType,
  type InvestigationJob,
  type VerificationResult,
} from "@faultline/contracts";
import {
  appendAudit,
  type BrokerData,
} from "./store-data.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function verificationEvidenceDigest(
  verification: VerificationResult,
): string {
  return sha256(canonicalJson({
    tier: verification.tier,
    commands: verification.commands,
    commandResults: verification.commandResults.map((result) => ({
      command: result.command,
      passed: result.passed,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.failure ? { failure: result.failure } : {}),
    })),
    passed: verification.passed,
    summary: verification.summary,
  }));
}

/**
 * The current approval subject derivable from the job's own evidence.
 * Issue approvals additionally bind the requested summary, which is not
 * re-derivable from the job — callers pass it at request time and later
 * comparisons use the recorded subject's digest.
 */
export function approvalSubjectFor(
  job: InvestigationJob,
  type: ApprovalType,
  summary?: string,
): ApprovalSubject | undefined {
  const shared = {
    ...(job.engineWorkspace?.baselineRevision
      ? { baselineRevision: job.engineWorkspace.baselineRevision }
      : {}),
    ...(job.publicationPolicyHash
      ? { policyHash: job.publicationPolicyHash }
      : {}),
  };
  if (type === "issue-publication") {
    const summaryDigest = summary !== undefined
      ? sha256(summary)
      : job.approvalSubject?.type === "issue-publication"
        ? job.approvalSubject.summaryDigest
        : undefined;
    if (!summaryDigest) return undefined;
    return {
      type: "issue-publication",
      boundState: "awaiting-issue-approval",
      summaryDigest,
      ...shared,
    };
  }
  if (!job.manifest || !job.verification) return undefined;
  return {
    type: "change-request-publication",
    boundState: "awaiting-publication-approval",
    // Prefer the exact patch-byte digest the station reported; the
    // manifest-derived digest remains only as the compatibility fallback
    // for stations that predate patch-digest reporting.
    patchDigest: job.patchDigest ?? sha256(canonicalJson({
      files: job.manifest.files,
      diffSummary: job.manifest.diffSummary,
    })),
    // A parked workspace is reverified after approval. Execution timestamps
    // necessarily change between those runs, but they do not change what was
    // verified. Bind approval to the deterministic result evidence so an
    // identical revalidation can consume the existing decision.
    verificationDigest: verificationEvidenceDigest(job.verification),
    ...(job.providerOperationKey
      ? { providerOperationKey: job.providerOperationKey }
      : {}),
    ...(job.providerRequestDigest
      ? { providerRequestDigest: job.providerRequestDigest }
      : {}),
    ...shared,
  };
}

export function approvalSubjectsMatch(
  left: ApprovalSubject | undefined,
  right: ApprovalSubject | undefined,
): boolean {
  if (!left || !right) return false;
  return canonicalJson(left) === canonicalJson(right);
}

/**
 * An approval whose subject no longer matches the job's current evidence
 * is stale. Legacy approvals without a recorded subject are never judged
 * stale here — they predate subject binding.
 */
export function approvalSubjectStale(
  approval: ApprovalRecord,
  job: InvestigationJob,
): boolean {
  const recorded = approval.subject;
  if (!recorded) return false;
  const current = approvalSubjectFor(job, approval.type);
  if (approvalSubjectsMatch(recorded, current)) return false;
  if (
    recorded.type !== "change-request-publication"
    || current?.type !== "change-request-publication"
  ) return true;

  // Releases before deterministic verification evidence included execution
  // timestamps in this digest. Recover those already-issued decisions only
  // when their exact historical result is still present and normalizes to the
  // current deterministic evidence; all other subject fields must still match.
  const legacyEvidence = [
    job.verification,
    ...(job.verificationAttempts ?? []).map((attempt) => attempt.result),
  ].find((verification) =>
    verification
    && sha256(canonicalJson(verification))
      === recorded.verificationDigest);
  if (!legacyEvidence) return true;
  return !approvalSubjectsMatch({
    ...recorded,
    verificationDigest: verificationEvidenceDigest(legacyEvidence),
  }, current);
}

/**
 * Invalidates approvals bound to the job.
 *
 * Scope "all" cancels pending and approved-but-unconsumed approvals
 * alike — used when the operator explicitly supersedes the operation
 * (cancellation, follow-up, operator submission) or when a subject is
 * known to mismatch.
 *
 * Scope "stale" cancels pending approvals always, but keeps an approved
 * approval alive when its subject still matches the job's evidence: an
 * approved publication survives a station failure and retry as long as
 * the work being published is byte-identical. Approved approvals whose
 * subject drifted are cancelled; legacy approved approvals without a
 * subject predate binding and are preserved, matching their historical
 * behavior. Consumed and rejected approvals are history and never touched.
 */
export function invalidateJobApprovals(
  data: BrokerData,
  organizationId: string,
  jobId: string,
  actor: string,
  decidedAt: string,
  reason: string,
  scope: "all" | "stale" | "drift" = "all",
): void {
  const job = data.jobs.find((candidate) =>
    candidate.id === jobId && candidate.organizationId === organizationId);
  for (const approval of data.approvals) {
    if (
      approval.organizationId !== organizationId
      || approval.jobId !== jobId
      || !["pending", "approved"].includes(approval.status)
    ) continue;
    if (
      scope === "stale"
      && approval.status === "approved"
      && (!approval.subject || !job || !approvalSubjectStale(approval, job))
    ) continue;
    // "drift" cancels exactly the approvals whose recorded subject no
    // longer matches the job's evidence, regardless of status.
    if (
      scope === "drift"
      && (!approval.subject || !job || !approvalSubjectStale(approval, job))
    ) continue;
    approval.status = "cancelled";
    approval.decidedBy = actor;
    approval.decidedAt = decidedAt;
    approval.decisionReason = reason;
    appendAudit(data, {
      organizationId,
      actor,
      action: "approval.cancelled",
      targetType: "approval",
      targetId: approval.id,
      reason,
      outcome: "succeeded",
    });
  }
}

/**
 * Back-compat name for state-churn call sites. It now runs at "stale"
 * scope: pending approvals cancel, and approved approvals survive only
 * while their subject still matches the job's evidence.
 */
export function cancelPendingJobApprovals(
  data: BrokerData,
  organizationId: string,
  jobId: string,
  actor: string,
  decidedAt: string,
  reason: string,
): void {
  invalidateJobApprovals(
    data, organizationId, jobId, actor, decidedAt, reason, "stale",
  );
}

const AWAITING_APPROVAL_STATES = new Set<InvestigationJob["state"]>([
  "awaiting-issue-approval",
  "awaiting-publication-approval",
]);

export function isAwaitingApprovalState(
  state: InvestigationJob["state"],
): boolean {
  return AWAITING_APPROVAL_STATES.has(state);
}
