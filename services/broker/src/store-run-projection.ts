import type {
  AgentInventory,
  ApprovalRecord,
  InvestigationJob,
  RunControl,
  RunDetail,
  RunMode,
} from "@faultline/contracts";
import { isTerminalJob } from "./store-data.js";
import { acceptWorkBlockReason } from "./store-run-acceptance.js";

export function activeRunApproval(
  approvals: ApprovalRecord[],
  jobId: string,
  organizationId: string,
): ApprovalRecord | undefined {
  return approvals
    .filter((candidate) =>
      candidate.jobId === jobId
      && candidate.organizationId === organizationId
      && ["pending", "approved"].includes(candidate.status))
    .sort((left, right) => right.requestedAt.localeCompare(left.requestedAt))[0];
}

export function recoverableVerificationCheckpoint(job: InvestigationJob): boolean {
  return job.failureCheckpoint?.stage === "verification"
    && job.failureCheckpoint.recoverableFrom === "verification"
    && job.engineWorkspace?.status === "retained";
}

export function recoverablePostVerification(job: InvestigationJob): boolean {
  return job.engineWorkspace?.status === "retained"
    && Boolean(job.engineWorkspace.baselineRevision)
    && job.verification?.passed === true
    && Boolean(job.manifest)
    && Boolean(job.patchDigest);
}

export function recoverablePipeline(job: InvestigationJob): boolean {
  return (job.engineWorkspace?.status === "retained"
      && Boolean(job.engineWorkspace.baselineRevision)
      && job.providerReferences?.some(reference =>
        reference.kind === "pull-request" || reference.kind === "merge-request"))
    || recoverableVerificationCheckpoint(job)
    || recoverablePostVerification(job)
    || (
      job.engineFailure?.code === "transport-failure"
      && job.engineWorkspace?.status === "retained"
      && Boolean(job.engineWorkspace.baselineRevision)
      && job.t3Sessions?.at(-1)?.status === "completed"
    );
}

export function runMode(job: InvestigationJob): RunMode {
  switch (job.state) {
    case "possible-duplicate":
      return "legacy-duplicate-review";
    case "awaiting-operator-submission":
      return "decision-operator";
    case "awaiting-recurrence-decision":
      return "decision-recurrence";
    case "awaiting-issue-approval":
    case "awaiting-publication-approval":
      return "decision-approval";
    case "checkout-required":
    case "blocked":
      return "blocked";
    case "failed":
      return "failed";
    case "cancelled":
      return recoverablePipeline(job) ? "failed" : "done";
    case "duplicate":
    case "complete":
      return "done";
    case "queued":
    case "claimed":
    case "checking-duplicates":
    case "preparing-worktree":
    case "running-codex":
    case "running-engine":
    case "verifying":
    case "opening-pr":
      return "working";
  }
}

export function runControl(job: InvestigationJob): RunControl {
  return job.control ?? "automatic";
}

export function approvalMatchesJobState(
  approval: ApprovalRecord,
  job: InvestigationJob,
): boolean {
  return approval.type === "issue-publication"
    ? job.state === "awaiting-issue-approval"
    : job.state === "awaiting-publication-approval";
}

export function approvalAvailability(
  approval: ApprovalRecord,
  job: InvestigationJob,
): RunDetail["actions"]["cancel"] {
  if (approval.type === "change-request-publication"
    && job.providerReferences.some((reference) => reference.organizationId === job.organizationId
      && (reference.kind === "pull-request" || reference.kind === "merge-request"))) {
    return { allowed: false, reason: "This investigation already has a review request; creation approval is no longer applicable." };
  }
  if (approval.status !== "pending") {
    return {
      allowed: false,
      reason: `This approval is already ${approval.status}.`,
    };
  }
  if (job.cancellationRequestedAt || isTerminalJob(job.state)) {
    return {
      allowed: false,
      reason: job.cancellationRequestedAt
        ? "The investigation is being cancelled, so this provider action can no longer be approved."
        : `The investigation is ${job.state}, so this provider action is stale.`,
    };
  }
  if (!approvalMatchesJobState(approval, job)) {
    const expected = approval.type === "issue-publication"
      ? "awaiting issue approval"
      : "awaiting change-request publication approval";
    return {
      allowed: false,
      reason:
        `The investigation is ${job.state}; it must be ${expected} before this decision is valid.`,
    };
  }
  return {
    allowed: true,
    reason: approval.type === "issue-publication"
      ? "Authorize Faultline to create the provider issue or work item."
      : "Authorize Faultline to open the pull or merge request. Faultline never merges it.",
  };
}

