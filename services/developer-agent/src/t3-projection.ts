import type { T3SessionReference } from "@faultline/contracts";

/**
 * T3 orchestration protocol 2 thread state. Faultline keeps one projection
 * per watched thread: the HTTP snapshot seeds it and each streamed domain
 * event replaces the full record it carries, so reading state never needs
 * another request. Field names follow T3's `packages/contracts` V2 schemas.
 */

export interface T3ModelOption {
  id: string;
  value: string | boolean;
}

export interface T3ModelSelection {
  instanceId?: string;
  model?: string;
  options?: T3ModelOption[];
}

export type T3RunStatus =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

export interface T3AppThread {
  id: string;
  projectId: string;
  title?: string;
  modelSelection?: T3ModelSelection;
  runtimeMode?: T3SessionReference["runtimeMode"];
  interactionMode?: T3SessionReference["interactionMode"];
  branch?: string | null;
  worktreePath?: string | null;
  settledOverride?: "settled" | "active" | null;
  settledAt?: string | null;
  archivedAt?: string | null;
  titleRegeneration?: unknown;
  [key: string]: unknown;
}

export interface T3Run {
  id: string;
  threadId?: string;
  ordinal?: number;
  userMessageId?: string;
  status: T3RunStatus | string;
  requestedAt?: string;
  startedAt?: string | null;
  completedAt?: string | null;
  modelSelection?: T3ModelSelection;
  [key: string]: unknown;
}

export interface T3Message {
  id: string;
  threadId?: string;
  runId?: string | null;
  role: "user" | "assistant" | "system" | string;
  text?: string;
  attachments?: unknown[];
  streaming?: boolean;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface T3TurnTokenUsage {
  usageStatus?: "complete" | "partial" | "unavailable" | string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
  hasSubagents?: boolean;
  [key: string]: unknown;
}

export interface T3ProviderTurn {
  id: string;
  status: string;
  runAttemptId?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  turnTokenUsage?: T3TurnTokenUsage;
  [key: string]: unknown;
}

export interface T3RuntimeRequest {
  id: string;
  kind?: string;
  status: string;
  responseCapability?: { type?: string } | null;
  [key: string]: unknown;
}

export interface T3ProviderSession {
  id: string;
  status?: string;
  lastError?: string | null;
  [key: string]: unknown;
}

export interface T3TurnItem {
  id: string;
  type: string;
  runId?: string | null;
  status?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface T3RunAttempt {
  id: string;
  runId: string;
  [key: string]: unknown;
}

export interface T3ThreadProjection {
  thread: T3AppThread;
  runs: T3Run[];
  attempts: T3RunAttempt[];
  messages: T3Message[];
  providerTurns: T3ProviderTurn[];
  providerSessions: T3ProviderSession[];
  runtimeRequests: T3RuntimeRequest[];
  turnItems: T3TurnItem[];
  [key: string]: unknown;
}

export interface T3DomainEvent {
  id?: string;
  threadId?: string;
  runId?: string;
  type: string;
  occurredAt?: string;
  payload: unknown;
  [key: string]: unknown;
}

const BLOCKING_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);
/** Runs that are working or about to; a held queued run waits for the user. */
const WORKING_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
/** Runs `run.interrupt` can stop. Waiting runs only drain a checkpoint. */
const INTERRUPTIBLE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);

const COLLECTIONS: Record<string, keyof T3ThreadProjection> = {
  "run.created": "runs",
  "run.updated": "runs",
  "run-attempt.created": "attempts",
  "run-attempt.updated": "attempts",
  "message.updated": "messages",
  "provider-turn.updated": "providerTurns",
  "provider-session.attached": "providerSessions",
  "provider-session.updated": "providerSessions",
  "runtime-request.updated": "runtimeRequests",
  "turn-item.updated": "turnItems",
};

