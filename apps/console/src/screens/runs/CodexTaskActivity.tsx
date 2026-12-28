import type {
  EngineActivityEvent,
  EngineRouteEvent,
  InvestigationJob,
  RunActionAvailability,
  T3SessionReference,
} from "@faultline/contracts";
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  CloudOff,
  LoaderCircle,
  Send,
  ShieldAlert,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { formatDate } from "../../components/ui.js";
import { Tooltip } from "../../components/overlays.js";
import { isT3Run, runEngineLabel } from "../../api.js";
import type { T3SyncConnectionState } from "../../api.js";
import "./engine-turn-details.css";
import { ThreadModelControl } from "./ThreadModelControl.js";
import { useRunActivity } from "./use-run-activity.js";

interface CodexTaskActivityProps {
  run: InvestigationJob;
  loadHistory?: boolean;
  activityRevision?: number;
  sessions?: T3SessionReference[];
  sessionError?: string;
  sessionsBusy?: boolean;
  onLoadMoreSessions?(): Promise<void>;
  steer?: RunActionAvailability;
  followUpAction?: RunActionAvailability;
  syncConnection?: T3SyncConnectionState;
  onSteer(message: string): Promise<void>;
  onFollowUp(message: string): Promise<void>;
}

interface TurnSegment {
  type: "turn";
  id: string;
  occurredAt: string;
  sequence?: number;
  events: EngineActivityEvent[];
}

interface RouteSegment {
  type: "route";
  id: string;
  occurredAt: string;
  sequence?: number;
  event: EngineRouteEvent;
}

interface ActivitySegment {
  type: "activity";
  id: string;
  occurredAt: string;
  sequence?: number;
  event: EngineActivityEvent;
}

type TimelineSegment = TurnSegment | RouteSegment | ActivitySegment;