function workspaceStationFor(
  job: InvestigationJob,
  agents: AgentInventory[],
): AgentInventory | undefined {
  return agents.find((candidate) =>
    candidate.id === job.engineWorkspace?.stationId
    && candidate.organizationId === job.organizationId
    && candidate.type === "developer"
    && candidate.status !== "revoked");
}

function stationHasCapability(
  station: AgentInventory | undefined,
  capabilityId: string,
): boolean {
  return station?.capabilities.some(
    (capability) => capability.id === capabilityId,
  ) === true;
}

export function runActions(
  job: InvestigationJob,
  agents: AgentInventory[] = [],
  approval?: ApprovalRecord,
): RunDetail["actions"] {
  const archived = Boolean(job.archivedAt);
  const t3Paused = job.t3Automation?.mode === "paused";
  const retryable = !archived
    && !t3Paused
    && ["blocked", "cancelled", "duplicate", "failed"].includes(job.state);
  const cancellable = !archived && !isTerminalJob(job.state);
  const workspaceStation = workspaceStationFor(job, agents);
  const revalidationCapable = stationHasCapability(
    workspaceStation,
    "developer.investigation.revalidate",
  );
  const recoverableVerificationState =
    job.state === "failed" || job.state === "cancelled"
    || (job.state === "complete" && job.providerReferences?.some(reference =>
      reference.kind === "pull-request" || reference.kind === "merge-request"));
  const recoverableVerification =
    !archived
    && recoverableVerificationState
    && recoverableVerificationCheckpoint(job)
    && Boolean(job.engineWorkspace?.baselineRevision)
    && !job.pendingEngineFollowUp
    && !job.pendingVerificationResume
    && !job.pendingOperatorSubmission
    && revalidationCapable;
  const recoverablePostVerificationState = recoverablePostVerification(job);
  const recoverablePipelineState = !archived
    && recoverableVerificationState
    && recoverablePipeline(job)
    && !job.pendingEngineFollowUp
    && !job.pendingVerificationResume
    && !job.pendingOperatorSubmission
    && revalidationCapable;
  const revalidationReason = archived
    ? "Restore this investigation before re-running verification."
    : job.pendingVerificationResume
    ? "Verification is already queued on the retained workspace."
    : job.pendingOperatorSubmission
      ? "The queued submission of current work must finish first."
      : job.pendingEngineFollowUp
      ? "The queued Codex follow-up must finish before verification can run."
      : job.state === "complete" && recoverablePipelineState
        ? "Run full verification manually against the retained review branch."
      : !recoverableVerificationState
        ? "Revalidation is available after a verification failure."
        : job.engineWorkspace?.status !== "retained"
          ? "This run has no retained workspace to verify."
          : !workspaceStation
            ? "The station that owns this workspace is unavailable."
            : !revalidationCapable
              && (
                !job.engineWorkspace.baselineRevision
                || job.failureCheckpoint?.recoverableFrom !== "verification"
              )
              ? "This run was created by a Device that predates verification recovery, so its baseline was not recorded and the workspace cannot be revalidated safely."
              : !revalidationCapable
                ? "Upgrade the Device that owns this workspace to enable verification recovery."
                : job.engineFailure?.code === "transport-failure"
                  && job.t3Sessions?.at(-1)?.status === "completed"
                  ? "T3 completed after the stream disconnected. Re-run trusted verification against the retained workspace without another model turn."
                : recoverablePostVerificationState
                  ? "Re-run trusted verification against the retained workspace, then resume provider audit and publication without another model turn."
                : job.failureCheckpoint?.recoverableFrom !== "verification"
                  ? "This failure did not occur at the recoverable verification boundary."
                  : !job.engineWorkspace.baselineRevision
                    ? "This workspace predates retained-baseline recovery."
                    : "Run the trusted verification commands against the retained workspace without starting Codex.";
  const engineTurnActive =
    job.state === "running-codex" || job.state === "running-engine";
  const t3TurnActive = engineTurnActive
    && job.engineId === "t3"
    && Boolean(job.t3ThreadId)
    && Boolean(job.claimedBy)
    && !job.cancellationRequestedAt;
  const followUpBlockReason = archived
    ? "Restore this investigation before sending an engine follow-up."
    : !job.engineSessionId || job.engineWorkspace?.status !== "retained"
      ? "This engine task does not have a retained workspace to resume."
      : job.engineSessionResumable !== true
        ? "The selected engine adapter cannot resume this persistent task."
        : job.pendingEngineFollowUp
          ? "An engine follow-up is already queued."
          : job.pendingVerificationResume
            ? "Verification is already queued for this workspace."
            : job.pendingOperatorSubmission
              ? "Submission of the current work is already queued."
              : job.verificationAttempts?.at(-1)?.status === "running"
                ? "Workspace verification must finish before an engine follow-up can be queued."
                : engineTurnActive
                  ? "The active engine turn must be steered instead of resumed."
                  : !workspaceStation
                    ? "The station that owns this workspace is unavailable."
                    : undefined;
  const submissionCapable = stationHasCapability(
    workspaceStation,
    "developer.investigation.submit-current-work",
  );
  const submitEligibleState = engineTurnActive
    || job.state === "verifying"
    || job.state === "awaiting-operator-submission";
  const submitBlockReason = archived
    ? "Restore this investigation before submitting its work."
    : job.cancellationRequestedAt
      ? "The investigation is being cancelled; its work can no longer be submitted."
      : runControl(job) !== "operator"
      ? "This run is advancing automatically; use explicit T3 pause or stop controls before submitting current work."
      : !submitEligibleState
        ? `A ${job.state} investigation has no in-flight work to submit.`
        : job.pendingOperatorSubmission
          ? "Submission of the current work is already queued."
            : job.pendingEngineFollowUp
            ? "The queued engine follow-up must finish before the work can be submitted."
            : job.pendingVerificationResume
              ? "Queued verification must finish before the work can be submitted."
          : job.engineWorkspace?.status !== "retained"
            || !job.engineWorkspace.baselineRevision
            ? "The workspace has not been registered yet; submission opens once the engine work is underway."
            : !workspaceStation
              ? "The station that owns this workspace is unavailable."
              : !submissionCapable
                ? "Upgrade the Device that owns this workspace to enable operator submission."
                : undefined;
  const recurrenceReady = job.state === "awaiting-recurrence-decision"
    && Boolean(job.recurrenceContext);
  const approvalActions = approval
    ? approvalAvailability(approval, job)
    : {
        allowed: false,
        reason: "No approval is waiting on this run.",
      };
  return {
    cancel: {
      allowed: cancellable && !job.cancellationRequestedAt,
      reason: job.cancellationRequestedAt
        ? "Cancellation has already been requested and is waiting for the assigned station."
        : cancellable
          ? job.state === "queued"
            ? "Cancel this investigation before a station claims it."
            : "Ask the assigned station to stop this investigation safely."
          : `A ${job.state} investigation cannot be cancelled.`,
    },
    retry: {
      allowed: retryable,
      reason: retryable
        ? job.state === "duplicate"
          ? "Investigate anyway and override the previous tracker duplicate match."
          : "Requeue this investigation and repeat the claim-time duplicate gate."
        : `Only blocked, cancelled, duplicate, or failed investigations can be retried; this run is ${job.state}.`,
    },
    revalidate: {
      allowed: recoverablePipelineState,
      reason: revalidationReason,
    },
    cleanup: {
      allowed: !archived && job.state === "queued",
      reason: archived
        ? "Restore this investigation before changing its queue state."
        : job.state === "queued"
        ? "Remove this unclaimed work item while leaving the incident available for review."
        : "Only unclaimed queued work can be removed from the backlog.",
    },
    workspaceCleanup: {
      allowed: isTerminalJob(job.state)
        && job.engineWorkspace?.status === "retained"
        && !job.pendingEngineFollowUp
        && !job.pendingVerificationResume
        && !job.pendingOperatorSubmission,
      reason: !isTerminalJob(job.state)
        ? "The Codex workspace can only be removed after the run finishes."
        : job.pendingEngineFollowUp
          ? "The queued Codex follow-up must finish before removing its workspace."
          : job.pendingVerificationResume
            ? "Queued verification must finish before removing its workspace."
            : job.pendingOperatorSubmission
              ? "The queued submission of current work must finish before removing its workspace."
          : job.engineWorkspace?.status === "retained"
            ? "Remove the retained isolated worktree while preserving the Codex transcript and artifacts."
            : "This run has no retained Codex workspace.",
    },
    archive: {
      allowed: !archived
        && ["complete", "failed", "cancelled", "duplicate"].includes(job.state),
      reason: archived
        ? "This investigation is already archived."
        : ["complete", "failed", "cancelled", "duplicate"].includes(job.state)
          ? "Archive this finished investigation while retaining its history and artifacts."
          : `A ${job.state} investigation cannot be archived.`,
    },
    restore: {
      allowed: archived,
      reason: archived
        ? "Restore this investigation to the active Runs list."
        : "This investigation is not archived.",
    },
    delete: {
      allowed: archived
        && !["retained", "cleanup-pending"].includes(
          job.engineWorkspace?.status ?? "",
        ),
      reason: !archived
        ? "Archive this investigation before permanently deleting it."
        : job.engineWorkspace?.status === "retained"
          ? "Delete the retained Codex workspace before permanently deleting this run."
          : job.engineWorkspace?.status === "cleanup-pending"
            ? "Wait for Codex workspace cleanup to finish before permanently deleting this run."
            : "Permanently delete this archived investigation and queue its stored artifacts for deletion.",
    },
    steer: {
      allowed: !archived
        && engineTurnActive
        && Boolean(job.claimedBy)
        && Boolean(job.engineSessionId)
        && !job.cancellationRequestedAt,
      reason: archived
        ? "Restore this investigation before steering its engine turn."
        : job.cancellationRequestedAt
          ? "The investigation is being cancelled; the engine turn can no longer be steered."
          : engineTurnActive && Boolean(job.claimedBy) && Boolean(job.engineSessionId)
            ? "Fold guidance into the running engine turn without restarting it."
            : "Only an active engine turn can be steered.",
    },
    pauseAfterTurn: {
      allowed: t3TurnActive && job.t3Automation?.mode !== "pause-after-turn" && !t3Paused,
      reason: archived
        ? "Restore this investigation before pausing T3 automation."
        : !t3TurnActive
          ? "Only an active T3 turn can be paused after its current turn."
          : t3Paused
            ? "T3 automation is already paused."
            : job.t3Automation?.mode === "pause-after-turn"
              ? "T3 automation is already set to pause after this turn."
              : "Finish this T3 turn, then hold the run before publication advances.",
    },
    stopNow: {
      allowed: t3TurnActive && !t3Paused,
      reason: archived
        ? "Restore this investigation before stopping T3 automation."
        : !t3TurnActive
          ? "Only an active T3 turn can be stopped now."
          : t3Paused
            ? "T3 automation is already paused."
            : "Interrupt the active T3 turn and hold the run at the verification boundary.",
    },
    resumeAutomation: {
      allowed: !archived
        && t3Paused
        && job.engineId === "t3"
        && Boolean(job.engineSessionId)
        && job.engineSessionResumable === true
        && job.engineWorkspace?.status === "retained"
        && Boolean(workspaceStation),
      reason: archived
        ? "Restore this investigation before resuming T3 automation."
        : !t3Paused
          ? "T3 automation is not explicitly paused."
          : !job.engineSessionId || job.engineWorkspace?.status !== "retained"
            ? "This run has no retained T3 session to resume."
            : !workspaceStation
              ? "The station that owns this T3 workspace is unavailable."
              : t3TurnActive
                ? "Continue the active T3 turn, then run trusted verification when it completes."
                : "Queue a follow-up engine turn on the retained T3 thread, then run trusted verification.",
    },
    followUp: {
      allowed: !followUpBlockReason,
      reason: followUpBlockReason
        ?? "Queue an engine follow-up on the retained T3 task without pausing automation.",
    },
    submitCurrentWork: {
      allowed: !submitBlockReason,
      reason: submitBlockReason
        ?? "Interrupt any running turn, verify the workspace as it stands, and continue toward publication.",
    },
    approve: approvalActions,
    reject: approvalActions,
    // Recurrence decisions are omitted entirely when no decision is
    // waiting, and reopen is omitted when the tracker cannot reopen —
    // the console must never learn about a choice that does not exist.
    ...(recurrenceReady && job.recurrenceContext?.canReopen === true
      ? {
          recurrenceReopen: {
            allowed: !archived,
            reason: archived
              ? "Restore this investigation before deciding its recurrence."
              : "Reopen the matched tracker item and investigate this recurrence under it.",
          },
        }
      : {}),
    ...(recurrenceReady
      ? {
          recurrenceCreateNew: {
            allowed: !archived,
            reason: archived
              ? "Restore this investigation before deciding its recurrence."
              : "Create a new tracker issue for this recurrence and investigate it.",
          },
        }
      : {}),
    acceptVerification: {
      allowed: recoverableVerification,
      reason: recoverableVerification
        ? "Accept the retained workspace's verification evidence and continue toward publication."
        : revalidationReason,
    },
    acceptWork: {
      allowed: !acceptWorkBlockReason(job),
      reason: acceptWorkBlockReason(job)
        ?? "Mark this run complete as it stands; it then only waits for its pull request to merge.",
    },
    setPriority: {
      allowed: !archived && job.state === "queued",
      reason: archived
        ? "Restore this investigation before changing its priority."
        : job.state === "queued"
          ? "Adjust where this investigation sits in the queue."
          : "Priority only affects investigations that are still queued.",
    },
    resolveLegacyDuplicate: {
      allowed: !archived && job.state === "possible-duplicate",
      reason: archived
        ? "Restore this investigation before resolving its duplicate review."
        : job.state === "possible-duplicate"
          ? "Resolve the legacy possible-duplicate review for this run."
          : "This run has no legacy duplicate review to resolve.",
    },
  };
}