/** Normalizes a projection T3 returned or streamed. */
export function t3Projection(value: unknown, threadId?: string): T3ThreadProjection | undefined {
  const projection = record(value);
  const thread = record(projection?.thread);
  if (!projection || !thread || typeof thread.id !== "string" || !thread.id) return undefined;
  if (threadId && thread.id !== threadId) return undefined;
  return {
    ...projection,
    thread: thread as T3AppThread,
    runs: records(projection.runs) as T3Run[],
    attempts: records(projection.attempts) as T3RunAttempt[],
    messages: records(projection.messages) as T3Message[],
    providerTurns: records(projection.providerTurns) as T3ProviderTurn[],
    providerSessions: records(projection.providerSessions) as T3ProviderSession[],
    runtimeRequests: records(projection.runtimeRequests) as T3RuntimeRequest[],
    turnItems: records(projection.turnItems) as T3TurnItem[],
  };
}

/**
 * Applies one domain event. Every V2 event carries the whole record it
 * changed, so an upsert by id is exact. Unknown types change nothing.
 */
export function applyT3Event(
  projection: T3ThreadProjection,
  event: T3DomainEvent,
): T3ThreadProjection {
  const payload = record(event.payload);
  if (!payload) return projection;
  if (event.type.startsWith("thread.")) {
    if (typeof payload.id === "string" && payload.id === projection.thread.id) {
      return { ...projection, thread: payload as T3AppThread };
    }
    return projection;
  }
  if (event.type === "provider-session.detached") {
    const sessionId = payload.providerSessionId;
    return {
      ...projection,
      providerSessions: projection.providerSessions.filter((session) => session.id !== sessionId),
    };
  }
  const collection = COLLECTIONS[event.type];
  if (!collection || typeof payload.id !== "string") return projection;
  const current = projection[collection] as Array<{ id: string }>;
  const index = current.findIndex((item) => item.id === payload.id);
  const next = index < 0
    ? [...current, payload as { id: string }]
    : current.map((item, position) => position === index ? payload as { id: string } : item);
  return { ...projection, [collection]: next };
}

export function isBlockingRun(run: T3Run): boolean {
  return BLOCKING_RUN_STATUSES.has(run.status);
}

export function isTerminalRun(run: T3Run | undefined): boolean {
  return Boolean(run && TERMINAL_RUN_STATUSES.has(run.status));
}

/** The newest run by ordinal, then request time. */
export function latestRun(projection: T3ThreadProjection): T3Run | undefined {
  return [...projection.runs].sort(compareRuns).at(-1);
}

/** The newest run that has left the queue: the outcome of the thread's work. */
export function latestExecutedRun(projection: T3ThreadProjection): T3Run | undefined {
  return [...projection.runs].sort(compareRuns).filter((run) => run.status !== "queued").at(-1);
}

/** The run T3 started for a dispatched user message. */
export function runForMessage(
  projection: T3ThreadProjection,
  messageId: string,
): T3Run | undefined {
  const byMessage = projection.runs.find((run) => run.userMessageId === messageId);
  if (byMessage) return byMessage;
  const runId = projection.messages.find((message) => message.id === messageId)?.runId;
  return runId ? projection.runs.find((run) => run.id === runId) : undefined;
}

/** Whether T3 itself created the run: a notification, task result, or restart continuation. */
export function isAutomaticRun(projection: T3ThreadProjection, run: T3Run): boolean {
  if (typeof run.restartContinuationOfRunId === "string") return true;
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return message?.notification !== undefined || message?.delegatedCompletion !== undefined;
}

/** Whether Faultline sent the message that started the run. */
export function isFaultlineRun(run: T3Run): boolean {
  return typeof run.userMessageId === "string" && run.userMessageId.startsWith("faultline_message_");
}

/**
 * Queued runs T3 holds until someone resumes the queue, which it does after
 * a stop, a provider failure, or a restart. They never start on their own,
 * yet T3 refuses to settle while one exists unless T3 created it.
 */
export function heldQueuedRuns(projection: T3ThreadProjection): T3Run[] {
  return projection.runs.filter((run) =>
    run.status === "queued" && run.queueHeld === true && !isAutomaticRun(projection, run));
}

