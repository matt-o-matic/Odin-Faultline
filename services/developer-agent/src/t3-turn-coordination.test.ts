import { describe, expect, it, vi } from "vitest";
import { T3CommandRejectedError, T3DependencyError } from "./t3-client.js";
import { t3Projection, type T3ThreadProjection } from "./t3-projection.js";
import {
  expectedTerminalThread,
  settleT3Thread,
  transientT3Interruption,
  type ExpectedT3Turn,
} from "./t3-turn-coordination.js";

describe("T3 turn coordination", () => {
  it("ignores a terminal read from a run that came before ours", () => {
    const expected: ExpectedT3Turn = { messageId: "message_follow_up" };

    expect(expectedTerminalThread(thread([run("run_prior", "completed", "message_prior", 1)]), expected)).toBe(false);
    expect(expected.runId).toBeUndefined();
    expect(expectedTerminalThread(thread([
      run("run_prior", "completed", "message_prior", 1),
      run("run_follow_up", "running", "message_follow_up", 2),
    ]), expected)).toBe(false);
    expect(expected.runId).toBe("run_follow_up");
    expect(expectedTerminalThread(thread([
      run("run_prior", "completed", "message_prior", 1),
      run("run_follow_up", "completed", "message_follow_up", 2),
    ]), expected)).toBe(true);
  });

  it("finds our run through the message when T3 has not linked the run yet", () => {
    const expected: ExpectedT3Turn = { messageId: "message_ours" };
    const projection = thread([run("run_ours", "completed", undefined, 1)]);
    projection.messages.push({ id: "message_ours", role: "user", runId: "run_ours" });
    expect(expectedTerminalThread(projection, expected)).toBe(true);
    expect(expected.runId).toBe("run_ours");
  });

  it("waits while T3 still works on the thread, including a checkpoint drain and a run after ours", () => {
    const expected: ExpectedT3Turn = { messageId: "message_ours", runId: "run_ours" };
    // The provider finished, but T3 is still capturing the checkpoint.
    expect(expectedTerminalThread(thread([run("run_ours", "waiting", "message_ours", 1)]), expected)).toBe(false);
    // Claude resumes orphaned background work in a run of its own.
    expect(expectedTerminalThread(thread([
      run("run_ours", "completed", "message_ours", 1),
      run("run_continuation", "running", "message_background", 2),
    ]), expected)).toBe(false);
    expect(expectedTerminalThread(thread([
      run("run_ours", "completed", "message_ours", 1),
      run("run_continuation", "completed", "message_background", 2),
    ]), expected)).toBe(true);
    // A question awaiting a live answer blocks; one answered by message does not.
    const asking = thread([run("run_ours", "completed", "message_ours", 1)]);
    asking.runtimeRequests.push({ id: "request_1", kind: "permission", status: "pending", responseCapability: { type: "live" } });
    expect(expectedTerminalThread(asking, expected)).toBe(false);
    asking.runtimeRequests[0] = { id: "request_1", kind: "user_input", status: "pending", responseCapability: { type: "message" } };
    expect(expectedTerminalThread(asking, expected)).toBe(true);
  });

  it("follows a busy thread to idle before settling and returns the settled thread", async () => {
    const reads = [
      thread([run("run_ours", "waiting", "message_ours", 1)]),
      thread([run("run_ours", "completed", "message_ours", 1)]),
    ];
    const waitForIdle = vi.fn(async () => undefined);
    const settleAndConfirm = vi.fn(async () => settled(thread([run("run_ours", "completed", "message_ours", 1)])));
    const result = await settleT3Thread({
      threadId: "thread_fixture",
      getThread: async () => reads.shift()!,
      waitForIdle,
      cancelQueuedRun: async () => undefined,
      settleAndConfirm,
    });

    expect(waitForIdle).toHaveBeenCalledTimes(1);
    expect(settleAndConfirm).toHaveBeenCalledTimes(1);
    expect(result.thread.settledOverride).toBe("settled");
  });

  it("retries only the settlement conflict T3 reports for unfinished work", async () => {
    const idle = thread([run("run_ours", "completed", "message_ours", 1)]);
    const conflict = new T3CommandRejectedError(
      "T3 rejected thread.settle: Thread thread_fixture has active or blocked work and cannot be settled.",
      "thread.settle",
    );
    const attempts = [conflict, undefined];
    const result = await settleT3Thread({
      threadId: "thread_fixture",
      getThread: async () => idle,
      waitForIdle: async () => undefined,
      cancelQueuedRun: async () => undefined,
      settleAndConfirm: async () => {
        const failure = attempts.shift();
        if (failure) throw failure;
        return settled(idle);
      },
    });
    expect(result.thread.settledOverride).toBe("settled");
    await expect(settleT3Thread({
      threadId: "thread_fixture",
      getThread: async () => idle,
      waitForIdle: async () => undefined,
      cancelQueuedRun: async () => undefined,
      settleAndConfirm: async () => { throw new T3DependencyError("T3 is unavailable."); },
    })).rejects.toBeInstanceOf(T3DependencyError);
  });

  it("does not wait on a queue T3 holds for the user, and settles around it by owner", async () => {
    const expected: ExpectedT3Turn = { messageId: "faultline_message_1", runId: "run_ours" };
    const held = (id: string, userMessageId: string) =>
      ({ ...run(id, "queued", userMessageId, 2), queueHeld: true, startedAt: null });
    // Our run failed and T3 held the queued message behind it.
    const failedWithHeldQueue = thread([run("run_ours", "failed", "faultline_message_1", 1), held("run_held", "operator_message")]);
    expect(expectedTerminalThread(failedWithHeldQueue, expected)).toBe(true);
    // An unheld queued run will start next, so the thread is still busy.
    const unheld = thread([run("run_ours", "completed", "faultline_message_1", 1), { ...run("run_next", "queued", "operator_message", 2), startedAt: null }]);
    expect(expectedTerminalThread(unheld, expected)).toBe(false);

    const settle = vi.fn(async () => settled(failedWithHeldQueue));
    // An operator's held message is theirs to resume: no cancel, no settle.
    const cancel = vi.fn(async () => undefined);
    const left = await settleT3Thread({
      threadId: "thread_fixture", getThread: async () => failedWithHeldQueue,
      waitForIdle: async () => undefined, cancelQueuedRun: cancel, settleAndConfirm: settle,
    });
    expect(left.thread.settledOverride).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    // Faultline's own held message is withdrawn, then the thread settles.
    const reads = [
      thread([run("run_ours", "completed", "faultline_message_1", 1), held("run_steer", "faultline_message_2")]),
      thread([run("run_ours", "completed", "faultline_message_1", 1), run("run_steer", "cancelled", "faultline_message_2", 2)]),
    ];
    const result = await settleT3Thread({
      threadId: "thread_fixture", getThread: async () => reads.shift()!,
      waitForIdle: async () => undefined, cancelQueuedRun: cancel, settleAndConfirm: settle,
    });
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ id: "run_steer" }));
    expect(result.thread.settledOverride).toBe("settled");
  });

  it("matches T3's settle rule for pending runtime requests", () => {
    const expected: ExpectedT3Turn = { messageId: "message_ours", runId: "run_ours" };
    const projection = thread([run("run_ours", "completed", "message_ours", 1)]);
    projection.runtimeRequests.push({ id: "request_1", kind: "permission", status: "pending", responseCapability: { type: "message" } });
    expect(expectedTerminalThread(projection, expected)).toBe(false);
  });

  it("resumes only runs cut short by something outside anyone's control", () => {
    // T3's restart recovery cancels a running run.
    const restarted = thread([{ ...run("run_fixture", "cancelled", "message", 1), startedAt: "2026-10-03T10:00:00.000Z" }]);
    expect(transientT3Interruption(restarted)).toContain("T3 restarted");
    // A queued run cancelled before it started is not a restart.
    expect(transientT3Interruption(thread([{ ...run("run_fixture", "cancelled", "message", 1), startedAt: null }]))).toBeUndefined();
    // Stop is final, whatever T3 recorded about the run.
    const stopRequested = thread([{ ...run("run_fixture", "cancelled", "message", 1), startedAt: "2026-10-03T10:00:00.000Z" }]);
    stopRequested.turnItems.push({ id: "interrupt", type: "run_interrupt_request", runId: "run_fixture", status: "completed" });
    expect(transientT3Interruption(stopRequested)).toBeUndefined();
    const interrupted = thread([run("run_fixture", "interrupted", "message", 1)]);
    interrupted.providerSessions.push({ id: "session_1", status: "error", lastError: "Internal server error" });
    expect(transientT3Interruption(interrupted)).toBeUndefined();
    // A failed run resumes for a transient failure only.
    expect(transientT3Interruption(withError(thread([run("run_fixture", "failed", "message", 1)]), "Overloaded (529)"))).toContain("Overloaded");
    expect(transientT3Interruption(withError(thread([run("run_fixture", "failed", "message", 1)]),
      "Connection reset", { class: "transport_error" }))).toContain("Connection reset");
    expect(transientT3Interruption(withError(thread([run("run_fixture", "failed", "message", 1)]),
      "Claude usage limit reached.", { class: "usage_limit", retryable: true }))).toBeUndefined();
    // A retry in progress earlier in the run does not make its final failure transient.
    const retriedThenFailed = withError(thread([run("run_fixture", "failed", "message", 1)]), "Overloaded (529), retrying",
      { retry: { attempt: 1, maxAttempts: 3 }, ordinal: 1 });
    withError(retriedThenFailed, "Prompt is too long for the context window.", { class: "validation_error", ordinal: 2, id: "error_final" });
    expect(transientT3Interruption(retriedThenFailed)).toBeUndefined();
    expect(transientT3Interruption(withError(thread([run("run_fixture", "completed", "message", 1)]), "Overloaded"))).toBeUndefined();
  });
});

