import { summarizePrBabysitting } from "@faultline/contracts";
import type { RunDetail, RunMode } from "@faultline/contracts";
import {
  Archive,
  Bot,
  Check,
  ExternalLink,
  MoreHorizontal,
  MessageSquare,
  Pause,
  Play,
  RotateCw,
  Send,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { PrBabysittingControl } from "../../components/PrBabysittingControl.js";
import { Dialog } from "../../components/Dialog.js";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge } from "../../components/ui.js";
import { runEngineLabel } from "../../api.js";
import { RunAssignmentLine } from "./RunAssignment.js";

export interface RunBannerProps {
  detail: RunDetail;
  onCancel(): void;
  onApprovalDecision(value: "approved" | "rejected"): void;
  onSubmitCurrentWork(idempotencyKey?: string): Promise<void>;
  onPauseAfterTurn(): Promise<void>;
  onStopNow(): Promise<void>;
  onResumeAutomation(): Promise<void>;
  onRevalidate(): Promise<void>;
  onAcceptVerification(): void;
  onAcceptWork(): Promise<void>;
  onAskCodex(): Promise<void>;
  onAddressReviews(): Promise<void>;
  onPrBabysitting?(enabled: boolean): Promise<void>;
  onRestart(): void;
  onWorkspaceCleanup(): void;
  onArchive(): void;
  onDelete(): void;
  onCleanup(): void;
  onRecurrenceDecision?(decision: "reopen" | "new-issue"): void;
  onRefresh?(): Promise<void>;
}

const MODE_COPY: Record<RunMode, { title: string; tone: string }> = {
  "working": { title: "Working", tone: "info" },
  "decision-operator": {
    title: "Waiting for an operator. Automatic submission is paused",
    tone: "warning",
  },
  "decision-recurrence": {
    title: "This failure matches a closed tracker item",
    tone: "warning",
  },
  "decision-approval": { title: "Approval needed", tone: "warning" },
  "blocked": { title: "Blocked", tone: "warning" },
  "failed": { title: "Failed", tone: "danger" },
  "done": { title: "Done", tone: "success" },
  "legacy-duplicate-review": {
    title: "Possible duplicate needs review",
    tone: "warning",
  },
};

/**
 * The one banner. It is the only surface that renders run-mutating
 * actions, it renders only actions the server sent, and it shows at most
 * one primary button per mode.
 */
