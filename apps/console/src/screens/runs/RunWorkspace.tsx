import {
  ADDRESS_REVIEWS_PROMPT,
  VERIFICATION_REPAIR_FOLLOW_UP,
  incidentRepositorySlug,
  outputTail,
  verificationRepairFollowUp,
  type InvestigationJob,
  type ProviderObjectReference,
  type RunDetail,
  type T3SessionReference,
} from "@faultline/contracts";
import {
  Bot,
  Check,
  ExternalLink,
  RotateCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Dialog } from "../../components/Dialog.js";
import {
  isT3Run,
  openT3Sync,
  runEngineLabel,
  type T3SyncConnectionState,
} from "../../api.js";
import {
  EmptyState,
  formatDate,
  ListSkeleton,
  StateBadge,
} from "../../components/ui.js";
import { CodexTaskActivity } from "./CodexTaskActivity.js";
import { RunBanner } from "./RunBanner.js";
import { RunCostDetails } from "../../components/CostEstimate.js";
import { RunChanges } from "./RunChanges.js";
import { useT3Sessions } from "./use-t3-sessions.js";

export type RunWorkspaceTab =
  | "overview"
  | "codex"
  | "changes"
  | "verification"
  | "related";

// Shared with the MCP server so both surfaces build the same repair prompt.
export { VERIFICATION_REPAIR_FOLLOW_UP, verificationRepairFollowUp };

export async function requestVerificationRepair(
  run: InvestigationJob,
  onFollowUp: (message: string) => Promise<void>,
  onTab: (tab: RunWorkspaceTab) => void,
): Promise<void> {
  await onFollowUp(verificationRepairFollowUp(run));
  onTab("codex");
}

interface RunWorkspaceProps {
  detail?: RunDetail;
  activityRevision?: number;
  error?: string;
  loading: boolean;
  activeTab: RunWorkspaceTab;
  modelComparison?: ReactNode;
  onAction(type: "cancel" | "retry"): void;
  onApprovalDecision(value: "approved" | "rejected"): void;
  onCleanup(): void;
  onDuplicateDecision(
    decision: "novel" | "duplicate" | "reopen" | "new-issue",
    reference?: ProviderObjectReference,
  ): void;
  onPriority(priority?: number): Promise<void>;
  onSteer(message: string): Promise<void>;
  onFollowUp(message: string): Promise<void>;
  onPrBabysitting?(enabled: boolean): Promise<void>;
  onRevalidate(): Promise<void>;
  onAcceptVerification(): Promise<void>;
  onAcceptWork?(): Promise<void>;
  onSubmitCurrentWork(idempotencyKey?: string): Promise<void>;
  onPauseAfterTurn?(): Promise<void>;
  onStopNow?(): Promise<void>;
  onResumeAutomation?(): Promise<void>;
  onRefreshDetail?(): Promise<void>;
  onWorkspaceCleanup(): void;
  onArchive(): void;
  onDelete(): void;
  onTab(tab: RunWorkspaceTab): void;
  onRetryLoad(): void;
}