function run(id: string, status: string, userMessageId: string | undefined, ordinal: number) {
  return { id, status, ordinal, ...(userMessageId ? { userMessageId } : {}), requestedAt: `2026-09-27T01:3${ordinal}:00.000Z` };
}

function thread(runs: Array<ReturnType<typeof run> & Record<string, unknown>>): T3ThreadProjection {
  return t3Projection({ thread: { id: "thread_fixture", projectId: "project_fixture" }, runs })!;
}

function settled(projection: T3ThreadProjection): T3ThreadProjection {
  return { ...projection, thread: { ...projection.thread, settledOverride: "settled", settledAt: "2026-08-14T02:21:33.798Z" } };
}

function withError(
  projection: T3ThreadProjection,
  message: string,
  options: { class?: string; retryable?: boolean; retry?: unknown; ordinal?: number; id?: string } = {},
): T3ThreadProjection {
  const runId = projection.runs.at(-1)!.id;
  projection.turnItems.push({
    id: options.id ?? `error_${runId}_${projection.turnItems.length}`, type: "error", runId, status: "failed",
    ordinal: options.ordinal ?? 0,
    failure: { message, class: options.class ?? "provider_error", retryable: options.retryable ?? null },
    ...(options.retry ? { retry: options.retry } : {}),
  });
  return projection;
}