export function RunBanner({
  detail,
  onCancel,
  onApprovalDecision,
  onSubmitCurrentWork,
  onPauseAfterTurn,
  onStopNow,
  onResumeAutomation,
  onRevalidate,
  onAcceptVerification,
  onAcceptWork,
  onAskCodex,
  onAddressReviews,
  onPrBabysitting,
  onRestart,
  onWorkspaceCleanup,
  onArchive,
  onDelete,
  onCleanup,
  onRecurrenceDecision,
  onRefresh,
}: RunBannerProps) {
  const { job, actions, approval } = detail;
  const mode: RunMode = detail.mode ?? "working";
  const control = detail.control ?? "automatic";
  const engineLabel = runEngineLabel(job);
  const resumesPipeline = job.verification?.passed === true;
  const controlExplanation = control === "operator"
    ? "This run is under operator control; it will not submit work automatically."
    : `This run advances automatically until you pause ${engineLabel} automation.`;
  const [busy, setBusy] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false);
  const [acceptConfirmOpen, setAcceptConfirmOpen] = useState(false);
  const [submitKey, setSubmitKey] = useState<string>();
  const copy = MODE_COPY[mode];
  const outcome = job.state === "complete" ? completedRunOutcome(job) : copy.title;
  const publishedReview = job.providerReferences.find((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  const engineTurnActive = job.state === "running-codex"
    || job.state === "running-engine";
  const babysitting = job.prBabysitting;
  const babysittingPhase = babysitting && {
    watching: "Checking reviews", repairing: "Addressing reviews", requesting: "Requesting review",
    waiting: "Waiting for review", off: "Off", clean: "Complete", attention: "Needs attention",
  }[babysitting.phase];
  const runAsync = async (name: string, operation: () => Promise<void>) => {
    if (busy) return;
    setBusy(name);
    setActionError(undefined);
    try {
      await operation();
    } catch (caught) {
      setActionError(
        caught instanceof Error ? caught.message : "The action failed.",
      );
    } finally {
      setBusy(undefined);
    }
  };
  const submitPending = Boolean(job.pendingOperatorSubmission);
  const overflow: Array<{
    key: string;
    label: string;
    danger?: boolean;
    onSelect(): void;
  }> = [];
  if (actions.cancel.allowed) {
    overflow.push({
      key: "cancel",
      label: "Cancel run",
      danger: true,
      onSelect: onCancel,
    });
  }
  if (actions.cleanup.allowed) {
    overflow.push({
      key: "cleanup",
      label: "Remove from queue",
      onSelect: onCleanup,
    });
  }
  if (actions.retry.allowed && mode !== "blocked") {
    overflow.push({
      key: "restart",
      label: "Restart investigation (repeats duplicate search and engine work)",
      onSelect: onRestart,
    });
  }
  if (actions.workspaceCleanup.allowed) {
    overflow.push({
      key: "workspaceCleanup",
      label: "Delete workspace",
      danger: true,
      onSelect: onWorkspaceCleanup,
    });
  }
  if (actions.archive.allowed) {
    overflow.push({ key: "archive", label: "Archive run", onSelect: onArchive });
  }
  if (actions.restore.allowed) {
    overflow.push({
      key: "restore",
      label: "Restore run",
      onSelect: onArchive,
    });
    if (actions.delete.allowed) {
      overflow.push({
        key: "delete",
        label: "Delete run permanently",
        danger: true,
        onSelect: onDelete,
      });
    }
  }
  return (
    <section
      className={`run-banner ${copy.tone}`}
      aria-live="polite"
      data-mode={mode}
    >
      <div className="run-banner-heading">
        <StateBadge state={job.archivedAt ? "archived" : job.state} />
        <h2>{publishedReview
          ? <a className="run-pr-status-link" href={publishedReview.url} target="_blank" rel="noreferrer">
            PR #{publishedReview.externalId} <ExternalLink size={14} aria-hidden="true" />
          </a>
          : outcome}</h2>
        <Tooltip content={controlExplanation} placement="top">
          <span
            className={`run-control-pill ${control}`}
            tabIndex={0}
            aria-label={controlExplanation}
          >
            <Bot size={13} aria-hidden="true" />
            {control === "operator" ? "Operator controlled" : "Automatic"}
          </span>
        </Tooltip>
      </div>
      <RunAssignmentLine detail={detail} />
      {detail.pipeline && <p className="run-banner-message"><strong>Stage: {detail.pipeline.stage}</strong> · {detail.pipeline.nextAction}</p>}
      {job.state === "complete" && <p className="section-copy">Deployment and recovery have not been confirmed by this run.</p>}
      {!engineTurnActive && job.message && (
        <p className="run-banner-message">{job.message}</p>
      )}
      {babysitting && (
        <Tooltip content={babysitting.message} placement="top">
          <p className="run-banner-message" tabIndex={0} aria-label={`PR babysitting: ${babysittingPhase}. ${babysitting.message}`}>
            <strong>PR babysitting: {babysittingPhase}</strong>
          </p>
        </Tooltip>
      )}
      {actionError && (
        <p className="form-error" role="alert">{actionError}</p>
      )}
      <div className="run-banner-actions">
        {job.providerReferences.filter((reference) =>
          reference.kind === "pull-request" || reference.kind === "merge-request").map((reference) => (
          <a className="button secondary" href={reference.url} target="_blank" rel="noreferrer"
            key={`${reference.adapterId}:${reference.kind}:${reference.externalId}`}>
            <ExternalLink size={16} aria-hidden="true" />
            Open {reference.kind === "pull-request" ? "PR" : "merge request"} #{reference.externalId}
          </a>
        ))}
        {mode !== "failed" && publishedReview && actions.revalidate.allowed && (
          <button className="button secondary" disabled={Boolean(busy)}
            onClick={() => void runAsync("revalidate", onRevalidate)}>
            <ShieldCheck size={16} aria-hidden="true" />
            Run verification
          </button>
        )}
        {job.providerReferences.some((reference) =>
          (reference.kind === "pull-request" || reference.kind === "merge-request")
          && reference.status.toUpperCase() === "OPEN") && actions.followUp && (
          <Tooltip content={actions.followUp.allowed
            ? "Merge the source branch and address automated PR reviews in the existing thread."
            : actions.followUp.reason} placement="top">
            <button
              className="button secondary"
              disabled={Boolean(busy) || !actions.followUp.allowed}
              onClick={() => void runAsync("address-reviews", onAddressReviews)}
            >
              <MessageSquare size={16} aria-hidden="true" />
              Address Reviews
            </button>
          </Tooltip>
        )}
        {onPrBabysitting && <PrBabysittingControl summary={summarizePrBabysitting(job)}
          onChange={onPrBabysitting} disabled={Boolean(busy)} canEnable={actions.followUp?.allowed === true} />}
        {actions.pauseAfterTurn?.allowed && (
          <Tooltip content={actions.pauseAfterTurn.reason} placement="top">
            <button
              className="button secondary"
              disabled={Boolean(busy)}
              onClick={() => void runAsync("pause-after-turn", onPauseAfterTurn)}
            >
              <Pause size={16} aria-hidden="true" />
              {busy === "pause-after-turn" ? "Pausing…" : "Pause after turn"}
            </button>
          </Tooltip>
        )}
        {actions.stopNow?.allowed && (
          <Tooltip content={actions.stopNow.reason} placement="top">
            <button
              className="button danger"
              disabled={Boolean(busy)}
              onClick={() => void runAsync("stop-now", onStopNow)}
            >
              <Square size={16} aria-hidden="true" />
              Stop now
            </button>
          </Tooltip>
        )}
        {actions.resumeAutomation?.allowed && (
          <Tooltip content={actions.resumeAutomation.reason} placement="top">
            <button
              className="button primary"
              disabled={Boolean(busy)}
              onClick={() => void runAsync("resume-automation", onResumeAutomation)}
            >
              <Play size={16} aria-hidden="true" />
              Resume automation
            </button>
          </Tooltip>
        )}
        {actions.acceptWork?.allowed && (
          <Tooltip content={actions.acceptWork.reason} placement="top">
            <button
              className={`button ${mode === "failed" || mode === "blocked" ? "primary" : "secondary"}`}
              disabled={Boolean(busy)}
              onClick={() => setAcceptConfirmOpen(true)}
            >
              <Check size={16} aria-hidden="true" />
              Accept current work
            </button>
          </Tooltip>
        )}
        {actions.submitCurrentWork
          || (mode !== "done" && submitPending) ? (
          <SubmitCurrentWork
            allowed={actions.submitCurrentWork?.allowed === true}
            reason={actions.submitCurrentWork?.reason}
            pending={submitPending}
            busy={busy === "submit"}
            onClick={() => {
              setSubmitConfirmOpen(true);
              // A fresh key per dialog invocation: retries of this
              // confirmation reuse it, a new invocation gets a new one.
              setSubmitKey(crypto.randomUUID());
              void onRefresh?.();
            }}
          />
        ) : null}
        {mode === "decision-approval"
          && approval?.status === "pending"
          && actions.approve
          && actions.reject && (
          <>
            <button
              className="button primary"
              disabled={Boolean(busy) || actions.approve?.allowed !== true}
              onClick={() => onApprovalDecision("approved")}
            >
              <Check size={16} aria-hidden="true" />
              Approve
            </button>
            <button
              className="button danger"
              disabled={Boolean(busy) || actions.reject?.allowed !== true}
              onClick={() => onApprovalDecision("rejected")}
            >
              <X size={16} aria-hidden="true" />
              Reject
            </button>
            <Link
              className="button secondary"
              to={`/approvals?approval=${encodeURIComponent(approval.id)}`}
            >
              Details
            </Link>
          </>
        )}
        {mode === "failed" && (
          <>
            {actions.revalidate.allowed && (
              <button
                className="button primary"
                disabled={Boolean(busy)}
                onClick={() => void runAsync("revalidate", onRevalidate)}
              >
                <RotateCw size={16} aria-hidden="true" />
                {resumesPipeline ? "Resume pipeline" : "Re-run verification"}
              </button>
            )}
            {job.pendingVerificationResume && (
              <button className="button primary" disabled>
                Verification queued
              </button>
            )}
            {actions.acceptVerification?.allowed && (
              <button
                className="button secondary"
                disabled={Boolean(busy)}
                onClick={onAcceptVerification}
              >
                <ShieldCheck size={16} aria-hidden="true" />
                Accept and continue
              </button>
            )}
            {actions.followUp?.allowed && (
              <button
                className="button secondary"
                disabled={Boolean(busy)}
                onClick={() => void runAsync("ask-codex", onAskCodex)}
              >
                <Bot size={16} aria-hidden="true" />
                {`Ask ${engineLabel} to fix`}
              </button>
            )}
            {!actions.revalidate.allowed
              && !job.pendingVerificationResume
              && (
                <Tooltip content={actions.revalidate.reason} placement="top">
                  <span className="run-banner-reason">
                    {actions.revalidate.reason}
                  </span>
                </Tooltip>
              )}
          </>
        )}
        {mode === "decision-recurrence" && detail.recurrence && (
          <>
            <a
              className="run-banner-reference"
              href={detail.recurrence.reference.url}
              target="_blank"
              rel="noreferrer"
            >
              {detail.recurrence.reference.title
                ?? `${detail.recurrence.reference.adapterId} ${detail.recurrence.reference.externalId}`}
            </a>
            {actions.recurrenceReopen && (
              <button
                className="button primary"
                disabled={Boolean(busy) || !actions.recurrenceReopen.allowed}
                onClick={() => onRecurrenceDecision?.("reopen")}
              >
                Reopen and investigate
              </button>
            )}
            {actions.recurrenceCreateNew && (
              <button
                className={`button ${actions.recurrenceReopen ? "secondary" : "primary"}`}
                disabled={Boolean(busy)
                  || !actions.recurrenceCreateNew.allowed}
                onClick={() => onRecurrenceDecision?.("new-issue")}
              >
                Create new issue and investigate
              </button>
            )}
          </>
        )}
        {mode === "blocked" && actions.retry.allowed && (
          <button
            className="button primary"
            disabled={Boolean(busy)}
            onClick={onRestart}
          >
            <RotateCw size={16} aria-hidden="true" />
            Restart investigation
          </button>
        )}
        {overflow.length > 0 && (
          <details className="run-banner-overflow">
            <summary
              className="button secondary"
              aria-label="More run actions"
            >
              <MoreHorizontal size={16} aria-hidden="true" />
              More
            </summary>
            <div className="run-banner-overflow-menu">
              {overflow.map((entry) => (
                <button
                  key={entry.key}
                  className={entry.danger ? "danger" : ""}
                  disabled={Boolean(busy)}
                  onClick={(event) => {
                    (event.currentTarget.closest("details") as
                      | HTMLDetailsElement
                      | null)?.removeAttribute("open");
                    entry.onSelect();
                  }}
                >
                  {entry.danger && <Square size={13} aria-hidden="true" />}
                  {entry.key === "workspaceCleanup" && (
                    <Trash2 size={13} aria-hidden="true" />
                  )}
                  {(entry.key === "archive" || entry.key === "restore") && (
                    <Archive size={13} aria-hidden="true" />
                  )}
                  {entry.label}
                </button>
              ))}
            </div>
          </details>
        )}
      </div>
      <Dialog
        open={acceptConfirmOpen}
        title="Accept the current work?"
        description={publishedReview
          ? `The run is marked complete as it stands. Nothing else runs; Faultline only waits for ${publishedReview.kind === "pull-request" ? "PR" : "merge request"} #${publishedReview.externalId} to merge.`
          : "The run is marked complete as it stands."}
        onClose={() => setAcceptConfirmOpen(false)}
      >
        <div className="dialog-actions">
          <button
            className="button secondary"
            disabled={busy === "accept"}
            onClick={() => setAcceptConfirmOpen(false)}
          >
            Keep working
          </button>
          <button
            className="button primary"
            disabled={busy === "accept"}
            onClick={() => void runAsync("accept", async () => {
              try {
                await onAcceptWork();
              } finally {
                setAcceptConfirmOpen(false);
              }
            })}
          >
            <Check size={16} aria-hidden="true" />
            Accept current work
          </button>
        </div>
      </Dialog>
      <Dialog
        open={submitConfirmOpen}
        title="Submit the current work?"
        description={engineTurnActive
          ? `A ${engineLabel} turn is still running; submitting now interrupts it and uses the workspace as it is.`
          : "The workspace will be verified exactly as it stands and continue toward publication."}
        onClose={() => setSubmitConfirmOpen(false)}
      >
        <div className="dialog-actions">
          <button
            className="button secondary"
            disabled={busy === "submit"}
            onClick={() => setSubmitConfirmOpen(false)}
          >
            Keep working
          </button>
          <button
            className="button primary"
            disabled={busy === "submit"}
            onClick={() => void runAsync("submit", async () => {
              try {
                await onSubmitCurrentWork(submitKey);
              } finally {
                // Win or lose the race, the dialog closes and exactly
                // one status message shows in the banner.
                setSubmitConfirmOpen(false);
              }
            })}
          >
            <Send size={16} aria-hidden="true" />
            Submit current work
          </button>
        </div>
      </Dialog>
    </section>
  );
}

function SubmitCurrentWork({
  allowed,
  reason,
  pending,
  busy,
  onClick,
}: {
  allowed: boolean;
  reason?: string;
  pending: boolean;
  busy: boolean;
  onClick(): void;
}) {
  if (pending) {
    return (
      <button className="button primary" disabled>
        Submission queued
      </button>
    );
  }
  const button = (
    <button
      className="button primary"
      disabled={!allowed || busy}
      onClick={onClick}
    >
      <Send size={16} aria-hidden="true" />
      Submit current work
    </button>
  );
  if (!allowed && reason) {
    return (
      <Tooltip content={reason} placement="top">
        <span className="verification-action">{button}</span>
      </Tooltip>
    );
  }
  return button;
}

export function completedRunOutcome(job: RunDetail["job"]): string {
  if (job.message?.startsWith("Dry-run complete:")) return "Dry-run complete";
  const changes = job.providerReferences.filter((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  if (changes.length) {
    if (changes.every((reference) => reference.status.toUpperCase() === "MERGED")) return "PR merged";
    if (changes.some((reference) => reference.status.toUpperCase() === "CLOSED")) return "PR closed without merge. Follow-up required";
    return "PR opened. Awaiting merge";
  }
  if (job.providerReferences.some((reference) => reference.kind === "issue")) return "Run complete. Tracker issue recorded";
  return "Run complete";
}