/**
 * The run Faultline may stop: the given run when it is still working,
 * otherwise the newest working run Faultline or T3 started. An operator's
 * own run is never stopped on Faultline's behalf.
 */
export function stoppableRun(
  projection: T3ThreadProjection,
  preferredRunId?: string,
): T3Run | undefined {
  const preferred = projection.runs.find((run) => run.id === preferredRunId);
  if (preferred && (preferred.status === "queued" || INTERRUPTIBLE_RUN_STATUSES.has(preferred.status))) {
    return preferred;
  }
  return [...projection.runs]
    .sort(compareRuns)
    .reverse()
    .find((run) => INTERRUPTIBLE_RUN_STATUSES.has(run.status)
      && (isFaultlineRun(run) || isAutomaticRun(projection, run)));
}

/**
 * Whether T3 still has work on the thread: a run that is working or will
 * start from the queue, or a runtime request that blocks settlement. This
 * mirrors T3's own settle rule, except that a held queue is not waited on.
 */
export function t3ThreadBusy(projection: T3ThreadProjection): boolean {
  return projection.runs.some((run) =>
    WORKING_RUN_STATUSES.has(run.status) || (run.status === "queued" && run.queueHeld !== true))
    || projection.runtimeRequests.some((request) => request.status === "pending"
      && (request.kind !== "user_input" || request.responseCapability?.type !== "message"));
}

/** A run T3 cancelled because the server stopped while it was working. */
export function isRestartCancelled(projection: T3ThreadProjection, run: T3Run | undefined): boolean {
  return run?.status === "cancelled"
    && typeof run.startedAt === "string"
    && !hasInterruptRequest(projection, run.id);
}

export function hasInterruptRequest(projection: T3ThreadProjection, runId: string): boolean {
  return projection.turnItems.some((item) => item.runId === runId && item.type === "run_interrupt_request");
}

/** The failure that ended a run: its last error item that is not a retry in progress. */
export function finalRunFailure(
  projection: T3ThreadProjection,
  runId: string,
): { class?: string; message?: string; retryable?: boolean | null } | undefined {
  const errors = projection.turnItems
    .filter((item) => item.type === "error" && item.runId === runId)
    .sort((left, right) => (Number(left.ordinal ?? 0) - Number(right.ordinal ?? 0))
      || String(left.updatedAt ?? "").localeCompare(String(right.updatedAt ?? "")));
  const final = errors.filter((item) => item.retry == null).at(-1) ?? errors.at(-1);
  return record(final?.failure) as { class?: string; message?: string; retryable?: boolean | null } | undefined;
}

export function t3ThreadSettled(projection: T3ThreadProjection): boolean {
  return projection.thread.settledOverride === "settled" && Boolean(projection.thread.settledAt);
}

/** The text of the newest finished assistant message. */
export function lastAssistantText(projection: T3ThreadProjection | undefined): string {
  const assistant = [...(projection?.messages ?? [])]
    .filter((message) => message.role === "assistant" && message.streaming !== true)
    .sort(compareMessages)
    .at(-1);
  return typeof assistant?.text === "string" ? assistant.text.trim() : "";
}

/** The failure that ended a run, then any provider session error, for a report. */
export function runFailureTexts(projection: T3ThreadProjection, runId: string | undefined): string[] {
  const texts: string[] = [];
  const final = runId ? finalRunFailure(projection, runId)?.message?.trim() : undefined;
  if (final) texts.push(final);
  for (const session of projection.providerSessions) {
    if (typeof session.lastError === "string" && session.lastError.trim()) {
      texts.push(session.lastError.trim());
    }
  }
  return texts;
}

export function compareRuns(left: T3Run, right: T3Run): number {
  const ordinal = (left.ordinal ?? 0) - (right.ordinal ?? 0);
  if (ordinal) return ordinal;
  return (left.requestedAt ?? "").localeCompare(right.requestedAt ?? "");
}

export function compareMessages(left: T3Message, right: T3Message): number {
  return (left.createdAt ?? "").localeCompare(right.createdAt ?? "");
}

function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : undefined;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(record(item)))
    : [];
}
