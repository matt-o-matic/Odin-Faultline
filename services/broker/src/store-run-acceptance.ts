import { randomUUID } from "node:crypto";
import type { InvestigationJob } from "@faultline/contracts";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import { humanizeJobState, stateForJob, statusForJob } from "./job-state.js";
import { reconcilePublicationOutcome } from "./publication-outcome.js";
import { syncCombinedIncidents } from "./store-combined-incidents.js";
import { appendAudit, isTerminalJob, type BrokerData } from "./store-data.js";

/**
 * Why the operator cannot accept this run's work right now, or undefined
 * when they can. Shared by the store method and the run projection so
 * the console never offers what the broker refuses.
 */
export function acceptWorkBlockReason(job: InvestigationJob): string | undefined {
  if (job.archivedAt) return "Restore this investigation before accepting its work.";
  const hasChangeRequest = job.providerReferences?.some((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  if (!hasChangeRequest) {
    return "Accepting work requires a recorded pull request; publish the change first.";
  }
  if (job.state === "complete") return "This run is already complete.";
  const executing = Boolean(job.claimedBy)
    && !isTerminalJob(job.state)
    && job.state !== "queued"
    && job.state !== "awaiting-operator-submission"
    && job.state !== "awaiting-recurrence-decision"
    && Boolean(job.leaseExpiresAt && job.leaseExpiresAt > new Date().toISOString());
  if (executing) return "Stop the running turn before accepting its work.";
  return undefined;
}

/**
 * The operator's "accept what is there": the run is done as far as
 * Faultline is concerned and only waits for its review request to
 * merge. Works from any state that is not actively executing on a
 * station; a running turn must be stopped first.
 */
export function acceptRunWorkInData(
  data: BrokerData,
  organizationId: string,
  jobId: string,
  actor: string,
): InvestigationJob | undefined {
  const job = data.jobs.find((candidate) =>
    candidate.id === jobId
    && candidate.organizationId === organizationId);
  if (!job) return undefined;
  if (job.prBabysitting) Object.assign(job.prBabysitting, { enabled: false, phase: "off", message: "The operator accepted the current work.", lease: undefined });
  if (job.state === "complete") return job;
  const blocked = acceptWorkBlockReason(job);
  if (blocked) throw new Error(blocked);
  const now = new Date().toISOString();
  const previousState = job.state;
  job.state = "complete";
  job.control = "operator";
  job.message = `Accepted by ${actor}; waiting for the pull request to merge.`;
  job.updatedAt = now;
  job.claimedBy ??= job.engineWorkspace?.stationId;
  job.leasedAt = undefined;
  job.leaseExpiresAt = undefined;
  job.executionAccountingAt = undefined;
  job.pendingEngineFollowUp = undefined;
  job.pendingVerificationResume = undefined;
  job.pendingOperatorSubmission = undefined;
  job.failureCheckpoint = undefined;
  job.cancellationRequestedAt = undefined;
  job.cancellationAcceptedAt = undefined;
  job.cancellationCompletedAt = undefined;
  if (!job.verification?.passed) {
    job.verification = {
      tier: "operator-override",
      commands: [],
      commandResults: [],
      startedAt: now,
      completedAt: now,
      passed: true,
      summary: `Accepted by ${actor} without station verification.`,
};
  }
  if (job.engineId === "t3" && job.t3Automation) {
    job.t3Automation = {
      ...job.t3Automation,
      mode: "paused",
      requestedBy: actor,
      requestedAt: now,
      reason: "accepted",
};
  }
  invalidateJobApprovals(
    data,
    organizationId,
    jobId,
    actor,
    now,
    "The operator accepted the current work.",
    "all",
  );
  const incident = data.incidents.find((candidate) =>
    candidate.id === job.incidentId
    && candidate.organizationId === organizationId);
  if (incident && incident.state !== "closed") {
    incident.state = stateForJob(job.state);
    incident.status = statusForJob(job.state, incident.status);
    incident.timeline.unshift({
      id: randomUUID(),
      at: now,
      kind: "status",
      label: humanizeJobState(job.state),
      detail: job.message,
    });
    incident.timeline = incident.timeline.slice(0, 60);
    reconcilePublicationOutcome(incident, job, now);
  }
  syncCombinedIncidents(data, job, now, {
    label: humanizeJobState(job.state),
    detail: job.message,
  });
  appendAudit(data, {
    organizationId,
    actor,
    action: "investigation.accept",
    targetType: "job",
    targetId: jobId,
    reason: `${previousState}; accepted with the recorded review request`,
    outcome: "succeeded",
  });
  return job;
}
