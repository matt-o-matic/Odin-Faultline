import type { Incident, InvestigationJob } from "@faultline/contracts";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import { appendAudit, isTerminalJob, type BrokerData } from "./store-data.js";

const maximumPendingMarkerRequeues = 5;

export function requeuePendingFollowUp(
  job: InvestigationJob,
  incident: Incident | undefined,
  requestedState: InvestigationJob["state"],
): boolean {
  if (
    (!job.pendingEngineFollowUp && !job.pendingOperatorSubmission)
    || !isTerminalJob(requestedState)
    // Cancellation dominates: a cancelled run is never resurrected by a
    // queued follow-up or submission.
    || requestedState === "cancelled"
  ) {
    return false;
  }
  // An operator pause or stop is final: a queued engine follow-up is
  // dropped rather than used to restart the engine behind their back.
  // An operator submission is explicit operator intent and still runs.
  if (job.t3Automation?.mode === "paused" && !job.pendingOperatorSubmission) {
    job.pendingEngineFollowUp = undefined;
    return false;
  }
  return applyPendingMarkerRequeue(job, incident);
}

/**
 * Returns a run carrying a pending conversation marker to the queue,
 * pinned to the station that still owns its retained workspace, and
 * parks it deterministically once the marker has burned its requeue
 * budget.
 */
function applyPendingMarkerRequeue(
  job: InvestigationJob,
  incident: Incident | undefined,
): boolean {
  const marker = job.pendingOperatorSubmission
    ? {
        id: `operator-submission:${job.pendingOperatorSubmission.id}`,
        label: "operator submission",
      }
    : {
        id: `engine-follow-up:${job.pendingEngineFollowUp!.id}`,
        label: "engine follow-up",
      };
  const attempts = job.pendingMarkerRequeue?.markerId === marker.id
    ? job.pendingMarkerRequeue.attempts + 1
    : 1;
  job.pendingMarkerRequeue = {
    markerId: marker.id,
    attempts,
    lastAttemptAt: new Date().toISOString(),
  };
  if (attempts > maximumPendingMarkerRequeues) {
    job.state = "blocked";
    job.claimedBy = undefined;
    job.leasedAt = undefined;
    job.leaseExpiresAt = undefined;
    job.pendingEngineFollowUp = undefined;
    job.pendingOperatorSubmission = undefined;
    job.message = `Run parked after ${maximumPendingMarkerRequeues} failed ${marker.label} requeues.`;
    if (incident) {
      incident.state = "blocked";
      incident.status = "failed";
    }
    return false;
  }
  job.state = "queued";
  job.claimedBy = undefined;
  job.leasedAt = undefined;
  job.leaseExpiresAt = undefined;
  job.message = job.pendingOperatorSubmission
    ? "Submission of the current work is ready for the owning station."
    : "Engine follow-up is ready for the owning station.";
  if (incident) {
    incident.state = "open";
    incident.status = "queued";
  }
  return true;
}

/**
 * A run left unclaimed outside the queue is unreachable: both the
 * developer dispatcher and the claim gate only consider queued work.
 * The approval park produces exactly that shape — it releases the claim
 * while the run stays in an awaiting state — so an engine follow-up
 * that raced the park would wait on a station that can never claim it.
 */
export function strandedEngineFollowUp(job: InvestigationJob): boolean {
  return Boolean(job.pendingEngineFollowUp)
    && !job.claimedBy
    && job.state !== "queued"
    // Cancellation dominates: a cancelled or cancelling run is never
    // resurrected by a queued follow-up.
    && job.state !== "cancelled"
    && !job.cancellationRequestedAt
    && !job.archivedAt;
}

/**
 * Requeues every stranded engine follow-up in the workset. This is the
 * durable backstop for the boundaries that park a run unclaimed: it
 * repairs the run whichever way it was stranded, including records that
 * were already stranded before this recovery existed.
 */
export function recoverStrandedEngineFollowUpsInData(
  data: BrokerData,
  organizationId: string | undefined,
  now: string,
): InvestigationJob[] {
  const recovered: InvestigationJob[] = [];
  for (const job of data.jobs) {
    if (organizationId && job.organizationId !== organizationId) continue;
    if (!strandedEngineFollowUp(job)) continue;
    const previousState = job.state;
    const incident = data.incidents.find((candidate) =>
      candidate.id === job.incidentId
      && candidate.organizationId === job.organizationId);
    // An approval park records a verification resume so the workspace
    // revalidates once a decision lands. The follow-up supersedes that
    // decision, and a station runs the verification-resume branch
    // before the follow-up branch whenever both markers are present —
    // which returns without ever delivering the operator's message. The
    // follow-up turn is verified again on its own boundary.
    job.pendingVerificationResume = undefined;
    const requeued = applyPendingMarkerRequeue(job, incident);
    job.updatedAt = now;
    invalidateJobApprovals(
      data,
      job.organizationId,
      job.id,
      "system:follow-up-recovery",
      now,
      "An engine follow-up superseded this pending approval.",
      "all",
    );
    appendAudit(data, {
      organizationId: job.organizationId,
      actor: "system:follow-up-recovery",
      action: "investigation.engine.follow-up.recover",
      targetType: "job",
      targetId: job.id,
      reason: requeued
        ? `${previousState}; the queued engine follow-up was unreachable while unclaimed`
        : `${previousState}; the engine follow-up exhausted its requeue budget`,
      outcome: "succeeded",
    });
    recovered.push(job);
  }
  return recovered;
}
