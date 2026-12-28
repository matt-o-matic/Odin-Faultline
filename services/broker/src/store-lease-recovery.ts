import { randomUUID } from "node:crypto";
import type { InvestigationJob } from "@faultline/contracts";
import { invalidateJobApprovals, isAwaitingApprovalState } from "./approval-lifecycle.js";
import { JOB_LEASE_MILLISECONDS } from "./job-state.js";
import { appendAudit, isTerminalJob, type BrokerData } from "./store-data.js";

/**
 * Lease expiry means the station stopped reporting. Recovery never
 * restarts an engine on its own: a run that reached an engine parks for
 * the operator with its session retained, and only a run that never
 * reached one is requeued.
 */
export function recoverExpiredJobLeasesInData(
  data: BrokerData,
  organizationId: string | undefined,
  now: string,
): InvestigationJob[] {
  const recovered: InvestigationJob[] = [];
  for (const job of data.jobs) {
    if (!hasExpiredJobLease(job, organizationId, now)) continue;
    const previousState = job.state;
    const incident = data.incidents.find((candidate) =>
      candidate.id === job.incidentId
      && candidate.organizationId === job.organizationId);
    // A cancellation that was requested or accepted before the station
    // died must finalize, not requeue: the run cannot legally advance to
    // any state but cancelled, so recovery completes it here.
    if (job.cancellationRequestedAt) {
      const cancellationAgeMs = Date.parse(now) - Date.parse(job.cancellationRequestedAt);
      if (Number.isFinite(cancellationAgeMs) && cancellationAgeMs < 60 * 60_000) {
        job.leaseExpiresAt = new Date(Date.parse(now) + JOB_LEASE_MILLISECONDS).toISOString();
        job.updatedAt = now;
        continue;
      }
      job.state = "cancelled";
      job.cancellationAcceptedAt ??= now;
      job.cancellationCompletedAt = now;
      job.pendingEngineFollowUp = undefined;
      job.pendingVerificationResume = undefined;
      job.pendingOperatorSubmission = undefined;
      job.claimedBy = undefined;
      job.leasedAt = undefined;
      job.leaseExpiresAt = undefined;
      job.message =
        "The station lease expired during cancellation; the run is cancelled.";
      job.updatedAt = now;
      if (incident) incident.state = "blocked";
      invalidateJobApprovals(
        data, job.organizationId, job.id,
        "system:lease-recovery", now,
        "The investigation was cancelled while its station lease expired.",
        "all",
      );
      appendAudit(data, {
        organizationId: job.organizationId,
        actor: "system:lease-recovery",
        action: "investigation.lease.recover",
        targetType: "job",
        targetId: job.id,
        reason: `${previousState}; cancellation finalized after lease expiry`,
        outcome: "succeeded",
      });
      recovered.push(job);
      continue;
    }
    if (isAwaitingApprovalState(previousState)) {
      invalidateJobApprovals(
        data, job.organizationId, job.id,
        "system:lease-recovery", now,
        "The station lease expired while awaiting approval; the approval no longer matches a live request.",
        "stale",
      );
    }
    // Once an engine has touched the run, nothing restarts on its own.
    // The run parks under operator control with its session and
    // workspace retained; the operator resumes, verifies, or accepts it.
    // Only a run that never reached an engine is requeued from scratch.
    const engineStarted = Boolean(job.engineSessionId)
      || job.engineWorkspace?.status === "retained";
    job.claimedBy = undefined;
    job.leasedAt = undefined;
    job.leaseExpiresAt = undefined;
    job.executionAccountingAt = undefined;
    job.pendingEngineFollowUp = undefined;
    job.pendingVerificationResume = undefined;
    job.pendingOperatorSubmission = undefined;
    job.updatedAt = now;
    if (engineStarted) {
      job.state = "blocked";
      job.control = "operator";
      if (job.engineId === "t3" && job.t3Automation) {
        job.t3Automation = {
          ...job.t3Automation,
          mode: "paused",
          requestedBy: "system:lease-recovery",
          requestedAt: now,
          reason: "lease-expired",
        };
      }
      job.message = [
        `The station stopped reporting while the run was ${previousState}.`,
        "Nothing was resumed automatically. Resume the retained session,",
        "run verification, or accept the current work.",
      ].join(" ");
      if (incident) {
        incident.state = "blocked";
        incident.status = "failed";
      }
    } else {
      job.state = "queued";
      job.message = "The prior station lease expired; work returned to the eligible tenant queue.";
      if (incident) {
        incident.state = "open";
        incident.status = "queued";
      }
    }
    if (incident) {
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: engineStarted ? "Station lost" : "Queued",
        detail: job.message,
      });
      incident.timeline = incident.timeline.slice(0, 60);
    }
    appendAudit(data, {
      organizationId: job.organizationId,
      actor: "system:lease-recovery",
      action: "investigation.lease.recover",
      targetType: "job",
      targetId: job.id,
      reason: engineStarted
        ? `${previousState}; parked for the operator with the retained engine task`
        : `${previousState}; restarted from the durable job record`,
      outcome: "succeeded",
    });
    recovered.push(job);
  }
  return recovered;
}

function hasExpiredJobLease(
  job: InvestigationJob,
  organizationId: string | undefined,
  now: string,
): boolean {
  return (!organizationId || job.organizationId === organizationId)
    && job.state !== "queued"
    && !isTerminalJob(job.state)
    && Boolean(job.leaseExpiresAt && job.leaseExpiresAt <= now);
}