export function CodexTaskActivity({
  run,
  loadHistory = false,
  activityRevision,
  sessions = run.t3Sessions ?? [],
  sessionError,
  sessionsBusy,
  onLoadMoreSessions,
  steer,
  followUpAction,
  syncConnection,
  onSteer,
  onFollowUp,
}: CodexTaskActivityProps) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const engineLabel = runEngineLabel(run);
  const [selectedThread, setSelectedThread] = useState<{ runId: string; threadId: string }>();
  const latestThreadId = run.t3ThreadId ?? run.engineSessionId
    ?? sessions[0]?.threadId;
  const selectedThreadId = selectedThread?.runId === run.id
    ? selectedThread.threadId : undefined;
  const threadId = selectedThreadId ?? latestThreadId;
  const historical = Boolean(threadId && threadId !== latestThreadId);
  const activity = useRunActivity(run, threadId, loadHistory, activityRevision);
  const threadOptions = [...new Map(sessions.map((session) => [session.threadId, session])).values()]
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  const [optimisticFollowUp, setOptimisticFollowUp] = useState<{
    id: string;
    message: string;
    requestedAt: string;
  }>();
  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptPinnedRef = useRef(true);
  const prependAnchor = useRef<{ height: number; top: number } | undefined>(undefined);
  const timelineRun = useMemo(() => isT3Run(run) && threadId ? {
    ...run,
    ...(historical ? { state: "complete" as const } : {}),
    engineActivity: activity.items.filter((event) =>
      event.threadId === threadId || (!event.threadId && !historical)),
    engineRoutes: run.engineRoutes?.filter((event) =>
      event.engineSessionId === threadId || (!event.engineSessionId && !historical)),
  } : { ...run, engineActivity: activity.items }, [run, threadId, historical, activity.items]);
  const timeline = useMemo(() => buildTimeline(timelineRun), [timelineRun]);
  const latestTurn = [...timeline].reverse().find(
    (segment): segment is TurnSegment => segment.type === "turn",
  );
  const activeEngineTurn = run.state === "running-engine"
    || run.state === "running-codex";
  const latestCompleted = latestTurn
    ? turnCompleted(latestTurn.events, !activeEngineTurn)
    : false;
  // The server's action availability is authoritative when present; the
  // transcript may refine labels, never narrow availability.
  const canSteer = !historical && (steer
    ? steer.allowed
    : activeEngineTurn && Boolean(latestTurn) && !latestCompleted);
  const verificationRunning =
    run.verificationAttempts?.at(-1)?.source === "manual-revalidation"
    && run.verificationAttempts.at(-1)?.status === "running";
  const followUpStates = new Set<InvestigationJob["state"]>([
    "verifying",
    "awaiting-publication-approval",
    "opening-pr",
    "duplicate",
    "possible-duplicate",
    "blocked",
    "cancelled",
    "failed",
    "complete",
  ]);
  const canFollowUp = !historical && (followUpAction
    ? followUpAction.allowed
    : Boolean(
      run.engineSessionId
      && run.engineSessionResumable === true
      && run.engineWorkspace?.status === "retained"
      && !run.pendingEngineFollowUp
      && !run.pendingVerificationResume
      && !verificationRunning
      && latestCompleted
      && followUpStates.has(run.state),
    ));
  const pendingFollowUp = historical ? undefined : run.pendingEngineFollowUp ?? optimisticFollowUp;
  const pendingFollowUpVisible = Boolean(
    pendingFollowUp
    && activity.items.some((event) =>
      event.kind === "user"
      && event.occurredAt >= pendingFollowUp.requestedAt
      && event.summary.trim() === pendingFollowUp.message.trim()),
  );
  useEffect(() => {
    setMessage("");
    setError(undefined);
    setOptimisticFollowUp(undefined);
  }, [run.id, threadId]);
  useLayoutEffect(() => {
    transcriptPinnedRef.current = true;
    prependAnchor.current = undefined;
  }, [run.id, threadId]);
  useEffect(() => {
    if (
      optimisticFollowUp
      && (run.pendingEngineFollowUp || pendingFollowUpVisible)
    ) {
      setOptimisticFollowUp(undefined);
    }
  }, [optimisticFollowUp, pendingFollowUpVisible, run.pendingEngineFollowUp]);
  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript && prependAnchor.current) {
      if (!activity.loadingOlder) {
        transcript.scrollTop = prependAnchor.current.top + transcript.scrollHeight - prependAnchor.current.height;
        prependAnchor.current = undefined;
      }
      return;
    }
    if (!transcript || !transcriptPinnedRef.current) return;
    transcript.scrollTop = transcript.scrollHeight;
  }, [activity.loadingOlder, pendingFollowUp, pendingFollowUpVisible, timeline]);

  const loadOlder = () => {
    const transcript = transcriptRef.current;
    if (!transcript || !activity.hasOlder || activity.loadingOlder || prependAnchor.current) return;
    prependAnchor.current = { height: transcript.scrollHeight, top: transcript.scrollTop };
    transcriptPinnedRef.current = false;
    void activity.loadOlder();
  };

  const send = async () => {
    const value = message.trim();
    if (!value || (!canSteer && !canFollowUp)) return;
    const submittingFollowUp = canFollowUp;
    if (submittingFollowUp) {
      setOptimisticFollowUp({
        id: `optimistic-${Date.now()}`,
        message: value,
        requestedAt: new Date().toISOString(),
      });
    }
    setBusy(true);
    setError(undefined);
    try {
      if (canSteer) await onSteer(value);
      else await onFollowUp(value);
      setMessage("");
    } catch (caught) {
      if (submittingFollowUp) setOptimisticFollowUp(undefined);
      setError(
        caught instanceof Error
          ? caught.message
          : canSteer
            ? `Unable to steer the active ${engineLabel} task`
            : `Unable to resume the ${engineLabel} task`,
      );
    } finally {
      setBusy(false);
    }
  };
  const composerLabel = canSteer
    ? "Steer active task"
    : "Continue conversation";
  const composerPlaceholder = canSteer
    ? `Add context or redirect the active ${engineLabel} turn…`
    : canFollowUp
      ? `Send a follow-up to this ${engineLabel} task…`
      // The server's reason is authoritative when it withheld both
      // actions; the local heuristics only cover legacy payloads.
      : followUpAction?.reason
        ?? steer?.reason
        ?? composerDisabledReason(run);

  return (
    <section className="detail-section codex-task-panel">
      <div className="section-heading">
        <div>
          <h3>{engineLabel} task activity</h3>
          <p className="section-copy">
            {threadId
              ? `Task ${threadId}`
              : `The ${engineLabel} task has not started yet.`}
          </p>
        </div>
        <div className="engine-heading-actions">
          {isT3Run(run) && threadId && !historical && (canFollowUp || canSteer) && <ThreadModelControl run={run} />}
          {run.engineId === "t3" && syncConnection && (
            <T3SyncStatus
              run={run}
              connection={syncConnection}
            />
          )}
          {isT3Run(run) && (threadOptions.length > 1 || onLoadMoreSessions) && (
            <label className="engine-thread-selector">
              <span>Thread</span>
              <select value={threadId} onChange={(event) => setSelectedThread(
                event.target.value === latestThreadId ? undefined : { runId: run.id, threadId: event.target.value },
              )}>
                <option value={latestThreadId}>
                  Latest · {threadOptions.find((session) => session.threadId === latestThreadId)?.modelId ?? engineLabel}
                </option>
                {threadOptions.filter((session) => session.threadId !== latestThreadId).map((session) => (
                  <option key={session.threadId} value={session.threadId}>
                    {session.modelId} · {formatDate(session.startedAt)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {onLoadMoreSessions && (
            <button className="button secondary" disabled={sessionsBusy} onClick={() => void onLoadMoreSessions()}>
              Load more threads
            </button>
          )}
        </div>
        {sessionError && <p className="form-error" role="alert">{sessionError}</p>}
      </div>
      <div
        className="engine-transcript"
        ref={transcriptRef}
        onScroll={(event) => {
          const transcript = event.currentTarget;
          transcriptPinnedRef.current = transcriptAtBottom(transcript);
          if (transcript.scrollTop <= 48) loadOlder();
        }}
      >
        {activity.hasOlder && <button className="button secondary" disabled={activity.loadingOlder} onClick={loadOlder}>
          {activity.loadingOlder ? "Loading earlier events…" : "Load earlier events"}
        </button>}
        {activity.loading && <p className="section-copy" role="status">Loading transcript…</p>}
        {activity.error && <p className="form-error" role="alert">{activity.error} <button className="button secondary" onClick={activity.retryOlder ? loadOlder : activity.retry}>Retry</button></p>}
        {timeline.length || (pendingFollowUp && !pendingFollowUpVisible) ? (
          <ol className="engine-conversation" aria-live="polite">
            {timeline.map((segment) => (
              <TimelineItem
                key={`${segment.type}:${segment.id}`}
                segment={segment}
                run={timelineRun}
                engineLabel={engineLabel}
              />
            ))}
            {pendingFollowUp && !pendingFollowUpVisible && (
              <PendingFollowUp
                key={pendingFollowUp.id}
                message={pendingFollowUp.message}
                requestedAt={pendingFollowUp.requestedAt}
                active={activeEngineTurn}
                engineLabel={engineLabel}
              />
            )}
          </ol>
        ) : !activity.loading && (
          <p className="section-copy">
            {historical
              ? "No messages from this thread remain in the live transcript. Open the thread from Related to view its history."
              : `Live work will appear here as ${engineLabel} plans, runs commands, and changes files.`}
          </p>
        )}
      </div>
      <div className="engine-composer">
        {historical ? <p className="section-copy">Viewing an earlier thread. Select the latest thread to continue.</p> : <>
        <div className="engine-steer">
          <label>
            <span>{composerLabel}</span>
            <textarea
              value={message}
              maxLength={4_000}
              rows={3}
              disabled={(!canSteer && !canFollowUp) || busy}
              placeholder={composerPlaceholder}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (
                  (event.metaKey || event.ctrlKey)
                  && event.key === "Enter"
                ) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
          </label>
          <button
            className="button secondary"
            disabled={
              (!canSteer && !canFollowUp)
              || busy
              || !message.trim()
            }
            onClick={() => void send()}
          >
            <Send size={15} aria-hidden="true" />
            {canSteer
                ? "Send steering"
                : "Send follow-up"}
          </button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        </>}
      </div>
    </section>
  );
}

function T3SyncStatus({
  run,
  connection,
}: {
  run: InvestigationJob;
  connection: T3SyncConnectionState;
}) {
  const sync = run.t3Sync;
  let className = "current";
  let label = sync?.lastSyncedAt
    ? `Current · ${formatDate(sync.lastSyncedAt)}`
    : "T3 connected";
  let icon = <CheckCircle2 size={14} aria-hidden="true" />;
  if (sync?.verificationStale) {
    className = "warning";
    label = "Changes need verification";
    icon = <ShieldAlert size={14} aria-hidden="true" />;
  } else if (sync?.status === "error") {
    className = "warning";
    label = "Sync needs attention";
    icon = <ShieldAlert size={14} aria-hidden="true" />;
  } else if (connection === "offline" || sync?.status === "offline") {
    className = "offline";
    label = "T3 unavailable";
    icon = <CloudOff size={14} aria-hidden="true" />;
  } else if (connection === "connecting" || sync?.status === "syncing") {
    className = "syncing";
    label = "Syncing T3…";
    icon = <LoaderCircle size={14} aria-hidden="true" />;
  }
  const indicator = (
    <span
      className={`t3-sync-status ${className}`}
      role="status"
      tabIndex={sync?.detail ? 0 : undefined}
      aria-label={sync?.detail ? `${label}. ${sync.detail}` : undefined}
    >
      {icon}
      {label}
    </span>
  );
  return sync?.detail
    ? <Tooltip content={sync.detail}>{indicator}</Tooltip>
    : indicator;
}

function PendingFollowUp({
  message,
  requestedAt,
  active,
  engineLabel,
}: {
  message: string;
  requestedAt: string;
  active: boolean;
  engineLabel: string;
}) {
  return (
    <li className="engine-pending-follow-up">
      <span className="engine-activity-kind user">You</span>
      <div>
        <p>{message}</p>
        <span className="engine-pending-state" role="status">
          <LoaderCircle size={14} aria-hidden="true" />
          {active
            ? `${engineLabel} is responding…`
            : "Sending to the retained task…"}
        </span>
        <time>{formatDate(requestedAt)}</time>
      </div>
    </li>
  );
}

export function transcriptAtBottom(
  transcript: Pick<
    HTMLElement,
    "scrollHeight" | "scrollTop" | "clientHeight"
  >,
  threshold = 24,
): boolean {
  return (
    transcript.scrollHeight
    - transcript.scrollTop
    - transcript.clientHeight
  ) <= threshold;
}

function TimelineItem({
  segment,
  run,
  engineLabel,
}: {
  segment: TimelineSegment;
  run: InvestigationJob;
  engineLabel: string;
}) {
  if (segment.type === "route") {
    return <RouteItem event={segment.event} />;
  }
  if (segment.type === "activity") {
    return (
      <li className="engine-loose-event">
        <ol className="engine-activity-list">
          <EngineActivityItem event={segment.event} engineLabel={engineLabel} />
        </ol>
      </li>
    );
  }
  const completed = turnCompleted(
    segment.events,
    run.state !== "running-engine" && run.state !== "running-codex",
  );
  return (
    <li className="engine-turn">
      {completed
        ? <CompletedTurn events={segment.events} engineLabel={engineLabel} />
        : (
            <ActivityList events={segment.events} engineLabel={engineLabel} />
          )}
    </li>
  );
}

function CompletedTurn({
  events,
  engineLabel,
}: {
  events: EngineActivityEvent[];
  engineLabel: string;
}) {
  const completion = [...events].reverse().find((event) =>
    event.kind === "turn");
  const duration = completion?.durationMs ?? inferredDuration(events);
  const finalResponse = [...events].reverse().find((event) =>
    event.kind === "assistant");
  const collapse = finalResponse
    && (!completion?.turnStatus || completion.turnStatus === "completed");
  const details = collapse ? events.filter((event) =>
    event.kind !== "turn"
    && event.kind !== "user"
    && event.kind !== "steer"
    && event.kind !== "warning"
    && event !== finalResponse) : [];
  const hidden = new Set(details);
  const visible = events.filter((event) => event.kind !== "turn" && !hidden.has(event));
  return (
    <>
      {details.length > 0 ? (
        <ol className="engine-activity-list engine-completed-turn-events">
          {events.map((event) => event === details[0] ? (
            <li key="turn-details">
              <details className="engine-turn-details">
                <summary>
                  <ChevronRight size={14} aria-hidden="true" />
                  Turn details · {formatDuration(duration)}
                </summary>
                <ActivityList events={details} engineLabel={engineLabel} />
              </details>
            </li>
          ) : visible.includes(event) ? (
            <EngineActivityItem event={event} key={event.id} engineLabel={engineLabel} />
          ) : null)}
        </ol>
      ) : visible.length > 0 ? (
        <ActivityList events={visible} engineLabel={engineLabel} />
      ) : (
        <p className="engine-empty-turn">No retained activity for this turn.</p>
      )}
      {details.length === 0 && (
        <p className="engine-turn-duration">{formatDuration(duration)}</p>
      )}
    </>
  );
}

function ActivityList({
  events,
  engineLabel,
}: {
  events: EngineActivityEvent[];
  engineLabel: string;
}) {
  const groups: { tools: boolean; events: EngineActivityEvent[] }[] = [];
  for (const event of events) {
    const tools = ["command", "file", "tool"].includes(event.kind);
    const previous = groups.at(-1);
    if (tools && previous?.tools) previous.events.push(event);
    else groups.push({ tools, events: [event] });
  }
  return (
    <ol className="engine-activity-list">
      {groups.map((group) => group.tools ? (
        <li key={group.events[0]!.id}>
          <details className="engine-tool-group">
            <summary>
              <ChevronRight size={14} aria-hidden="true" />
              {group.events.length} tool {group.events.length === 1 ? "call" : "calls"}
            </summary>
            <ol className="engine-activity-list">
              {group.events.map((event) => (
                <EngineActivityItem key={event.id} event={event} engineLabel={engineLabel} />
              ))}
            </ol>
          </details>
        </li>
      ) : (
        <EngineActivityItem key={group.events[0]!.id} event={group.events[0]!} engineLabel={engineLabel} />
      ))}
    </ol>
  );
}

function EngineActivityItem({
  event,
  engineLabel,
}: {
  event: EngineActivityEvent;
  engineLabel: string;
}) {
  const toolEvent = ["command", "file", "tool", "status", "plan"].includes(
    event.kind,
  );
  if (!toolEvent) {
    const label = event.kind === "assistant"
      ? engineLabel
      : event.kind === "user" || event.kind === "steer"
        ? "You"
        : event.kind;
    return (
      <li className={`engine-message-event ${event.kind}`}>
        <span className={`engine-activity-kind ${event.kind}`}>
          {label}
        </span>
        <div>
          {event.kind === "assistant"
            ? (
                <div className="engine-markdown">
                  <ReactMarkdown
                    skipHtml
                    remarkPlugins={[remarkGfm]}
                    components={{
                      a: ({ node: _node, children, ...props }) => (
                        <a {...props} target={props.href?.startsWith("#") ? undefined : "_blank"} rel="noreferrer">
                          {children}
                        </a>
                      ),
                      table: ({ children }) => (
                        <div className="engine-markdown-table" role="region" aria-label="Markdown table" tabIndex={0}>
                          <table>{children}</table>
                        </div>
                      ),
                    }}
                  >
                    {event.summary}
                  </ReactMarkdown>
                </div>
              )
            : <p>{event.summary}</p>}
          <time>{formatDate(event.occurredAt)}</time>
        </div>
      </li>
    );
  }
  const [headline, ...output] = event.summary.split("\n");
  if (output.length === 0) {
    return (
      <li className="engine-tool-event">
        <span className="engine-tool-marker" aria-hidden="true">•</span>
        <span className="engine-tool-kind">{event.kind}</span>
        <span className="engine-tool-summary">{headline}</span>
        <time>{formatDate(event.occurredAt)}</time>
      </li>
    );
  }
  return (
    <li className="engine-tool-event expandable">
      <details>
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          <span className="engine-tool-kind">{event.kind}</span>
          <span className="engine-tool-summary">{headline}</span>
          <time>{formatDate(event.occurredAt)}</time>
        </summary>
        <pre>{output.join("\n")}</pre>
      </details>
    </li>
  );
}

function RouteItem({ event }: { event: EngineRouteEvent }) {
  const handoff = event.kind === "handoff";
  return (
    <li className="engine-route-event">
      <span className="run-event-icon"><Bot size={14} /></span>
      <span>
        <strong>
          {handoff ? "Handoff" : "Selected"} ·{" "}
          {event.selection.adapterId} / {event.selection.modelId}
        </strong>
        <small>
          {event.handoffReason
            ? `${event.handoffReason.replaceAll("-", " ")} · `
            : ""}
          {event.selection.reason}
        </small>
        <time>{formatDate(event.occurredAt)}</time>
      </span>
    </li>
  );
}

export function buildTimeline(run: InvestigationJob): TimelineSegment[] {
  const turns = new Map<string, TurnSegment>();
  const loose: EngineActivityEvent[] = [];
  for (const event of (run.engineActivity ?? []).filter((candidate) =>
    !legacyRawT3Event(run, candidate)
    && candidate.summary.trim().toLowerCase() !== "tool updated")) {
    if (!event.turnId) {
      loose.push(event);
      continue;
    }
    const existing = turns.get(event.turnId);
    if (existing) {
      existing.events.push(event);
      if (event.occurredAt < existing.occurredAt) {
        existing.occurredAt = event.occurredAt;
      }
      if (event.sequence !== undefined
        && (existing.sequence === undefined || event.sequence < existing.sequence)) {
        existing.sequence = event.sequence;
      }
    } else {
      turns.set(event.turnId, {
        type: "turn",
        id: event.turnId,
        occurredAt: event.occurredAt,
        ...(event.sequence !== undefined ? { sequence: event.sequence } : {}),
        events: [event],
      });
    }
  }
  for (const event of loose) {
    const target = [...turns.values()]
      .filter((turn) => event.threadId && turn.events.some((candidate) =>
        candidate.threadId === event.threadId))
      .map((turn) => ({
        turn,
        next: turn.events
          .filter((candidate) => atOrAfter(candidate, event))
          .sort(compareTimelinePosition)[0],
      }))
      .filter((candidate) => Boolean(candidate.next))
      .sort((left, right) => compareTimelinePosition(left.next!, right.next!))[0]
      ?.turn;
    if (target) {
      target.events.unshift(event);
      if (event.occurredAt < target.occurredAt) target.occurredAt = event.occurredAt;
      if (event.sequence !== undefined
        && (target.sequence === undefined || event.sequence < target.sequence)) {
        target.sequence = event.sequence;
      }
    }
  }
  const attached = new Set(
    [...turns.values()].flatMap((turn) => turn.events.map((event) => event.id)),
  );
  const segments: TimelineSegment[] = [
    ...turns.values(),
    ...loose
      .filter((event) => !attached.has(event.id))
      .map((event): ActivitySegment => ({
        type: "activity",
        id: event.id,
        occurredAt: event.occurredAt,
        ...(event.sequence !== undefined ? { sequence: event.sequence } : {}),
        event,
      })),
    ...(run.engineRoutes ?? []).map((event): RouteSegment => ({
      type: "route",
      id: event.eventId,
      occurredAt: event.occurredAt,
      event,
    })),
  ];
  for (const turn of turns.values()) {
    turn.events.sort(compareTimelinePosition);
  }
  // Older stations projected only the last streaming chunk. The completed
  // session summary can restore that message without changing stored events.
  const latest = [...turns.values()].sort(compareTimelinePosition).at(-1);
  const assistant = latest?.events.findLast((event) => event.kind === "assistant");
  const summary = run.engineSummary;
  const session = run.t3Sessions?.find((candidate) => candidate.active
    && candidate.threadId === assistant?.threadId
    && candidate.threadId === (run.t3ThreadId ?? run.engineSessionId));
  if (isT3Run(run) && assistant?.summary.trim() && latest && summary
    && session?.status === "completed" && session.endedAt
    && assistant.occurredAt <= session.endedAt
    && run.state !== "running-engine" && run.state !== "running-codex"
    && !run.pendingEngineFollowUp && !run.t3Sync?.verificationStale
    && latest.events.some((event) => event.kind === "turn" && event.turnStatus === "completed")
    && summary.length > assistant.summary.length
    && summary.trimEnd().endsWith(assistant.summary.trim())) {
    latest.events = latest.events.map((event) => event === assistant
      ? { ...event, summary }
      : event);
  }
  return segments.sort(compareTimelinePosition);
}

function atOrAfter(
  candidate: { occurredAt: string; sequence?: number },
  event: { occurredAt: string; sequence?: number },
): boolean {
  if (candidate.sequence !== undefined && event.sequence !== undefined) {
    return candidate.sequence >= event.sequence;
  }
  return candidate.occurredAt >= event.occurredAt;
}

function compareTimelinePosition(
  left: { occurredAt: string; sequence?: number },
  right: { occurredAt: string; sequence?: number },
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    return left.sequence - right.sequence;
  }
  return left.occurredAt.localeCompare(right.occurredAt);
}

function legacyRawT3Event(
  run: InvestigationJob,
  event: EngineActivityEvent,
): boolean {
  return run.engineId === "t3"
    && /^thread\.[a-z][a-z.-]*$/i.test(event.summary.trim());
}

function turnCompleted(
  events: EngineActivityEvent[],
  allowLegacyInference: boolean,
): boolean {
  return events.some((event) =>
    event.kind === "turn" && Boolean(event.turnStatus))
    || (
      allowLegacyInference
      && events.some((event) => event.kind === "assistant")
    );
}

function inferredDuration(events: EngineActivityEvent[]): number {
  const timestamps = events
    .map((event) => Date.parse(event.occurredAt))
    .filter(Number.isFinite);
  return timestamps.length > 1
    ? Math.max(...timestamps) - Math.min(...timestamps)
    : 0;
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000));
  if (seconds < 60) return `Worked for ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) {
    return `Worked for ${minutes}m${remainder ? ` ${remainder}s` : ""}`;
  }
  const hours = Math.floor(minutes / 60);
  const minuteRemainder = minutes % 60;
  return `Worked for ${hours}h${minuteRemainder ? ` ${minuteRemainder}m` : ""}`;
}

function composerDisabledReason(run: InvestigationJob): string {
  if (run.pendingVerificationResume) {
    return "Verification is queued for the retained workspace.";
  }
  if (
    run.verificationAttempts?.at(-1)?.source === "manual-revalidation"
    && run.verificationAttempts.at(-1)?.status === "running"
  ) {
    return "The retained workspace is being verified.";
  }
  if (run.pendingEngineFollowUp) {
    return "Your follow-up is queued for the owning developer station.";
  }
  if (run.engineWorkspace?.status === "cleanup-pending") {
    return "The retained workspace is being removed.";
  }
  if (
    run.engineWorkspace?.status === "removed"
    || run.engineWorkspace?.status === "missing"
  ) {
    const label = runEngineLabel(run).toLowerCase();
    return `The original ${label} workspace is no longer available.`;
  }
  if (run.engineSessionId && run.engineWorkspace?.status !== "retained") {
    return "This task does not have a retained workspace.";
  }
  if (run.engineSessionId && run.engineSessionResumable !== true) {
    return "The selected engine adapter cannot resume this task.";
  }
  return "Follow-up is available after the engine turn completes.";
}
