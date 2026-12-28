import {
  redactCredentials,
  type EngineRouteSelection,
  type EngineRunRequest,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import type { T3ModelSelection, T3ThreadProjection, T3Transport } from "./t3-client.js";
import {
  isT3SettlementConflict,
  T3ContractError,
} from "./t3-client.js";
import {
  finalRunFailure,
  heldQueuedRuns,
  isFaultlineRun,
  isRestartCancelled,
  isTerminalRun,
  latestExecutedRun,
  runForMessage,
  t3ThreadBusy,
  t3ThreadSettled,
  type T3Run,
} from "./t3-projection.js";
import type { ActiveT3Session } from "./t3-engine-support.js";

const SETTLEMENT_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000];
/** How many times one run continues a thread after a transient interruption. */
export const MAX_TRANSIENT_RESUMES = 2;

export interface ExpectedT3Turn {
  messageId: string;
  /** The run T3 started for the message, once observed. */
  runId?: string;
}

/**
 * Sends one prompt as a new message. While the thread is idle T3 starts a
 * run; while it works, T3 steers, queues, or restarts as the provider allows.
 */
export async function startT3Turn(input: {
  active: ActiveT3Session;
  prompt: string;
  imageAttachments?: EngineRunRequest["imageAttachments"];
  titleSeed?: string;
  route: EngineRouteSelection;
  modelSelection: T3ModelSelection;
  transport: Pick<T3Transport, "persistAttachments">;
  dispatch(
    command: Record<string, unknown>,
    route: EngineRouteSelection,
  ): Promise<number>;
}): Promise<string> {
  const messageId = `faultline_message_${randomUUID()}`;
  const attachments = input.imageAttachments?.length
    ? await input.transport.persistAttachments({
        threadId: input.active.threadId,
        messageId,
        attachments: input.imageAttachments.map((image) => ({
          type: "image" as const,
          name: image.name,
          mimeType: image.mimeType,
          sizeBytes: image.sizeBytes,
          dataUrl: image.dataUrl,
        })),
      })
    : [];
  await input.dispatch({
    type: "message.dispatch",
    commandId: `faultline_t3_${randomUUID()}`,
    createdBy: "system",
    creationSource: "server",
    threadId: input.active.threadId,
    messageId,
    text: redactCredentials(input.prompt).slice(0, 120_000),
    attachments,
    dispatchMode: { type: "start_immediately" },
    deliveryIntent: "auto",
    modelSelection: input.modelSelection,
    ...(input.titleSeed ? { titleSeed: input.titleSeed } : {}),
  }, input.route);
  return messageId;
}

export function observeExpectedTurn(
  expected: ExpectedT3Turn,
  projection: T3ThreadProjection,
): void {
  expected.runId ??= runForMessage(projection, expected.messageId)?.id;
}

/**
 * Whether the dispatched turn has finished and T3 has no further work on
 * the thread. A provider can follow our run with one of its own (Claude
 * resumes orphaned background tasks), so the work ends only when the
 * thread is idle again, not when our run alone reaches a terminal state.
 * A queue T3 holds for the user is not waited on.
 */
export function expectedTerminalThread(
  projection: T3ThreadProjection,
  expected?: ExpectedT3Turn,
): boolean {
  if (expected) observeExpectedTurn(expected, projection);
  if (t3ThreadBusy(projection) || !isTerminalRun(latestExecutedRun(projection))) return false;
  if (!expected) return true;
  if (!expected.runId) return false;
  const run = projection.runs.find((candidate) => candidate.id === expected.runId);
  // T3 holds our queued message after a stop or failure; it never ran.
  return isTerminalRun(run) || (run?.status === "queued" && run.queueHeld === true);
}

/**
 * Settles the thread once T3 is idle and returns the settled thread. T3
 * refuses to settle while a run is unfinished, including one still
 * capturing its checkpoint, so a refused settlement waits and tries again.
 * Faultline's own messages left in a held queue are cancelled first; an
 * operator's held messages are theirs to resume, so the thread is then
 * left unsettled.
 */
export async function settleT3Thread(input: {
  threadId: string;
  signal?: AbortSignal;
  getThread(): Promise<T3ThreadProjection>;
  waitForIdle(): Promise<unknown>;
  cancelQueuedRun(run: T3Run): Promise<unknown>;
  settleAndConfirm(): Promise<T3ThreadProjection | undefined>;
}): Promise<T3ThreadProjection> {
  let failures = 0;
  while (true) {
    input.signal?.throwIfAborted();
    const current = await input.getThread();
    if (t3ThreadSettled(current)) return current;
    if (t3ThreadBusy(current) || !isTerminalRun(latestExecutedRun(current))) {
      await input.waitForIdle();
      failures = 0;
      continue;
    }
    const held = heldQueuedRuns(current);
    if (held.some((run) => !isFaultlineRun(run))) return current;
    if (held.length) {
      for (const run of held) await input.cancelQueuedRun(run);
      continue;
    }
    try {
      const settled = await input.settleAndConfirm();
      if (settled && t3ThreadSettled(settled)) return settled;
      throw new T3ContractError(
        `T3 did not confirm settlement for thread ${input.threadId}.`,
      );
    } catch (error) {
      if (!isT3SettlementConflict(error)
        || failures === SETTLEMENT_RETRY_DELAYS_MS.length) throw error;
      await abortableDelay(SETTLEMENT_RETRY_DELAYS_MS[failures++]!, input.signal);
    }
  }
}

// Provider failures outside anyone's control that a new message resumes.
const TRANSIENT_FAILURE = /overloaded|temporarily unavailable|internal server error|\b5\d\d\b/i;

/**
 * Why the thread's latest run stopped short, when that was outside anyone's
 * control: T3 restarted under it, or the provider failed transiently. A
 * requested stop and a usage limit are never resumed.
 */
export function transientT3Interruption(projection: T3ThreadProjection): string | undefined {
  const run = latestExecutedRun(projection);
  if (!run) return undefined;
  if (isRestartCancelled(projection, run)) {
    return "T3 restarted before the turn finished.";
  }
  if (run.status !== "failed") return undefined;
  const failure = finalRunFailure(projection, run.id);
  if (!failure || failure.class === "usage_limit") return undefined;
  const message = redactCredentials(failure.message?.trim() || "The provider failed.").slice(0, 500);
  return failure.class === "transport_error" || failure.retryable === true || TRANSIENT_FAILURE.test(message)
    ? message
    : undefined;
}

export function resumeAfterInterruptionPrompt(reason: string): string {
  return `Your last turn stopped before it finished because of an interruption outside your control: ${reason} Continue the task from where you left off.`;
}

async function abortableDelay(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const abort = () => done();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
  signal?.throwIfAborted();
}