export function runPresentation(
  job: InvestigationJob,
  agents: AgentInventory[] = [],
  approval?: ApprovalRecord,
): Pick<RunDetail, "mode" | "control" | "actions" | "pipeline"> {
  const actions = runActions(job, agents, approval);
  const next = actions.resumeAutomation?.allowed ? actions.resumeAutomation
    : actions.approve?.allowed ? actions.approve
    : actions.resolveLegacyDuplicate?.allowed ? actions.resolveLegacyDuplicate
    : actions.recurrenceReopen?.allowed ? actions.recurrenceReopen
    : actions.recurrenceCreateNew?.allowed ? actions.recurrenceCreateNew
    : actions.revalidate.allowed ? actions.revalidate
    : actions.submitCurrentWork?.allowed ? actions.submitCurrentWork
    : actions.acceptWork?.allowed ? actions.acceptWork
    : actions.retry.allowed ? actions.retry : undefined;
  const failureStage = job.failureCheckpoint?.stage ?? (job.engineFailure ? "engine" : undefined);
  const stage = job.state === "failed"
    ? failureStage
      ? `${failureStage === "engine" ? "Engine investigation" : failureStage[0]!.toUpperCase() + failureStage.slice(1).replaceAll("-", " ")} failed`
      : "Failure stage not reported"
    : job.state.replaceAll("-", " ");
  return {
    mode: runMode(job),
    control: runControl(job),
    actions,
    pipeline: {
      stage,
      nextAction: next?.reason ?? (isTerminalJob(job.state)
        ? "No automatic step remains for this run."
        : "Automation is processing this stage; no operator decision is available."),
    },
  };
}