export function RunWorkspace({
  detail,
  activityRevision,
  error,
  loading,
  activeTab,
  modelComparison,
  onAction,
  onApprovalDecision,
  onCleanup,
  onDuplicateDecision,
  onPriority,
  onSteer,
  onFollowUp,
  onPrBabysitting,
  onRevalidate,
  onAcceptVerification,
  onAcceptWork,
  onSubmitCurrentWork,
  onPauseAfterTurn,
  onStopNow,
  onResumeAutomation,
  onRefreshDetail,
  onWorkspaceCleanup,
  onArchive,
  onDelete,
  onTab,
  onRetryLoad,
}: RunWorkspaceProps) {
  const run = detail?.job;
  const incident = detail?.incident;
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideError, setOverrideError] = useState<string>();
  const [viewers, setViewers] = useState<Array<{ actor: string; expiresAt: string }>>([]);
  const [presenceNow, setPresenceNow] = useState(Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setPresenceNow(Date.now()), 5_000);
    return () => window.clearInterval(interval);
  }, []);
  const t3Sessions = useT3Sessions(run, activeTab === "codex" || activeTab === "related");
  const [t3SyncConnection, setT3SyncConnection] =
    useState<T3SyncConnectionState>("connecting");
  useEffect(() => {
    setViewers([]);
    if (activeTab !== "codex" || !run || !shouldSyncT3Run(run)) return;
    let current = true;
    const close = openT3Sync(run.id, (state) => {
      if (current) {
        setT3SyncConnection(state);
        if (state !== "connected") setViewers([]);
      }
    }, (next) => { if (current) setViewers(next); });
    return () => {
      current = false;
      close();
    };
  }, [
    activeTab,
    run?.archivedAt,
    run?.engineId,
    run?.engineSessionId,
    run?.engineWorkspace?.status,
    run?.id,
    run?.state,
    run?.t3ThreadId,
  ]);
  const acceptVerification = async () => {
    setOverrideBusy(true);
    setOverrideError(undefined);
    try {
      await onAcceptVerification();
      setOverrideOpen(false);
    } catch (caught) {
      setOverrideError(
        caught instanceof Error
          ? caught.message
          : "Verification could not be accepted.",
      );
    } finally {
      setOverrideBusy(false);
    }
  };
  return (
    <div className="run-workspace">
      {loading && !detail ? (
        <ListSkeleton />
      ) : error && !detail ? (
        <EmptyState
          error
          title="Run unavailable"
          detail={error}
          onRetry={onRetryLoad}
        />
      ) : detail && run && incident ? (
        <>
          {error && <p className="form-error" role="alert">Refresh failed. Showing the last loaded run. {error}</p>}
          <RunBanner
            detail={detail}
            onCancel={() => onAction("cancel")}
            onApprovalDecision={onApprovalDecision}
            onSubmitCurrentWork={onSubmitCurrentWork}
            onPauseAfterTurn={onPauseAfterTurn ?? (async () => undefined)}
            onStopNow={onStopNow ?? (async () => undefined)}
            onResumeAutomation={onResumeAutomation ?? (async () => undefined)}
            onRevalidate={onRevalidate}
            onAcceptVerification={() => setOverrideOpen(true)}
            onAcceptWork={onAcceptWork ?? (async () => undefined)}
            onAskCodex={() => requestVerificationRepair(
              run,
              onFollowUp,
              onTab,
            )}
            onAddressReviews={async () => {
              await onFollowUp(ADDRESS_REVIEWS_PROMPT);
              onTab("codex");
            }}
            onPrBabysitting={onPrBabysitting}
            onRestart={() => onAction("retry")}
            onWorkspaceCleanup={onWorkspaceCleanup}
            onArchive={onArchive}
            onDelete={onDelete}
            onCleanup={onCleanup}
            onRecurrenceDecision={(decision) =>
              onDuplicateDecision(decision, detail.recurrence?.reference)}
            onRefresh={onRefreshDetail}
          />
          {viewers.some((viewer) => Date.parse(viewer.expiresAt) > presenceNow) && <p className="section-copy" aria-label="Hub viewers">Viewing in Hub: {viewers.filter((viewer) => Date.parse(viewer.expiresAt) > presenceNow).map((viewer) => viewer.actor).join(", ")}</p>}
          {detail.mode === "legacy-duplicate-review"
            && detail.actions.resolveLegacyDuplicate?.allowed === true && (
            <DuplicateReview
              run={run}
              onDecision={onDuplicateDecision}
            />
          )}
          <nav
            className="run-tabs"
            aria-label="Run sections"
            role="tablist"
          >
            {([
              ["overview", "Overview"],
              ["codex", "T3"],
              ["changes", "Changes"],
              ["verification", "Verification"],
              ["related", "Related"],
            ] as const).map(([tab, label]) => (
              <button
                key={tab}
                className={activeTab === tab ? "active" : ""}
                aria-selected={activeTab === tab}
                role="tab"
                onClick={() => onTab(tab)}
              >
                {tab === "codex" ? runEngineLabel(run) : label}
              </button>
            ))}
          </nav>
          <section
            className="run-tab-panel"
            role="tabpanel"
            aria-live="polite"
          >
            {activeTab === "overview" && (
              <div className="run-overview-layout">
                <div className="run-overview-main">
                  <section className="run-summary-panel">
                    <RunProgress detail={detail} />
                    {run.cancellationRequestedAt
                      && !run.cancellationCompletedAt && (
                      <div className="callout warning">
                        <p>
                          {run.cancellationAcceptedAt
                            ? "The assigned station accepted cancellation and is stopping the active operation."
                            : detail.actions.cancel.reason}
                        </p>
                      </div>
                    )}
                  </section>
                  {modelComparison}
                </div>
                <section className="detail-section run-detail-panel">
                  <h3>Run details</h3>
                  <RunMetadata detail={detail} />
                  <RunCostDetails cost={run.cost} followUps={run.followUps} />
                </section>
                {detail.actions.setPriority?.allowed && (
                  <PriorityEditor run={run} onPriority={onPriority} />
                )}
              </div>
            )}
            {activeTab === "codex" && (
                <CodexTaskActivity
                  run={run}
                  loadHistory
                  activityRevision={activityRevision}
                  sessions={t3Sessions.sessions}
                  sessionError={t3Sessions.error}
                  onLoadMoreSessions={t3Sessions.nextCursor ? t3Sessions.onLoadMore : undefined}
                  sessionsBusy={t3Sessions.busy}
                  steer={detail.actions.steer}
                  followUpAction={detail.actions.followUp}
                  syncConnection={shouldSyncT3Run(run)
                    ? t3SyncConnection
                    : undefined}
                  onSteer={onSteer}
                  onFollowUp={onFollowUp}
                />
            )}
            {activeTab === "related" && (
                <T3SessionLineage
                  {...t3Sessions}
                  endpoint={run.t3Environment?.endpoint}
                />
            )}
            {activeTab === "changes" && (
              <RunChanges run={run} />
            )}
            {activeTab === "verification" && (
              <div className="run-tab-grid">
                <VerificationSummary
                  run={run}
                  action={detail.actions.revalidate}
                />
                <ProviderAuditSummary run={run} />
              </div>
            )}
          </section>
        </>
      ) : null}
      <Dialog
        open={overrideOpen}
        title="Continue without station verification?"
        description="Faultline will record an operator override and continue orchestration without rerunning or requiring configured verification commands. Model-reported verification remains in the transcript."
        onClose={() => setOverrideOpen(false)}
      >
        {overrideError && (
          <div className="callout warning" role="alert">
            <p>{overrideError}</p>
          </div>
        )}
        <div className="dialog-actions">
          <button
            className="button secondary"
            disabled={overrideBusy}
            onClick={() => setOverrideOpen(false)}
          >
            Keep verification blocked
          </button>
          <button
            className="button danger"
            disabled={overrideBusy}
            onClick={() => void acceptVerification()}
          >
            <ShieldCheck size={16} aria-hidden="true" />
            Accept and continue
          </button>
        </div>
      </Dialog>
    </div>
  );
}

