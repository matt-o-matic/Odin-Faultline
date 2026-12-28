import { randomUUID } from "node:crypto";
import {
  incidentRepositorySlug,
  type AgentInventory,
  type DuplicateResolutionDecision,
  type InvestigationCommentPublication,
  type InvestigationJob,
  type JobQueueCleanupRequest,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { incidentForInvestigation } from "./store-work-helpers.js";
import {
  appendAudit,
  computePriority,
  isOpenInvestigationForQuota,
  isTerminalJob,
  type BrokerData,
} from "./store-data.js";
import {
  cancelPendingJobApprovals,
  invalidateJobApprovals,
} from "./approval-lifecycle.js";
import { assertTenantQuota } from "./tenant-limits.js";
import { acceptRunWorkInData } from "./store-run-acceptance.js";
import { recoverExpiredJobLeasesInData } from "./store-lease-recovery.js";
import { queuedInvestigationJob } from "./store-investigation-job.js";
import {
  syncCombinedIncidents,
  transferCombinedIncidents,
  attachCombinedIncidents,
  combiningInvestigation,
} from "./store-combined-incidents.js";
import {
  applyInvestigationLaunchSelection,
  type InvestigationLaunchSelection,
} from "./investigation-launch-options.js";

export class RunLifecycleStore {
  constructor(private readonly context: StoreContext) {}

  async setJobPriority(
    organizationId: string,
    jobId: string,
    priority: number | undefined,
    actor: string,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      const incident = job
        ? data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId)
        : undefined;
      if (!job || !incident) return undefined;
      if (job.archivedAt) {
        throw new Error(
          "Restore this investigation before changing its priority.",
        );
      }
      if (job.state !== "queued") {
        throw new Error(
          "Priority only affects investigations that are still queued.",
        );
      }
      incident.priority = {
        ...(incident.priority ?? computePriority(incident)),
        manual: priority,
      };
      job.priority = incident.priority;
      job.updatedAt = new Date().toISOString();
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.priority.set",
        targetType: "job",
        targetId: jobId,
        reason: priority ? String(priority) : "computed",
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "incidents" },
        { collection: "audits" },
      ],
    });
  }

  /**
   * The operator's "accept what is there": the run is done as far as
   * Faultline is concerned and only waits for its review request to
   * merge. See store-run-acceptance.ts.
   */
  async acceptRunWork(
    organizationId: string,
    jobId: string,
    actor: string,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate(
      (data) => acceptRunWorkInData(data, organizationId, jobId, actor),
      {
        organizationId,
        locks: [
          { collection: "jobs" },
          { collection: "incidents" },
          { collection: "approvals" },
          { collection: "audits" },
        ],
      },
    );
  }

  async cancelJob(
    organizationId: string,
    jobId: string,
    actor: string,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (job.state === "cancelled" || job.cancellationRequestedAt) return job;
      if (isTerminalJob(job.state)) return undefined;
      const now = new Date().toISOString();
      // Unclaimed runs — queued or parked at a decision boundary — have
      // no station to ask, so cancellation completes immediately and
      // clears any queued conversation work that could resurrect them.
      if (
        job.state === "queued"
        || job.state === "awaiting-operator-submission"
        || job.state === "awaiting-recurrence-decision"
      ) {
        job.state = "cancelled";
        job.cancellationAcceptedAt = now;
        job.cancellationCompletedAt = now;
        job.pendingEngineFollowUp = undefined;
        job.pendingVerificationResume = undefined;
        job.pendingOperatorSubmission = undefined;
      }
      job.cancellationRequestedAt = now;
      job.message = job.state === "cancelled"
        ? "Cancelled before assignment."
        : "Cancellation requested by tenant operator.";
      job.updatedAt = now;
      invalidateJobApprovals(
        data,
        organizationId,
        jobId,
        actor,
        now,
        "Investigation cancellation invalidated this pending approval.",
      );
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.cancel",
        targetType: "job",
        targetId: jobId,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
  }

  async retryJob(
    organizationId: string,
    jobId: string,
    actor: string,
    preSteeringInstructions?: string,
    selection?: InvestigationLaunchSelection,
  ): Promise<InvestigationJob | undefined> {
    const job = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job || !["blocked", "cancelled", "duplicate", "failed"].includes(job.state)) {
        return undefined;
      }
      const incident = data.incidents.find((candidate) =>
        candidate.id === job.incidentId
        && candidate.organizationId === organizationId);
      if (!incident) return undefined;
      const previousState = job.state;
      if (combiningInvestigation(data.jobs, incident)) {
        throw new Error("This incident is already covered by an active combined investigation.");
      }
      incident.combinedInvestigation = undefined;
      const wasClosed = incident.state === "closed";
      assertTenantQuota(
        "openInvestigations",
        data.jobs.filter((candidate) =>
          candidate.organizationId === organizationId
          && isOpenInvestigationForQuota(candidate.state)).length,
        1,
        this.context.tenantLimits.openInvestigations,
      );
      if (selection) {
        applyInvestigationLaunchSelection(
          data,
          organizationId,
          incident,
          job,
          selection,
        );
      }
      const repositorySlug = incidentRepositorySlug(incident);
      if (!repositorySlug) return undefined;
      const previousRepository = job.repositorySlug
        ?? incident.error.repository?.slug;
      const routeChanged = Boolean(
        selection?.engineRouteOverrideSpecified
        && !sameEngineRoute(
          job.engineRouteOverride,
          selection.engineRouteOverride ?? undefined,
        ),
      );
      if (previousRepository !== repositorySlug || routeChanged) {
        const now = new Date().toISOString();
        const replacement = queuedInvestigationJob(
          incident,
          job.priority ?? computePriority(incident),
          job.promotionReason ?? "manual",
          now,
        );
        replacement.preSteeringInstructions =
          preSteeringInstructions?.trim() || undefined;
        replacement.autoBabysitPr = selection?.autoBabysitPr ?? job.autoBabysitPr ?? true;
        replacement.engineRouteOverride = selection
          ?.engineRouteOverrideSpecified
          ? selection.engineRouteOverride ?? undefined
          : job.engineRouteOverride;
        if (previousState === "duplicate") {
          replacement.duplicateResolution = {
            decision: "novel",
            actor,
            decidedAt: now,
          };
        }
        replacement.message = previousRepository !== repositorySlug
          ? `Started in ${repositorySlug} after the incident repository changed.`
          : "Started with a different engine model.";
        data.jobs.push(replacement);
        transferCombinedIncidents(data, job, replacement, now);
        attachCombinedIncidents(data, replacement, incident,
          selection?.combinedIncidentIds ?? [], actor, now);
        syncCombinedIncidents(data, replacement, now, {
          label: "Combined investigation restarted",
          detail: `${job.id} → ${replacement.id}`,
        });
        incident.state = "open";
        incident.status = "queued";
        incident.closure = undefined;
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "job",
          label: wasClosed
            ? "Incident reopened and investigation restarted"
            : previousRepository !== repositorySlug
            ? "Investigation restarted in a different repository"
            : "Investigation restarted with a different model",
          detail: previousRepository !== repositorySlug
            ? `${job.id} → ${replacement.id} · ${previousRepository ?? "unmapped"} → ${repositorySlug}`
            : `${job.id} → ${replacement.id}`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        cancelPendingJobApprovals(
          data,
          organizationId,
          jobId,
          actor,
          now,
          "Repository change invalidated this pending approval.",
        );
        appendAudit(data, {
          organizationId,
          actor,
          action: "investigation.retry",
          targetType: "job",
          targetId: replacement.id,
          reason: previousRepository !== repositorySlug
            ? `repository changed from ${previousRepository ?? "unmapped"} to ${repositorySlug}`
            : "engine model changed",
          outcome: "succeeded",
        });
        return replacement;
      }
      attachCombinedIncidents(data, job, incident,
        selection?.combinedIncidentIds ?? [], actor, new Date().toISOString());
      job.state = "queued";
      job.claimedBy = undefined;
      job.leasedAt = undefined;
      job.leaseExpiresAt = undefined;
      job.cancellationRequestedAt = undefined;
      job.cancellationAcceptedAt = undefined;
      job.cancellationCompletedAt = undefined;
      job.engineActivity = [];
      job.preSteeringInstructions =
        preSteeringInstructions?.trim() || undefined;
      job.autoBabysitPr = selection?.autoBabysitPr ?? job.autoBabysitPr ?? true;
      if (selection?.autoBabysitPr !== undefined) job.prBabysitting = undefined;
      if (selection?.engineRouteOverrideSpecified) {
        job.engineRouteOverride = selection.engineRouteOverride ?? undefined;
      }
      if (previousState === "duplicate") {
        job.duplicateResolution = {
          decision: "novel",
          actor,
          decidedAt: new Date().toISOString(),
        };
      }
      job.message = previousState === "duplicate"
        ? "Requeued by tenant operator; the previous tracker duplicate match was explicitly overridden."
        : "Requeued by tenant operator.";
      job.updatedAt = new Date().toISOString();
      incident.state = "open";
      incident.status = "queued";
      incident.closure = undefined;
      incident.timeline.unshift({
          id: randomUUID(),
          at: job.updatedAt,
          kind: "job",
          label: wasClosed
            ? "Incident reopened and investigation restarted"
            : "Investigation restarted",
          detail: previousState === "duplicate"
            ? `${job.id} · previous duplicate match overridden`
            : `${job.id} · previous state ${previousState}`,
        });
      incident.timeline = incident.timeline.slice(0, 60);
      syncCombinedIncidents(data, job, job.updatedAt, {
        label: "Combined investigation restarted",
        detail: `${job.id} · previous state ${previousState}`,
      });
      cancelPendingJobApprovals(
        data,
        organizationId,
        jobId,
        actor,
        job.updatedAt,
        "Investigation retry invalidated this pending approval.",
      );
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.retry",
        targetType: "job",
        targetId: jobId,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      collections: [
        "incidents",
        "jobs",
        "approvals",
        "audits",
        "agents",
        "observedStates",
        "repositoryDesiredStates",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents" },
        { collection: "jobs" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
    if (job) this.context.notifyDeveloperWorkAvailable(organizationId);
    return job;
  }

  async resolvePossibleDuplicate(
    organizationId: string,
    jobId: string,
    decision: DuplicateResolutionDecision,
    actor: string,
  ): Promise<InvestigationJob | undefined> {
    const job = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job || (
        job.state !== "possible-duplicate"
        && job.state !== "awaiting-recurrence-decision"
      )) return undefined;
      if (job.archivedAt) {
        throw new Error(
          "Restore this investigation before resolving its duplicate review.",
        );
      }
      const recurrence = job.state === "awaiting-recurrence-decision";
      if (recurrence) {
        if (!["reopen", "new-issue"].includes(decision.decision)) {
          throw new Error(
            "A recurrence decision must either reopen the matched tracker item or continue with a new one.",
          );
        }
        if (
          decision.decision === "reopen"
          && job.recurrenceContext?.canReopen !== true
        ) {
          throw new Error(
            "The matched tracker item cannot be reopened by this provider; continue with a new one.",
          );
        }
      }
      const requestedReference = decision.decision !== "novel"
        ? decision.selectedReference
        : undefined;
      // A recurrence decision must act on the parked match itself, not
      // merely any reviewed candidate.
      if (
        recurrence
        && requestedReference
        && job.recurrenceContext
        && requestedReference.url !== job.recurrenceContext.reference.url
      ) {
        throw new Error(
          "A recurrence decision must reference the matched tracker item.",
        );
      }
      const selected = requestedReference
        ? job.duplicateCandidates.find((candidate) =>
          requestedReference.organizationId === organizationId
          && candidate.organizationId === organizationId
          && candidate.adapterId === requestedReference.adapterId
          && candidate.kind === requestedReference.kind
          && candidate.externalId === requestedReference.externalId
          && candidate.url === requestedReference.url)
        : undefined;
      if (requestedReference && !selected) {
        throw new Error(
          "The selected provider reference is not one of this run's reviewed candidates.",
        );
      }
      const now = new Date().toISOString();
      job.duplicateResolution = selected
        ? {
            decision: decision.decision,
            selectedReference: selected,
            actor,
            decidedAt: now,
          }
        : {
            decision: "novel",
            actor,
            decidedAt: now,
          };
      job.state = decision.decision === "duplicate"
        ? "duplicate"
        : "queued";
      job.claimedBy = undefined;
      job.leasedAt = undefined;
      job.leaseExpiresAt = undefined;
      job.updatedAt = now;
      job.message = decision.decision === "duplicate"
        ? "A tenant operator confirmed this incident is represented by an existing tracker item."
        : decision.decision === "reopen"
          ? "A tenant operator chose to reopen the resolved tracker item and run a fresh investigation."
          : decision.decision === "new-issue"
            ? "A tenant operator chose a fresh investigation and a new tracker item instead of reopening the resolved match."
            : "A tenant operator reviewed the possible matches and marked this incident novel; it is eligible for investigation.";
      const incident = data.incidents.find((candidate) =>
        candidate.id === job.incidentId
        && candidate.organizationId === organizationId);
      if (incident) {
        incident.state = "open";
        incident.status = decision.decision === "duplicate"
          ? "known"
          : "queued";
        if (
          selected?.adapterId === "github"
          && selected.kind === "issue"
          && decision.decision !== "new-issue"
        ) {
          incident.githubIssueUrl = selected.url;
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: recurrence
          ? `investigation.recurrence.${decision.decision}`
          : `investigation.duplicate.${decision.decision}`,
        targetType: "job",
        targetId: jobId,
        reason: selected?.url,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "incidents" },
        { collection: "audits" },
      ],
    });
    if (job?.state === "queued") {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return job;
  }

  async setInvestigationComment(
    agent: AgentInventory,
    jobId: string,
    publication: InvestigationCommentPublication,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.claimedBy === agent.id);
      if (!job) return undefined;
      job.investigationComment = publication;
      job.updatedAt = new Date().toISOString();
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: publication.status === "synchronized"
          ? "investigation.comment.synchronized"
          : "investigation.comment.failed",
        targetType: "job",
        targetId: jobId,
        reason: publication.failure ?? publication.comment?.url,
        outcome: publication.status === "synchronized"
          ? "succeeded"
          : "failed",
      });
      return job;
    }, {
      organizationId: agent.organizationId,
      collections: ["jobs", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "jobs", ids: [jobId] }],
    });
  }

  async setRecurrenceComment(
    agent: AgentInventory,
    jobId: string,
    publication: InvestigationCommentPublication,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.claimedBy === agent.id);
      if (!job) return undefined;
      job.recurrenceComment = publication;
      job.updatedAt = new Date().toISOString();
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: publication.status === "synchronized"
          ? "investigation.recurrence-comment.synchronized"
          : "investigation.recurrence-comment.failed",
        targetType: "job",
        targetId: jobId,
        reason: publication.failure ?? publication.comment?.url,
        outcome: publication.status === "synchronized"
          ? "succeeded"
          : publication.status === "skipped" ? "partial" : "failed",
      });
      return job;
    }, {
      organizationId: agent.organizationId,
      collections: ["jobs", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "jobs", ids: [jobId] }],
    });
  }

  async getAgentInvestigationResult(
    agent: AgentInventory,
    jobId: string,
  ): Promise<{
    job: InvestigationJob;
    incident: BrokerData["incidents"][number];
  } | undefined> {
    const data = await this.context.read({
      organizationId: agent.organizationId,
      collections: ["jobs", "incidents"],
    });
    const job = data.jobs.find((candidate) =>
      candidate.id === jobId
      && candidate.organizationId === agent.organizationId
      && (candidate.claimedBy ?? candidate.engineWorkspace?.stationId) === agent.id);
    const incident = job
      ? data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === agent.organizationId)
      : undefined;
    return job && incident ? { job, incident: incidentForInvestigation(incident, job) } : undefined;
  }

  async removeQueuedJobs(
    organizationId: string,
    actor: string,
    request: JobQueueCleanupRequest,
  ): Promise<{ removed: number }> {
    return this.context.mutate((data) => {
      const selected = new Set(
        request.scope === "selected" ? request.jobIds : [],
      );
      const removed = data.jobs.filter((job) =>
        job.organizationId === organizationId
        && job.state === "queued"
        && (request.scope === "all" || selected.has(job.id)));
      const removedIds = new Set(removed.map((job) => job.id));
      data.jobs = data.jobs.filter((job) => !removedIds.has(job.id));
      const now = new Date().toISOString();
      for (const job of removed) {
        for (const child of data.incidents) {
          if (child.organizationId !== organizationId || child.combinedInvestigation?.jobId !== job.id) continue;
          child.combinedInvestigation = undefined;
          if (child.state !== "closed") { child.state = "open"; child.status = "triaged"; }
        }
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId);
        if (incident) {
          incident.state = "open";
          incident.status = "triaged";
        }
        // A removed run must not leave an orphaned live approval behind.
        invalidateJobApprovals(
          data, organizationId, job.id, actor, now,
          "The queued investigation was removed from the backlog.",
          "all",
        );
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.queue.cleanup",
        targetType: "job-queue",
        targetId: request.scope === "all"
          ? "all"
          : [...selected].join(",").slice(0, 240),
        reason: `${removed.length} unclaimed item(s) removed`,
        outcome: "succeeded",
      });
      return { removed: removed.length };
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "incidents" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
  }

  async recoverExpiredJobLeases(
    organizationId: string,
    now = new Date().toISOString(),
  ): Promise<InvestigationJob[]> {
    const refs = await this.context.listExpiredJobLeaseRefs(
      organizationId,
      now,
    );
    const recovered: InvestigationJob[] = [];
    for (const ref of refs) {
      const current = await this.context.mutateJobWorkset(
        organizationId,
        ref.jobId,
        ref.incidentId,
        false,
        (data) => recoverExpiredJobLeasesInData(
          data,
          organizationId,
          now,
        ),
      );
      recovered.push(...current);
    }
    return recovered;
  }

  async setJobArchived(
    organizationId: string,
    jobId: string,
    actor: string,
    archived: boolean,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      const updatedAt = new Date().toISOString();
      if (archived) {
        if (job.archivedAt) return job;
        if (!["complete", "failed", "cancelled", "duplicate"].includes(job.state)) {
          throw new Error(`A ${job.state} investigation cannot be archived.`);
        }
        job.archivedAt = updatedAt;
        job.archivedBy = actor;
      } else {
        if (!job.archivedAt) return job;
        job.archivedAt = undefined;
        job.archivedBy = undefined;
      }
      job.updatedAt = updatedAt;
      appendAudit(data, {
        organizationId,
        actor,
        action: archived ? "investigation.archive" : "investigation.restore",
        targetType: "job",
        targetId: jobId,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      collections: ["jobs", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "jobs", ids: [jobId] }],
    });
  }

  async deleteArchivedJob(
    organizationId: string,
    jobId: string,
    actor: string,
  ): Promise<{ deleted: boolean; artifactsQueued: number } | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (!job.archivedAt) {
        throw new Error("Archive this investigation before permanently deleting it.");
      }
      if (["retained", "cleanup-pending"].includes(
        job.engineWorkspace?.status ?? "",
      )) {
        throw new Error(
          "The retained engine workspace must be removed before this run can be deleted.",
        );
      }
      const now = new Date().toISOString();
      const artifacts = data.artifacts.filter((artifact) =>
        artifact.organizationId === organizationId
        && artifact.jobId === jobId);
      let artifactsQueued = 0;
      for (const artifact of artifacts) {
        if (data.artifactDeletionJobs.some((deletion) =>
          deletion.organizationId === organizationId
          && deletion.artifactId === artifact.id)) continue;
        data.artifactDeletionJobs.push({
          id: `del_${randomUUID()}`,
          organizationId,
          artifactId: artifact.id,
          category: artifact.category,
          objectKey: artifact.objectKey,
          state: "queued",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        });
        artifactsQueued += 1;
      }
      const approvalsRemoved = data.approvals.filter((approval) =>
        approval.organizationId === organizationId
        && approval.jobId === jobId).length;
      data.approvals = data.approvals.filter((approval) =>
        approval.organizationId !== organizationId
        || approval.jobId !== jobId);
      data.jobs = data.jobs.filter((candidate) =>
        candidate.organizationId !== organizationId
        || candidate.id !== jobId);
      for (const incident of data.incidents) {
        if (incident.organizationId === organizationId && incident.combinedInvestigation?.jobId === jobId) {
          incident.combinedInvestigation = undefined;
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.delete",
        targetType: "job",
        targetId: jobId,
        reason: `${approvalsRemoved} approval record(s) removed; ${artifactsQueued} artifact deletion(s) queued`,
        outcome: "succeeded",
      });
      return { deleted: true, artifactsQueued };
    }, {
      organizationId,
      collections: [
        "incidents",
        "jobs",
        "approvals",
        "artifacts",
        "artifactDeletionJobs",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents" },
        { collection: "jobs", ids: [jobId] },
        { collection: "approvals" },
        { collection: "artifacts" },
        { collection: "artifactDeletionJobs" },
      ],
    });
  }
}

function sameEngineRoute(
  left: InvestigationJob["engineRouteOverride"],
  right: InvestigationJob["engineRouteOverride"],
): boolean {
  return left?.adapterId === right?.adapterId
    && left?.modelId === right?.modelId;
}
