import { randomUUID } from "node:crypto";
import {
  incidentRepositorySlug,
  type AgentInventory,
  type ApprovalDecision,
  type ApprovalDetail,
  type ApprovalRecord,
  type ApprovalType,
  type InvestigationJob,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { appendAudit } from "./store-data.js";
import { syncCombinedIncidents } from "./store-combined-incidents.js";
import { humanizeJobState, stateForJob, statusForJob } from "./job-state.js";
import {
  approvalAvailability,
  approvalMatchesJobState,
  runActions,
} from "./store-run-projection.js";
import {
  approvalSubjectFor,
  approvalSubjectStale,
  invalidateJobApprovals,
} from "./approval-lifecycle.js";

export class ApprovalStore {
  constructor(private readonly context: StoreContext) {}

  async createApproval(
    agent: AgentInventory,
    jobId: string,
    type: ApprovalType,
    summary: string,
  ): Promise<ApprovalRecord | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.claimedBy === agent.id);
      if (!job) return undefined;
      if (type === "change-request-publication"
        && job.providerReferences.some((reference) => reference.organizationId === job.organizationId
          && (reference.kind === "pull-request" || reference.kind === "merge-request"))) return undefined;
      const incident = data.incidents.find((candidate) =>
        candidate.id === job.incidentId
        && candidate.organizationId === agent.organizationId);
      const repositorySlug = job.repositorySlug
        ?? (incident ? incidentRepositorySlug(incident) : undefined);
      if (!incident || !repositorySlug) return undefined;
      // A park releases the claim, which leaves any follow-up queued
      // against this run unreachable until recovery requeues it.
      const parked = (approval: ApprovalRecord) => ({
        approval,
        strandedFollowUp: Boolean(job.pendingEngineFollowUp && !job.claimedBy),
      });
      const subject = approvalSubjectFor(job, type, summary);
      if (!subject) {
        // A new approval must always be bound to evidence; only records
        // loaded from pre-migration storage may lack a subject.
        throw new Error(
          "Approval evidence is missing: report the manifest and verification result (or summary) before requesting approval.",
        );
      }
      const candidates = data.approvals
        .filter((candidate) =>
          candidate.jobId === jobId
          && candidate.type === type
          && candidate.organizationId === agent.organizationId)
        .sort((left, right) =>
          right.requestedAt.localeCompare(left.requestedAt));
      // The newest active approval decides reuse; consumed history is
      // only an idempotency answer when nothing active exists and the
      // completed operation covered exactly this subject.
      const active = candidates.find((candidate) =>
        ["pending", "approved"].includes(candidate.status));
      if (active) {
        const reusable = !active.subject
          || !approvalSubjectStale(active, job);
        if (reusable) {
          active.subject = subject;
          job.approvalSubject = subject;
          parkApprovalWait(job, active, agent);
          return parked(active);
        }
        invalidateJobApprovals(
          data, agent.organizationId, jobId, agent.id,
          new Date().toISOString(),
          "The approval subject changed; a new decision is required.",
        );
      } else {
        const consumed = candidates.find((candidate) =>
          candidate.status === "consumed"
          && (!candidate.subject || !approvalSubjectStale(candidate, job)));
        if (consumed) return parked(consumed);
      }
      const approval: ApprovalRecord = {
        id: `apr_${randomUUID()}`,
        organizationId: agent.organizationId,
        jobId,
        incidentId: incident.id,
        repositorySlug,
        type,
        status: "pending",
        requestedBy: agent.id,
        requestedAt: new Date().toISOString(),
        summary,
        subject,
      };
      job.approvalSubject = subject;
      data.approvals.push(approval);
      parkApprovalWait(job, approval, agent);
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: "approval.request",
        targetType: "approval",
        targetId: approval.id,
        outcome: "succeeded",
      });
      return parked(approval);
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "incidents" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
    // The parked run now sits unclaimed outside the queue: only a
    // dispatch pass can return its queued follow-up to a station.
    if (result?.strandedFollowUp) {
      this.context.notifyDeveloperWorkAvailable(agent.organizationId);
    }
    return result?.approval;
  }

  async getApproval(
    approvalId: string,
    organizationId?: string,
  ): Promise<ApprovalRecord | undefined> {
    return (await this.context.read({
      ...(organizationId ? { organizationId } : {}),
      collections: ["approvals"],
    })).approvals.find((approval) =>
      approval.id === approvalId
      && (!organizationId || approval.organizationId === organizationId));
  }

  async getApprovalDetail(
    approvalId: string,
    organizationId: string,
  ): Promise<ApprovalDetail | undefined> {
    const data = await this.context.read({
      organizationId,
      collections: ["approvals", "jobs", "incidents"],
    });
    const approval = data.approvals.find((candidate) =>
      candidate.id === approvalId
      && candidate.organizationId === organizationId);
    if (!approval) return undefined;
    const job = data.jobs.find((candidate) =>
      candidate.id === approval.jobId
      && candidate.organizationId === organizationId);
    const incident = data.incidents.find((candidate) =>
      candidate.id === approval.incidentId
      && candidate.organizationId === organizationId);
    if (!job || !incident) return undefined;
    const shared = runActions(job, [], approval);
    const availability = shared.approve
      ?? approvalAvailability(approval, job);
    const allowedKinds = approval.type === "issue-publication"
      ? new Set(["issue", "work-item"])
      : new Set(["pull-request", "merge-request"]);
    return {
      approval,
      job,
      incident,
      actions: {
        approve: availability,
        reject: availability,
      },
      providerReferences: job.providerReferences.filter((reference) =>
        allowedKinds.has(reference.kind)),
    };
  }

  async listApprovals(
    organizationId: string,
    status?: ApprovalRecord["status"],
  ): Promise<ApprovalRecord[]> {
    return (await this.context.read({
      organizationId,
      collections: ["approvals"],
    })).approvals
      .filter((approval) =>
        approval.organizationId === organizationId
        && (!status || approval.status === status))
      .sort((left, right) =>
        right.requestedAt.localeCompare(left.requestedAt));
  }

  async decideApproval(
    organizationId: string,
    approvalId: string,
    decision: ApprovalDecision,
    actor: string,
  ): Promise<ApprovalRecord | undefined> {
    const reference = await this.context.findApprovalById(
      organizationId,
      approvalId,
    );
    if (!reference) return undefined;
    const result = await this.context.mutate((
      data,
    ): ApprovalRecord | { staleSubject: true } | undefined => {
      const approval = data.approvals.find((candidate) =>
        candidate.id === approvalId
        && candidate.organizationId === organizationId);
      if (!approval) return undefined;
      if (approval.status !== "pending") {
        throw new Error(`Approval is already ${approval.status}.`);
      }
      const job = data.jobs.find((candidate) =>
        candidate.id === approval.jobId
        && candidate.organizationId === organizationId);
      if (!job) {
        throw new Error("The approval's investigation no longer exists.");
      }
      const availability = approvalAvailability(approval, job);
      if (!availability.allowed) throw new Error(availability.reason);
      if (approvalSubjectStale(approval, job)) {
        // Cancel inside the transaction and report staleness through a
        // committed result: throwing here would roll the cancellation
        // back and show the operator the same doomed approval forever.
        invalidateJobApprovals(
          data, organizationId, job.id, actor,
          new Date().toISOString(),
          "The publication inputs changed after this approval was requested.",
          "drift",
        );
        return { staleSubject: true };
      }
      const currentSubject = approvalSubjectFor(job, approval.type);
      if (currentSubject) {
        approval.subject = currentSubject;
        job.approvalSubject = currentSubject;
      }
      approval.status = decision.decision;
      approval.decisionReason = decision.reason;
      approval.deleteWorkspaceAfterPublication = approval.type === "change-request-publication"
        && decision.decision === "approved"
        ? decision.deleteWorkspaceAfterPublication === true
        : undefined;
      approval.decidedBy = actor;
      approval.decidedAt = new Date().toISOString();
      const durablyParked = !job.claimedBy
        && (
          approval.type === "issue-publication"
          || Boolean(job.pendingVerificationResume)
        );
      if (durablyParked) {
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId);
        job.state = decision.decision === "approved" ? "queued" : "blocked";
        job.message = decision.decision === "approved"
          ? "Publication approval granted; resuming on the owning station."
          : "Publication approval was rejected.";
        job.updatedAt = approval.decidedAt;
        if (decision.decision === "rejected") {
          job.pendingVerificationResume = undefined;
          job.pendingOperatorSubmission = undefined;
        }
        if (incident) {
          incident.state = stateForJob(job.state);
          incident.status = statusForJob(job.state, incident.status);
          syncCombinedIncidents(data, job, job.updatedAt, {
            label: humanizeJobState(job.state),
            detail: job.message,
          });
          incident.timeline.unshift({
            id: randomUUID(),
            at: approval.decidedAt,
            kind: "status",
            label: humanizeJobState(job.state),
            detail: job.message,
          });
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: `approval.${decision.decision}`,
        targetType: "approval",
        targetId: approval.id,
        reason: decision.reason,
        outcome: "succeeded",
      });
      return approval;
    }, {
      organizationId,
      collections: ["approvals", "jobs", "incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "approvals", ids: [approvalId] },
        { collection: "jobs", ids: [reference.jobId] },
        { collection: "incidents", ids: [reference.incidentId] },
      ],
    });
    if (result && "staleSubject" in result) {
      throw new Error(
        "The patch, verification result, or policy changed after this approval was requested; a fresh approval is required.",
      );
    }
    if (result?.status === "approved") {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return result;
  }

  async reconcileApprovedParkedApprovals(
    organizationId: string,
  ): Promise<number> {
    const references = await this.context.listApprovedParkedApprovalRefs(
      organizationId,
    );
    let reconciled = 0;
    for (const reference of references) {
      const changed = await this.context.mutate((data) => {
        const approval = data.approvals.find((candidate) =>
          candidate.id === reference.approvalId
          && candidate.organizationId === organizationId
          && candidate.status === "approved");
        const job = data.jobs.find((candidate) =>
          candidate.id === reference.jobId
          && candidate.organizationId === organizationId);
        if (
          !approval
          || !job
          || job.claimedBy
          || ![
            "awaiting-issue-approval",
            "awaiting-publication-approval",
          ].includes(job.state)
          || (
            approval.type !== "issue-publication"
            && !job.pendingVerificationResume
          )
        ) return false;
        const now = new Date().toISOString();
        job.state = "queued";
        job.message = "Publication approval granted; resuming on the owning station.";
        job.updatedAt = now;
        const incident = data.incidents.find((candidate) =>
          candidate.id === reference.incidentId
          && candidate.organizationId === organizationId);
        if (incident) {
          incident.state = stateForJob(job.state);
          incident.status = statusForJob(job.state, incident.status);
          syncCombinedIncidents(data, job, job.updatedAt, {
            label: humanizeJobState(job.state),
            detail: job.message,
          });
          incident.timeline.unshift({
            id: randomUUID(),
            at: now,
            kind: "status",
            label: humanizeJobState(job.state),
            detail: job.message,
          });
        }
        appendAudit(data, {
          organizationId,
          actor: "system:approval-reconciliation",
          action: "approval.reconcile",
          targetType: "approval",
          targetId: approval.id,
          reason: "Approved parked publication was not resumed when decided.",
          outcome: "succeeded",
        });
        return true;
      }, {
        organizationId,
        collections: ["approvals", "jobs", "incidents", "audits"],
        appendOnlyCollections: ["audits"],
        locks: [
          { collection: "approvals", ids: [reference.approvalId] },
          { collection: "jobs", ids: [reference.jobId] },
          { collection: "incidents", ids: [reference.incidentId] },
        ],
      });
      if (changed) reconciled += 1;
    }
    if (reconciled) this.context.notifyDeveloperWorkAvailable(organizationId);
    return reconciled;
  }

  async consumeApproval(
    agent: AgentInventory,
    jobId: string,
    approvalId: string,
  ): Promise<ApprovalRecord | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.claimedBy === agent.id);
      const approval = data.approvals.find((candidate) =>
        candidate.id === approvalId
        && candidate.organizationId === agent.organizationId
        && candidate.jobId === jobId);
      if (
        !job
        || !approval
        || !["approved", "consumed"].includes(approval.status)
      ) {
        return undefined;
      }
      if (!approvalMatchesJobState(approval, job)
        || (approval.type === "change-request-publication"
          && job.providerReferences.some((reference) => reference.organizationId === job.organizationId
            && (reference.kind === "pull-request" || reference.kind === "merge-request")))) return undefined;
      if (approvalSubjectStale(approval, job)) {
        invalidateJobApprovals(
          data, agent.organizationId, job.id, agent.id,
          new Date().toISOString(),
          "The publication inputs changed after this approval was granted.",
          "drift",
        );
        return undefined;
      }
      const currentSubject = approvalSubjectFor(job, approval.type);
      if (currentSubject) {
        approval.subject = currentSubject;
        job.approvalSubject = currentSubject;
      }
      if (approval.status === "approved") {
        approval.status = "consumed";
        approval.consumedAt = new Date().toISOString();
        appendAudit(data, {
          organizationId: agent.organizationId,
          actor: agent.id,
          action: "approval.consume",
          targetType: "approval",
          targetId: approval.id,
          outcome: "succeeded",
        });
      }
      return approval;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "approvals", ids: [approvalId] },
        { collection: "audits" },
      ],
    });
  }
}

function parkApprovalWait(
  job: InvestigationJob,
  approval: ApprovalRecord,
  agent: AgentInventory,
): void {
  if (
    approval.status !== "pending"
    || !agent.capabilities?.some((capability) =>
      capability.id === "developer.investigation.approval-parking")
  ) return;
  if (approval.type === "change-request-publication") {
    const sourceAttempt = [...(job.verificationAttempts ?? [])]
      .reverse()
      .find((attempt) => attempt.status === "passed");
    if (
      job.engineWorkspace?.status !== "retained"
      || !job.engineWorkspace.baselineRevision
      || !job.patchDigest
      || !job.publicationPolicyHash
      || job.verification?.passed !== true
      || !sourceAttempt
    ) return;
    job.pendingVerificationResume ??= {
      id: `revalidate_${randomUUID()}`,
      requestedBy: agent.id,
      requestedAt: approval.requestedAt,
      stationId: agent.id,
      mode: "run",
      sourceAttemptId: sourceAttempt.id,
    };
  }
  job.claimedBy = undefined;
  job.leasedAt = undefined;
  job.leaseExpiresAt = undefined;
}