export function shouldSyncT3Run(run: InvestigationJob): boolean {
  return isT3Run(run)
    && Boolean(run.t3ThreadId && run.engineSessionId)
    && !run.archivedAt
    && run.engineWorkspace?.status === "retained"
    && [
      "duplicate",
      "possible-duplicate",
      "blocked",
      "cancelled",
      "failed",
      "complete",
    ].includes(run.state);
}

function DuplicateReview({
  run,
  onDecision,
}: {
  run: InvestigationJob;
  onDecision(
    decision: "novel" | "duplicate" | "reopen" | "new-issue",
    reference?: ProviderObjectReference,
  ): void;
}) {
  return (
    <section className="detail-section">
      <h3>Possible tracker matches</h3>
      <p className="section-copy">
        Claim-time search stopped before any engine spend. Review the candidates
        to release or end this run.
      </p>
      <div className="provider-list">
        {run.duplicateCandidates.map((candidate) => {
          const resolvedGitHubIssue =
            candidate.adapterId === "github"
            && candidate.kind === "issue"
            && candidate.status.toUpperCase() === "CLOSED";
          return (
            <div
              className="provider-row"
              key={`${candidate.adapterId}:${candidate.externalId}`}
            >
            <span>
              <strong>
                {candidate.title
                  || `${candidate.adapterId} ${candidate.externalId}`}
              </strong>
              <small>{candidate.status} · {candidate.kind}</small>
            </span>
            <a
              className="icon-button"
              href={candidate.url}
              target="_blank"
              rel="noreferrer"
              aria-label="Open candidate"
            >
              <ExternalLink size={15} />
            </a>
              {resolvedGitHubIssue ? (
                <>
                  <button
                    className="button secondary"
                    onClick={() => onDecision("reopen", candidate)}
                  >
                    Reopen and investigate
                  </button>
                  <button
                    className="button primary"
                    onClick={() => onDecision("new-issue", candidate)}
                  >
                    Investigate with new issue
                  </button>
                </>
              ) : (
                <button
                  className="button secondary"
                  onClick={() => onDecision("duplicate", candidate)}
                >
                  This is it
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button
        className="button primary"
        onClick={() => onDecision("novel")}
      >
        None match — investigate
      </button>
    </section>
  );
}

export function T3SessionLineage(props: {
  sessions: T3SessionReference[];
  nextCursor?: string;
  busy: boolean;
  error?: string;
  endpoint?: string;
  onLoadMore(): Promise<void>;
}) {
  return (
    <section className="detail-section" aria-label="T3 session lineage">
      <div className="section-heading">
        <div>
          <h3>Related T3 sessions</h3>
        </div>
      </div>
      {props.error && <p className="callout error">{props.error}</p>}
      {!props.sessions.length ? <p className="section-copy">{props.busy ? "" : "No T3 sessions are linked to this run."}</p> : <div className="run-lineage-table-scroll" tabIndex={0} aria-label="Scrollable T3 session lineage table">
        <table>
          <thead>
            <tr>
              <th>Session</th>
              <th>Environment / project</th>
              <th>Provider / account</th>
              <th>Model / reasoning</th>
              <th>Route / runtime</th>
              <th>Status</th>
              <th>Cursor / archive</th>
              <th>Command ledger</th>
              <th>Worktree</th>
              <th>Started</th>
              <th>Ended</th>
            </tr>
          </thead>
          <tbody>
            {props.sessions.map((session) => (
              <tr key={session.sessionId}>
                <td>
                  <a href={t3SessionHref(session.t3Url, session.threadId, props.endpoint)} target="_blank" rel="noreferrer">
                    {session.threadId} · {t3DestinationLabel(session.t3Url ?? props.endpoint)}
                  </a>
                  <div className="muted">{session.active ? "active" : "prior"}</div>
                </td>
                <td>{session.environmentId} / {session.projectId}</td>
                <td>{session.adapterId} / {session.accountId}</td>
                <td>{session.modelId} / {session.reasoningEffort ?? "default"}</td>
                <td>
                  <div>{session.routeSelectionId}</div>
                  <div className="muted">
                    {session.runtimeMode ?? "runtime default"} / {session.interactionMode ?? "interaction default"}
                  </div>
                  {session.modelOptions?.length ? (
                    <div className="muted">{session.modelOptions.map((option) => `${option.id}=${String(option.value)}`).join(", ")}</div>
                  ) : null}
                </td>
                <td>{session.status}</td>
                <td>
                  <div>{session.cursor} · {session.cursorState}</div>
                  <div className="muted">
                    {session.gapDetected ? "gap detected" : "continuous"} · {session.archiveComplete ? "archive complete" : "archive incomplete"}
                  </div>
                  {session.snapshotResetFromCursor !== undefined && (
                    <div className="muted">
                      reset from {session.snapshotResetFromCursor}
                      {session.snapshotResetAt ? ` at ${formatDate(session.snapshotResetAt)}` : ""}
                      {session.snapshotResetReason ? ` · ${session.snapshotResetReason}` : ""}
                    </div>
                  )}
                </td>
                <td>
                  {session.commandLedger?.length ? session.commandLedger.map((entry) => (
                    <div key={entry.commandId} className="muted">
                      {entry.commandId} · {entry.type} · {entry.actor ?? "faultline"}
                      {entry.receiptSequence !== undefined ? ` · seq ${entry.receiptSequence}` : ""}
                    </div>
                  )) : "No recorded commands"}
                </td>
                <td>{session.worktreePath}</td>
                <td>{formatDate(session.startedAt)}</td>
                <td>{session.endedAt ? formatDate(session.endedAt) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
      {props.nextCursor && (
        <button type="button" className="button secondary" onClick={() => void props.onLoadMore()} disabled={props.busy}>
          Load more sessions
        </button>
      )}
    </section>
  );
}

function RunMetadata({ detail }: { detail: RunDetail }) {
  const { assignedStation, incident, job, queue } = detail;
  const [copyState, setCopyState] = useState<string>();
  const repository = job.repositorySlug ?? incidentRepositorySlug(incident);
  const stationId = assignedStation?.stationId ?? job.claimedBy;
  return (
    <dl className="metadata">
      <div><dt>Incident</dt><dd><Link to={`/incidents/${encodeURIComponent(incident.id)}?section=investigation&run=${encodeURIComponent(job.id)}`}>{incident.title}</Link></dd></div>
      <div><dt>Repository</dt><dd>{repository ? <Link to={`/repositories/${repository.split("/").map(encodeURIComponent).join("/")}`}>{repository}</Link> : "Unmapped"}</dd></div>
      <div><dt>Service</dt><dd>{incident.error.service}</dd></div>
      <div><dt>Created</dt><dd>{formatDate(job.createdAt)}</dd></div>
      <div><dt>Updated</dt><dd>{formatDate(job.updatedAt)}</dd></div>
      {job.archivedAt && (
        <div>
          <dt>Archived</dt>
          <dd>{formatDate(job.archivedAt)} · {job.archivedBy}</dd>
        </div>
      )}
      <div>
        <dt>Queue position</dt>
        <dd>{queue ? `${queue.position} of ${queue.total}` : "Not queued"}</dd>
      </div>
      <div>
        <dt>Assigned station</dt>
        <dd>{stationId ? <Link to={`/devices?endpoint=${encodeURIComponent(stationId)}`}>{assignedStation?.label ?? stationId}</Link> : "Waiting"}</dd>
      </div>
      <div><dt>Claim attempt</dt><dd>{job.attempts || "Not claimed"}</dd></div>
      <div><dt>Promotion</dt><dd>{job.promotionReason ?? "Manual / legacy"}</dd></div>
      <div>
        <dt>Priority</dt>
        <dd>
          {job.priority
            ? `${job.priority.manual !== undefined ? `Manual ${job.priority.manual} · ` : ""}${job.priority.computed} computed`
            : "Legacy queue item"}
        </dd>
      </div>
      <div>
        <dt>{job.t3ThreadId ? "T3 session" : "Engine session"}</dt>
        <dd>{job.t3ThreadId ?? job.engineSessionId ?? job.codexThreadId ?? "Not started"}
          {job.t3ThreadId && <button className="button secondary" onClick={() => { void navigator.clipboard.writeText(job.t3ThreadId!).then(() => setCopyState("Thread ID copied")).catch(() => setCopyState("Copy failed. Select the thread ID to copy it.")); }}>Copy thread ID</button>}
          {copyState && <span role="status">{copyState}</span>}
        </dd>
      </div>
      {job.t3Environment && (
        <div>
          <dt>T3 environment</dt>
          <dd>
            <a href={job.t3Environment.endpoint} target="_blank" rel="noreferrer">
              {job.t3Environment.environmentId} · {t3DestinationLabel(job.t3Environment.endpoint)}
            </a>
            {job.t3Environment.serverVersion
              ? ` · ${job.t3Environment.serverVersion}`
              : ""}
          </dd>
        </div>
      )}
      {job.t3Project && (
        <div><dt>T3 project</dt><dd>{job.t3Project.projectId}</dd></div>
      )}
      {job.t3Automation && (
        <div>
          <dt>T3 automation</dt>
          <dd>{job.t3Automation.mode} · cursor {job.t3Automation.cursor}</dd>
        </div>
      )}
    </dl>
  );
}

function t3SessionHref(
  endpoint: string | undefined,
  threadId: string,
  fallbackEndpoint?: string,
): string | undefined {
  const base = endpoint ?? fallbackEndpoint;
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol)) return undefined;
    return `${base.replace(/\/$/, "")}/threads/${encodeURIComponent(threadId)}`;
  } catch { return undefined; }
}

export function t3DestinationLabel(endpoint?: string): string {
  if (!endpoint) return "Link unavailable";
  try {
    const hostname = new URL(endpoint).hostname;
    return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.")
      ? "Local T3 on the owning device"
      : "Configured T3 endpoint";
  } catch { return "Link unavailable"; }
}

function PriorityEditor({
  run,
  onPriority,
}: {
  run: InvestigationJob;
  onPriority(priority?: number): Promise<void>;
}) {
  const [value, setValue] = useState(
    run.priority?.manual === undefined ? "" : String(run.priority.manual),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setValue(
      run.priority?.manual === undefined ? "" : String(run.priority.manual),
    );
  }, [run.id, run.priority?.manual]);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onPriority(value ? Number(value) : undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Priority update failed");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="detail-section">
      <h3>Manual priority</h3>
      <div className="run-priority-editor">
        <label>
          <span className="sr-only">Manual run priority</span>
          <input
            type="number"
            min="1"
            max="100"
            value={value}
            placeholder="Computed"
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        <button
          className="button secondary"
          disabled={busy || (
            value !== ""
            && (!Number.isInteger(Number(value))
              || Number(value) < 1
              || Number(value) > 100)
          )}
          onClick={() => void save()}
        >
          Apply
        </button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  );
}

function RunProgress({ detail }: { detail: RunDetail }) {
  const { assignedStation, job, stationReadiness } = detail;
  const engineTurnActive = job.state === "running-codex"
    || job.state === "running-engine";
  return (
    <section className="detail-section run-progress">
      <h3>Assignment and progress</h3>
      {!engineTurnActive && (
        <div className="callout">
          <Bot size={17} />
          <p>{job.message ?? "This run has not produced an agent message yet."}</p>
        </div>
      )}
      {assignedStation ? (
        <dl className="metadata compact">
          <div><dt>Station</dt><dd>{assignedStation.label}</dd></div>
          <div><dt>Connection</dt><dd>{assignedStation.connectionState ?? "Unknown"}</dd></div>
          <div><dt>Health</dt><dd>{assignedStation.healthState ?? "Unknown"}</dd></div>
          <div>
            <dt>Capacity</dt>
            <dd>
              {assignedStation.activeInvestigations !== undefined
                ? `${assignedStation.activeInvestigations} active${assignedStation.maximumConcurrent ? ` / ${assignedStation.maximumConcurrent} max` : ""}`
                : "Not reported"}
            </dd>
          </div>
          <div><dt>Lease</dt><dd>{job.leaseExpiresAt ? formatDate(job.leaseExpiresAt) : "Released"}</dd></div>
          <div><dt>Observed</dt><dd>{assignedStation.observedAt ? formatDate(assignedStation.observedAt) : "Not reported"}</dd></div>
        </dl>
      ) : job.state === "queued" ? (
        <div className="station-readiness">
          <h4>Eligible developer stations</h4>
          {stationReadiness.length === 0 ? (
            <p>No Developer station is configured for this repository.</p>
          ) : (
            <div className="station-readiness-list">
              {stationReadiness.map((station) => (
                <article key={station.stationId}>
                  <span>
                    <strong>{station.label}</strong>
                    <small>{station.reason}</small>
                  </span>
                  <StateBadge state={station.eligible ? "eligible" : "waiting"} />
                </article>
              ))}
            </div>
          )}
        </div>
      ) : (
        <p className="section-copy">
          This run is not currently assigned to a station.
        </p>
      )}
    </section>
  );
}

function VerificationSummary({
  run,
  action,
}: {
  run: InvestigationJob;
  action: RunDetail["actions"]["revalidate"];
}) {
  const verification = run.verification;
  const latestAttempt = run.verificationAttempts?.at(-1);
  const queued = Boolean(
    run.pendingVerificationResume && latestAttempt?.status === "queued",
  );
  const running =
    ["manual-revalidation", "operator-override", "operator-submission"]
      .includes(latestAttempt?.source ?? "")
    && latestAttempt?.status === "running";
  const showRecovery = action.allowed
    || queued
    || running
    || run.verification?.passed === false;
  return (
    <section className="detail-section">
      <h3>Independent verification</h3>
      {showRecovery && (
        <div className="callout warning verification-recovery">
          <RotateCw size={17} aria-hidden="true" />
          <div>
            <strong>
              {running
                ? "Verification running"
                : queued
                  ? "Verification queued"
                  : action.allowed
                    ? "Workspace retained"
                    : "Verification recovery unavailable"}
            </strong>
            <p>
              {running
                ? "The owning developer station is running trusted verification without starting another engine turn."
                : queued
                  ? "The owning developer station will verify the retained workspace without starting another engine turn."
                  : action.allowed
                    ? "Repair the retained workspace on its owning developer machine, then use the banner above to re-run the trusted verification commands. This does not start a new engine turn."
                    : action.reason}
            </p>
          </div>
        </div>
      )}
      {!verification ? (
        <p className="section-copy">The station has not reported verification.</p>
      ) : (
        <>
          <div className={`callout ${verification.passed ? "success" : "warning"}`}>
            {verification.passed ? <Check size={17} /> : <X size={17} />}
            <p><strong>{verification.tier.replaceAll("-", " ")}</strong> · {verification.summary}</p>
          </div>
          {!verification.commandResults.length && <p className="section-copy">Command output was not reported.</p>}
          <div className="run-check-list">
            {verification.commandResults.map((result, index) => (
              <div className="run-check-row" key={`${result.startedAt}-${index}`}>
                <StateBadge state={result.passed ? "passed" : "failed"} />
                <span>
                  <code>{result.command.join(" ")}</code>
                  <small>
                    {formatDate(result.completedAt)}
                    {result.failure ? ` · ${result.failure}` : ""}
                  </small>
                  <details>
                    <summary>Command output</summary>
                    <strong>stdout</strong>
                    <pre className="changes-diff-summary" tabIndex={0}>{result.stdout === undefined ? "Output not captured" : outputTail(result.stdout)}</pre>
                    <strong>stderr</strong>
                    <pre className="changes-diff-summary" tabIndex={0}>{result.stderr === undefined ? "Output not captured" : outputTail(result.stderr)}</pre>
                  </details>
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function ProviderAuditSummary({ run }: { run: InvestigationJob }) {
  return (
    <section className="detail-section">
      <h3>Provider-write audit</h3>
      {!run.providerAudits?.length ? (
        <p className="section-copy">No provider-write audit has been reported.</p>
      ) : (
        <div className="run-check-list">
          {run.providerAudits.map((audit, index) => (
            <div className="run-check-row" key={`${audit.checkedAt}-${index}`}>
              <StateBadge state={audit.passed ? "passed" : "failed"} />
              <span>
                <strong>Audit {index + 1}</strong>
                <small>
                  {audit.unexplainedCommits.length} unexplained commits ·{" "}
                  {audit.unexplainedReferences.length} unexplained provider objects
                  {" "}· {formatDate(audit.checkedAt)}
                </small>
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
