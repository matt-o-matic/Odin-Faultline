import {
  type CommandEnvelope,
  type AgentInventory,
  type EngineWorkspaceUpdateRequest,
  type Incident,
  type InvestigationJob,
  type T3AutomationState,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import { appendAudit, isTerminalJob } from "./store-data.js";
import { appendCommandRecords } from "./store-control.js";
import { StoreContext } from "./store-context.js";
import { incidentForInvestigation } from "./store-work-helpers.js";
import { queueWorkspaceCleanup } from "./workspace-cleanup.js";
import {
  recoverablePipeline,
  recoverablePostVerification,
  recoverableVerificationCheckpoint,
} from "./store-run-projection.js";

export class ConversationStore {
  constructor(private readonly context: StoreContext) {}

  async listT3Sessions(
    organizationId: string,
    jobId: string,
    input: { cursor?: string; limit?: number } = {},
  ): Promise<{ items: import("@faultline/contracts").T3SessionReference[]; nextCursor?: string }> {
    const data = await this.context.read({
      organizationId,
      collections: ["t3SessionRecords"],
    });
    const records = data.t3SessionRecords
      .filter((record) => record.organizationId === organizationId && record.jobId === jobId)
      .sort((left, right) =>
        left.createdAt.localeCompare(right.createdAt)
        || left.session.sessionId.localeCompare(right.session.sessionId));
    const offset = input.cursor && /^\d+$/.test(input.cursor) ? Number(input.cursor) : 0;
    const limit = Math.max(1, Math.min(input.limit ?? 25, 100));
    const items = records.slice(offset, offset + limit).map((record) => record.session);
    const next = offset + items.length < records.length ? offset + items.length : undefined;
    return {
      items,
      ...(next !== undefined ? { nextCursor: String(next) } : {}),
    };
  }

  private async setT3AutomationState(
    organizationId: string,
    jobId: string,
    actor: string,
    mode: T3AutomationState["mode"],
    message: string,
    action: string,
    command?: CommandEnvelope,
  ): Promise<{ job: InvestigationJob; stationId: string } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      const stationId = assertT3TurnAvailable(job, data.agents, organizationId);
      const now = new Date().toISOString();
      job.t3Automation = t3AutomationState(job, mode, actor, now, "operator");
      if (job.prBabysitting) Object.assign(job.prBabysitting, { enabled: false, phase: "off", message: "Paused by the operator.", lease: undefined });
      job.control = "operator";
      job.updatedAt = now;
      job.message = message;
      const queued = command
        ? appendCommandRecords(
          data,
          [commandForAuthoritativeStation(command, stationId)],
          this.context.tenantLimits,
        )
        : [];
      appendAudit(data, {
        organizationId,
        actor,
        action,
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return { job, stationId, queued };
    }, {
      organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "agents" },
        { collection: "commands" },
        { collection: "audits" },
      ],
    });
    for (const queued of result?.queued ?? []) {
      if (queued.state === "queued") {
        this.context.notifyCommandAvailable({
          organizationId: queued.organizationId,
          target: queued.envelope.target,
        });
      }
    }
    return result ? { job: result.job, stationId: result.stationId } : undefined;
  }

  async requestT3PauseAfterTurn(
    organizationId: string,
    jobId: string,
    actor: string,
    command?: CommandEnvelope,
  ): Promise<{ job: InvestigationJob; stationId: string } | undefined> {
    return this.setT3AutomationState(
      organizationId,
      jobId,
      actor,
      "pause-after-turn",
      "The active T3 turn will finish, then automation will pause.",
      "investigation.t3.pause-after-turn",
      command,
    );
  }

  async requestT3StopNow(
    organizationId: string,
    jobId: string,
    actor: string,
    command?: CommandEnvelope,
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
    interrupt: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      const stationId = assertT3TurnAvailable(job, data.agents, organizationId);
      const now = new Date().toISOString();
      job.t3Automation = t3AutomationState(job, "paused", actor, now, "stop-now");
      if (job.prBabysitting) Object.assign(job.prBabysitting, { enabled: false, phase: "off", message: "Stopped by the operator.", lease: undefined });
      job.control = "operator";
      // Stop means stop: nothing queued may restart the engine afterwards.
      job.pendingEngineFollowUp = undefined;
      job.updatedAt = now;
      job.message = "The active T3 turn is being interrupted; automation is paused.";
      const queued = command
        ? appendCommandRecords(
          data,
          [commandForAuthoritativeStation(command, stationId)],
          this.context.tenantLimits,
        )
        : [];
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.t3.stop-now",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return {
        job,
        stationId,
        interrupt: job.state === "running-engine" || job.state === "running-codex",
        queued,
      };
    }, {
      organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "agents" },
        { collection: "commands" },
        { collection: "audits" },
      ],
    });
    for (const queued of result?.queued ?? []) {
      if (queued.state === "queued") {
        this.context.notifyCommandAvailable({
          organizationId: queued.organizationId,
          target: queued.envelope.target,
        });
      }
    }
    return result
      ? { job: result.job, stationId: result.stationId, interrupt: result.interrupt }
      : undefined;
  }

  async resumeT3Automation(
    organizationId: string,
    jobId: string,
    actor: string,
    command?: CommandEnvelope,
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
    active: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (job.archivedAt || job.cancellationRequestedAt) {
        throw new Error("Restore or uncancel the investigation before resuming T3 automation.");
      }
      if (job.t3Automation?.mode !== "paused") {
        throw new Error("T3 automation is not explicitly paused.");
      }
      if (!job.engineSessionId
        || job.engineId !== "t3"
        || job.engineWorkspace?.status !== "retained"
        || job.engineSessionResumable !== true) {
        throw new Error("This investigation has no retained T3 session to resume.");
      }
      const now = new Date().toISOString();
      const active = ["running-engine", "running-codex"].includes(job.state)
        && Boolean(job.claimedBy);
      const stationId = active
        ? assertT3TurnAvailable(job, data.agents, organizationId)
        : job.engineWorkspace.stationId;
      if (!active) assertWorkspaceStationAvailable(data.agents, organizationId, stationId);
      job.t3Automation = t3AutomationState(job, "enabled", actor, now);
      job.control = "automatic";
      job.updatedAt = now;
      job.message = active
        ? "T3 automation resumed on the active turn."
        : "T3 automation resume is queued on the retained session.";
      const queued = active && command
        ? appendCommandRecords(
          data,
          [commandForAuthoritativeStation(command, stationId)],
          this.context.tenantLimits,
        )
        : [];
      if (!active) {
        if (job.pendingEngineFollowUp) {
          throw new Error("A T3 resume is already queued for this investigation.");
        }
        job.pendingEngineFollowUp = {
          id: `followup_t3resume_${randomUUID()}`,
          message: "Resume Faultline automation on this retained T3 thread. Continue the investigation and consume the canonical T3 event stream.",
          requestedBy: actor,
          requestedAt: now,
          stationId,
        };
        job.state = "queued";
        job.claimedBy = undefined;
        job.leasedAt = undefined;
        job.leaseExpiresAt = undefined;
        job.cancellationRequestedAt = undefined;
        job.cancellationAcceptedAt = undefined;
        job.cancellationCompletedAt = undefined;
        job.control = "automatic";
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId);
        if (incident) {
          incident.state = "open";
          incident.status = "queued";
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.t3.resume-automation",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return { job, stationId, active, queued };
    }, {
      organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "agents" },
        { collection: "incidents" },
        { collection: "commands" },
        { collection: "audits" },
      ],
    });
    for (const queued of result?.queued ?? []) {
      if (queued.state === "queued") {
        this.context.notifyCommandAvailable({
          organizationId: queued.organizationId,
          target: queued.envelope.target,
        });
      }
    }
    if (result && !result.active) this.context.notifyDeveloperWorkAvailable(organizationId);
    return result
      ? { job: result.job, stationId: result.stationId, active: result.active }
      : undefined;
  }

  async queueEngineFollowUp(
    organizationId: string,
    jobId: string,
    actor: string,
    message: string,
    babysitting?: { generation: string; token: string; reviewId: string; headSha: string },
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
    active: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (babysitting) {
        const loop = job.prBabysitting;
        if (!loop?.enabled || loop.generation !== babysitting.generation
          || loop.lease?.token !== babysitting.token || job.state !== "complete"
          || loop.lease.expiresAt <= new Date().toISOString()
          || job.archivedAt || job.cancellationRequestedAt
          || job.t3Automation?.mode === "paused"
          || !job.providerReferences.some(ref => ref.url === loop.referenceUrl && ref.kind === "pull-request"
            && ref.adapterId === "github" && ref.status.toUpperCase() === "OPEN")) return undefined;
      }
      if (!job.engineSessionId || job.engineWorkspace?.status !== "retained") {
        throw new Error(
          "This engine task does not have a retained workspace to resume.",
        );
      }
      if (job.engineSessionResumable !== true) {
        throw new Error(
          "The selected engine adapter cannot resume this persistent task.",
        );
      }
      if (job.archivedAt) {
        throw new Error(
          "Restore this investigation before sending an engine follow-up.",
        );
      }
      if (job.pendingEngineFollowUp) {
        throw new Error("An engine follow-up is already queued.");
      }
      if (job.pendingVerificationResume) {
        throw new Error("Verification is already queued for this workspace.");
      }
      if (job.pendingOperatorSubmission) {
        throw new Error(
          "Submission of the current work is already queued for this workspace.",
        );
      }
      if (job.verificationAttempts?.at(-1)?.status === "running") {
        throw new Error(
          "Workspace verification must finish before an engine follow-up can be queued.",
        );
      }
      if (job.state === "running-engine" || job.state === "running-codex") {
        throw new Error(
          "The active engine turn must be steered instead of resumed.",
        );
      }
      const now = new Date().toISOString();
      const stationId = job.engineWorkspace.stationId;
      assertWorkspaceStationAvailable(data.agents, organizationId, stationId);
      job.executionChargedMilliseconds = 0;
      job.executionAccountingAt = job.claimedBy ? now : undefined;
      job.pendingEngineFollowUp = {
        id: `followup_${randomUUID()}`,
        message,
        requestedBy: actor,
        requestedAt: now,
        stationId,
      };
      if (babysitting && job.prBabysitting) {
        Object.assign(job.prBabysitting, {
          phase: "repairing", reviewId: babysitting.reviewId, headSha: babysitting.headSha,
          followUpId: job.pendingEngineFollowUp.id, lease: undefined,
          message: "Addressing review findings in the retained thread.", updatedAt: now,
        });
      }
      job.updatedAt = now;
      job.message = "Engine follow-up queued on the retained task.";
      // Parked hold states are boundary states, not active work: a
      // follow-up queued there becomes the next engine turn immediately.
      const holdState = job.state === "awaiting-operator-submission"
        || job.state === "awaiting-recurrence-decision";
      // An unclaimed run is never active work either, whatever state it
      // parked in. Only a queued run can be claimed, so leaving an
      // unclaimed run where it parked would strand the follow-up on a
      // station that can never reach it.
      const active = Boolean(job.claimedBy)
        && !isTerminalJob(job.state)
        && !holdState;
      if (!active) {
        job.state = "queued";
        job.claimedBy = undefined;
        job.leasedAt = undefined;
        job.leaseExpiresAt = undefined;
        job.cancellationRequestedAt = undefined;
        job.cancellationAcceptedAt = undefined;
        job.cancellationCompletedAt = undefined;
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId);
        if (incident) {
          incident.state = "open";
          incident.status = "queued";
        }
      }
      invalidateJobApprovals(
        data,
        organizationId,
        job.id,
        actor,
        now,
        "An engine follow-up superseded this pending approval.",
        "all",
      );
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.engine.follow-up",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return { job, stationId, active };
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "agents" },
        { collection: "incidents" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
    // A requeued follow-up waits for a dispatch, not for the station's
    // in-flight turn: the dispatcher must hear about it.
    if (result && !result.active) {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return result;
  }

  async queueVerificationResume(
    organizationId: string,
    jobId: string,
    actor: string,
    mode: "run" | "accept" = "run",
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (
        (!["failed", "cancelled"].includes(job.state)
          && !(job.state === "complete" && job.providerReferences.some(reference =>
            reference.kind === "pull-request" || reference.kind === "merge-request")))
        || !recoverablePipeline(job)
      ) {
        throw new Error(
          "Verification requires a retained failed run or a published review request.",
        );
      }
      if (mode === "accept" && (job.state === "complete" || recoverablePostVerification(job))) {
        throw new Error(
          "Post-verification recovery must re-run the trusted verification commands before continuing.",
        );
      }
      // The override accepts recorded verification evidence, so it needs the
      // same recoverable verification checkpoint the console's
      // acceptVerification action requires; a PR alone is not enough.
      if (mode === "accept" && !recoverableVerificationCheckpoint(job)) {
        throw new Error(
          "Accepting verification requires a recoverable verification failure on the retained workspace.",
        );
      }
      if (
        job.engineWorkspace?.status !== "retained"
        || !job.engineWorkspace.baselineRevision
      ) {
        throw new Error(
          "This run does not have a retained workspace with a recorded baseline.",
        );
      }
      if (job.archivedAt) {
        throw new Error(
          "Restore this investigation before re-running verification.",
        );
      }
      if (job.pendingEngineFollowUp) {
        throw new Error(
          "The queued engine follow-up must finish before verification can run.",
        );
      }
      if (job.pendingVerificationResume) {
        throw new Error("Verification is already queued.");
      }
      if (job.pendingOperatorSubmission) {
        throw new Error(
          "The queued submission of current work must finish first.",
        );
      }
      const stationId = job.engineWorkspace.stationId;
      const station = assertWorkspaceStationAvailable(
        data.agents,
        organizationId,
        stationId,
      );
      if (!station.capabilities.some((capability) =>
        capability.id === "developer.investigation.revalidate")) {
        throw new Error(
          "The station that owns this workspace does not support verification resume.",
        );
      }
      const now = new Date().toISOString();
      const attemptId = `verify_${randomUUID()}`;
      job.executionChargedMilliseconds = 0;
      job.executionAccountingAt = undefined;
      job.pendingVerificationResume = {
        id: `revalidate_${randomUUID()}`,
        requestedBy: actor,
        requestedAt: now,
        stationId,
        mode,
        sourceAttemptId: mode === "accept" ? job.verificationAttempts?.at(-1)?.id : undefined,
      };
      job.verificationAttempts = [
        ...(job.verificationAttempts ?? []),
        {
          id: attemptId,
          source: mode === "accept"
            ? "operator-override" as const
            : "manual-revalidation" as const,
          status: "queued" as const,
          stationId,
          requestedBy: actor,
          requestedAt: now,
        },
      ].slice(-20);
      job.state = "queued";
      job.claimedBy = undefined;
      job.leasedAt = undefined;
      job.leaseExpiresAt = undefined;
      job.cancellationRequestedAt = undefined;
      job.cancellationAcceptedAt = undefined;
      job.cancellationCompletedAt = undefined;
      job.message = mode === "accept"
        ? "Verification override queued on the retained workspace."
        : recoverablePostVerification(job)
          ? "Pipeline recovery queued on the retained workspace."
          : "Verification queued on the retained workspace.";
      job.updatedAt = now;
      const incident = data.incidents.find((candidate) =>
        candidate.id === job.incidentId
        && candidate.organizationId === organizationId);
      if (incident) {
        incident.state = "open";
        incident.status = "queued";
      }
      invalidateJobApprovals(
        data,
        organizationId,
        job.id,
        actor,
        now,
        "Workspace revalidation superseded this pending approval.",
        "all",
      );
      appendAudit(data, {
        organizationId,
        actor,
        action: mode === "accept"
          ? "investigation.verification.override"
          : "investigation.verification.resume",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return { job, stationId };
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "agents" },
        { collection: "incidents" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
    if (result) this.context.notifyDeveloperWorkAvailable(organizationId);
    return result;
  }

  async markRunOperatorControlled(
    organizationId: string,
    jobId: string,
    actor: string,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      // The flip is only meaningful while an engine turn can still act
      // on it; these preconditions mirror the steer route inside the
      // transaction so the flip and the steer cannot diverge.
      if (
        !["running-engine", "running-codex"].includes(job.state)
        || !job.claimedBy
        || !job.engineSessionId
        || job.archivedAt
        || job.cancellationRequestedAt
      ) {
        throw new Error("Only an active engine turn can be steered.");
      }
      if (job.control === "operator") return job;
      job.control = "operator";
      job.updatedAt = new Date().toISOString();
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.control.operator",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return job;
    }, {
      organizationId,
      locks: [
        { collection: "jobs", ids: [jobId] },
        { collection: "audits" },
      ],
    });
  }

  async queueOperatorSubmission(
    organizationId: string,
    jobId: string,
    actor: string,
    idempotencyKey?: string,
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
    interrupt: boolean;
    existing: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      if (job.archivedAt) {
        throw new Error(
          "Restore this investigation before submitting its work.",
        );
      }
      if (job.cancellationRequestedAt) {
        throw new Error(
          "The investigation is being cancelled; its work can no longer be submitted.",
        );
      }
      if (job.pendingOperatorSubmission) {
        // A repeated request returns the already accepted submission
        // rather than failing: the durable pending field is the source
        // of truth, not command delivery. The interrupt flag is
        // recomputed so a retry after failed command creation still
        // redelivers the interrupt to the active station.
        if (
          !idempotencyKey
          || job.pendingOperatorSubmission.idempotencyKey === idempotencyKey
        ) {
          // Only a live engine turn is interruptible. A claim that is
          // already processing this submission (preparing or verifying
          // the workspace) must never be interrupted by its own retry.
          const interrupt = (job.state === "running-engine"
            || job.state === "running-codex")
            && Boolean(job.claimedBy);
          if (interrupt) {
            // Refresh the delivery attempt so a failed or rejected
            // interrupt command can be recreated under a new key.
            job.pendingOperatorSubmission.interruptRequestedAt =
              new Date().toISOString();
            job.updatedAt = job.pendingOperatorSubmission.interruptRequestedAt;
          }
          return {
            job,
            stationId: job.pendingOperatorSubmission.stationId,
            interrupt,
            existing: true,
          };
        }
        throw new Error("Submission of the current work is already queued.");
      }
      if ((job.control ?? "automatic") !== "operator") {
        throw new Error(
          "This run is advancing automatically; interacting with the engine hands you control.",
        );
      }
      const eligible = [
        "running-codex",
        "running-engine",
        "verifying",
        "awaiting-operator-submission",
      ].includes(job.state);
      if (!eligible) {
        throw new Error(
          `A ${job.state} investigation has no in-flight work to submit.`,
        );
      }
      if (job.pendingEngineFollowUp) {
        throw new Error(
          "The queued engine follow-up must finish before the work can be submitted.",
        );
      }
      if (job.pendingVerificationResume) {
        throw new Error(
          "Queued verification must finish before the work can be submitted.",
        );
      }
      if (
        job.engineWorkspace?.status !== "retained"
        || !job.engineWorkspace.baselineRevision
      ) {
        throw new Error(
          "The workspace has not been registered yet; submission opens once the engine work is underway.",
        );
      }
      const stationId = job.engineWorkspace.stationId;
      const station = assertWorkspaceStationAvailable(
        data.agents,
        organizationId,
        stationId,
      );
      if (!station.capabilities.some((capability) =>
        capability.id === "developer.investigation.submit-current-work")) {
        throw new Error(
          "Upgrade the Device that owns this workspace to enable operator submission.",
        );
      }
      const now = new Date().toISOString();
      const interrupt = (job.state === "running-engine"
        || job.state === "running-codex")
        && Boolean(job.claimedBy);
      job.executionChargedMilliseconds = 0;
      job.executionAccountingAt = job.claimedBy ? now : undefined;
      job.pendingOperatorSubmission = {
        id: `submitwork_${randomUUID()}`,
        requestedBy: actor,
        requestedAt: now,
        stationId,
        idempotencyKey: idempotencyKey ?? `submitwork-auto-${randomUUID()}`,
        ...(interrupt ? { interruptRequestedAt: now } : {}),
      };
      if (job.state === "awaiting-operator-submission") {
        job.state = "queued";
        const incident = data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === organizationId);
        if (incident) {
          incident.state = "open";
          incident.status = "queued";
        }
      }
      job.updatedAt = now;
      job.message = interrupt
        ? "Interrupting the running turn to submit the current work as it stands."
        : "Submission of the current work is queued for the owning station.";
      invalidateJobApprovals(
        data,
        organizationId,
        job.id,
        actor,
        now,
        "Operator submission superseded this approval.",
        "all",
      );
      appendAudit(data, {
        organizationId,
        actor,
        action: "investigation.submit-current-work.request",
        targetType: "job",
        targetId: job.id,
        outcome: "succeeded",
      });
      return { job, stationId, interrupt, existing: false };
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "agents" },
        { collection: "incidents" },
        { collection: "approvals" },
        { collection: "audits" },
      ],
    });
    // A parked run just re-entered the queue pinned to its station; the
    // dispatcher must learn about it without waiting for a poll.
    if (result && !result.interrupt) {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return result;
  }

  async requestWorkspaceCleanup(
    organizationId: string,
    jobId: string,
    actor: string,
  ): Promise<{
    job: InvestigationJob;
    stationId: string;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === organizationId);
      if (!job) return undefined;
      queueWorkspaceCleanup(data, job, actor, this.context.tenantLimits);
      return { job, stationId: job.engineWorkspace!.stationId };
    }, {
      organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "agents" },
        { collection: "approvals" },
        { collection: "commands" },
        { collection: "audits" },
      ],
    });
    if (result) this.context.notifyCommandAvailable({
      organizationId,
      target: { kind: "agent", agentId: result.stationId },
    });
    return result;
  }

  async getWorkspaceJob(
    agent: AgentInventory,
    jobId: string,
  ): Promise<{
    job: InvestigationJob;
    incident: Incident;
  } | undefined> {
    const data = await this.context.read({
      organizationId: agent.organizationId,
      collections: ["jobs", "incidents"],
    });
    const job = data.jobs.find((candidate) =>
      candidate.id === jobId
      && candidate.organizationId === agent.organizationId
      && candidate.engineWorkspace?.stationId === agent.id);
    const incident = job
      ? data.incidents.find((candidate) =>
          candidate.id === job.incidentId
          && candidate.organizationId === agent.organizationId)
      : undefined;
    if (!job || !incident) return undefined;
    return { job, incident: incidentForInvestigation(incident, job) };
  }

  async updateWorkspace(
    agent: AgentInventory,
    jobId: string,
    update: EngineWorkspaceUpdateRequest,
  ): Promise<InvestigationJob | undefined> {
    return this.context.mutate((data) => {
      const job = data.jobs.find((candidate) =>
        candidate.id === jobId
        && candidate.organizationId === agent.organizationId
        && candidate.engineWorkspace?.stationId === agent.id);
      if (!job?.engineWorkspace) return undefined;
      const now = new Date().toISOString();
      job.engineWorkspace = {
        status: update.status,
        stationId: agent.id,
        retainedAt: job.engineWorkspace.retainedAt,
        ...(job.engineWorkspace.baselineRevision
          ? { baselineRevision: job.engineWorkspace.baselineRevision }
          : {}),
        ...(update.status === "retained" ? {} : { removedAt: now }),
        ...(update.detail ? { detail: update.detail } : {}),
      };
      job.updatedAt = now;
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: `investigation.workspace.${update.status}`,
        targetType: "job",
        targetId: job.id,
        reason: update.detail,
        outcome: update.status === "retained" ? "failed" : "succeeded",
      });
      return job;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "jobs" },
        { collection: "audits" },
      ],
    });
  }
}

