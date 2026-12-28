import { randomUUID } from "node:crypto";
import {
  CONTRACT_VERSION,
  CommandEnvelopeSchema,
  type InvestigationJob,
} from "@faultline/contracts";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import { appendCommandRecords } from "./store-control.js";
import { appendAudit, isTerminalJob, type BrokerData } from "./store-data.js";
import type { TenantResourceLimits } from "./tenant-limits.js";

export function queueWorkspaceCleanup(
  data: BrokerData,
  job: InvestigationJob,
  actor: string,
  limits: TenantResourceLimits,
  approvalId?: string,
): void {
  if (!isTerminalJob(job.state)) {
    throw new Error("The engine workspace can only be removed after the run finishes.");
  }
  if (job.pendingEngineFollowUp || job.pendingVerificationResume || job.pendingOperatorSubmission) {
    throw new Error("The engine workspace cannot be removed while a follow-up, verification, or submission is queued.");
  }
  if (job.engineWorkspace?.status !== "retained") {
    throw new Error("This run has no retained engine workspace.");
  }
  const stationId = job.engineWorkspace.stationId;
  if (!data.agents.some((agent) => agent.id === stationId
    && agent.organizationId === job.organizationId
    && agent.type === "developer" && agent.status !== "revoked")) {
    throw new Error("The station that owns this engine workspace is no longer available.");
  }
  const now = new Date().toISOString();
  appendCommandRecords(data, [CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId: job.organizationId,
    target: { kind: "agent", agentId: stationId },
    type: "developer.investigation.workspace.cleanup",
    payload: { type: "developer.investigation.workspace.cleanup", data: { runId: job.id } },
    requestedBy: actor,
    requestedAt: now,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    idempotencyKey: `workspace-cleanup-${job.id}-${approvalId ?? randomUUID()}`,
    correlationId: `job_${job.id}`,
    traceId: `trace_${randomUUID()}`,
    approvalIds: [],
  })], limits);
  job.engineWorkspace = { ...job.engineWorkspace, status: "cleanup-pending", detail: undefined };
  job.updatedAt = now;
  invalidateJobApprovals(data, job.organizationId, job.id, actor, now,
    "The retained workspace is being removed; its approvals no longer cover recoverable work.", "all");
  appendAudit(data, {
    organizationId: job.organizationId,
    actor,
    action: "investigation.workspace.cleanup.request",
    targetType: "job",
    targetId: job.id,
    outcome: "succeeded",
  });
}

export function queueApprovedWorkspaceCleanup(
  data: BrokerData,
  job: InvestigationJob,
  limits: TenantResourceLimits,
): void {
  if (job.state !== "complete" || job.engineWorkspace?.status !== "retained"
    || job.pendingEngineFollowUp || job.pendingVerificationResume || job.pendingOperatorSubmission
    || !job.publicationCommit || !job.verification?.passed
    || !job.providerAudits?.length || job.providerAudits.some((audit) => !audit.passed)
    || !job.providerReferences.some((reference) => reference.kind === "pull-request" || reference.kind === "merge-request")) return;
  const approval = data.approvals
    .filter((candidate) => candidate.organizationId === job.organizationId && candidate.jobId === job.id
      && candidate.type === "change-request-publication")
    .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt))[0];
  if (approval?.status !== "consumed" || approval.deleteWorkspaceAfterPublication !== true
    || !approval.decidedBy
    || approval.subject?.type !== "change-request-publication"
    || !approval.subject.providerOperationKey
    || approval.subject.providerOperationKey !== job.providerOperationKey
    || approval.subject.providerRequestDigest !== job.providerRequestDigest
    || approval.subject.patchDigest !== job.patchDigest) return;
  try {
    queueWorkspaceCleanup(data, job, approval.decidedBy, limits, approval.id);
  } catch (error) {
    job.engineWorkspace.detail = error instanceof Error ? error.message : "Workspace cleanup could not be queued.";
    appendAudit(data, {
      organizationId: job.organizationId,
      actor: approval.decidedBy,
      action: "investigation.workspace.cleanup.request",
      targetType: "job",
      targetId: job.id,
      outcome: "failed",
      reason: job.engineWorkspace.detail,
    });
  }
}