function assertWorkspaceStationAvailable(
  agents: AgentInventory[],
  organizationId: string,
  stationId: string,
): AgentInventory {
  const station = agents.find((candidate) =>
    candidate.id === stationId
    && candidate.organizationId === organizationId
    && candidate.type === "developer"
    && candidate.status !== "revoked");
  if (!station) {
    throw new Error(
      "The station that owns this engine workspace is no longer available.",
    );
  }
  return station;
}

function commandForAuthoritativeStation(
  command: CommandEnvelope,
  stationId: string,
): CommandEnvelope {
  if (command.target.kind !== "agent") {
    throw new Error("T3 control commands must target an agent station.");
  }
  return {
    ...command,
    target: {
      ...command.target,
      agentId: stationId,
    },
  };
}

function assertT3TurnAvailable(
  job: InvestigationJob,
  agents: AgentInventory[],
  organizationId: string,
): string {
  if (
    job.engineId !== "t3"
    || !job.t3ThreadId
    || !job.engineSessionId
    || !["running-engine", "running-codex"].includes(job.state)
    || !job.claimedBy
    || job.archivedAt
    || job.cancellationRequestedAt
  ) {
    throw new Error("Only an active T3 turn can be controlled.");
  }
  assertWorkspaceStationAvailable(agents, organizationId, job.claimedBy);
  return job.claimedBy;
}

function t3AutomationState(
  job: InvestigationJob,
  mode: T3AutomationState["mode"],
  actor: string,
  at: string,
  reason?: string,
): T3AutomationState {
  return {
    mode,
    requestedBy: actor,
    requestedAt: at,
    ...(reason ? { reason } : {}),
    cursor: Math.max(job.t3EventCursor ?? 0, job.t3Automation?.cursor ?? 0),
    gapDetected: job.t3Automation?.gapDetected ?? false,
    lastSyncedAt: at,
  };
}
