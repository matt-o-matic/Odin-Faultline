import { EngineActivityEventSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { activitiesFromSnapshot, toActivity } from "./t3-engine-support.js";
import { t3Projection } from "./t3-projection.js";

const occurredAt = "2026-08-09T00:25:34.630Z";

describe("T3 activity projection", () => {
  it("projects finished messages with stable identity, text, role, and run", () => {
    const message = {
      id: "message:provider:codex:native-item:fixture",
      threadId: "thread_fixture",
      runId: "run_fixture",
      role: "assistant",
      text: "I am checking the exact command now.",
      streaming: false,
      createdAt: occurredAt,
    };
    const event = toActivity({ type: "message.updated", threadId: "thread_fixture", occurredAt, payload: message }, 19_898);

    expect(EngineActivityEventSchema.parse(event)).toMatchObject({
      id: "eng_evt_message_provider_codex_native-item_fixture",
      sequence: 19_898,
      kind: "assistant",
      summary: "I am checking the exact command now.",
      threadId: "thread_fixture",
      turnId: "run_fixture",
    });
    // Streaming updates carry partial text; only the finished message is published.
    expect(toActivity({ type: "message.updated", occurredAt, payload: { ...message, streaming: true } })).toBeUndefined();
    expect(toActivity({ type: "message.updated", occurredAt, payload: { ...message, text: "" } })).toBeUndefined();
  });

  it("projects tool work by item, marks failures, and skips bookkeeping items", () => {
    const command = {
      id: "turn-item:provider:codex:native-item:call_1",
      threadId: "thread_fixture",
      runId: "run_fixture",
      type: "command_execution",
      status: "completed",
      title: "Ran command",
      input: "/bin/zsh -lc npm test",
      exitCode: 0,
      startedAt: occurredAt,
      updatedAt: occurredAt,
    };
    expect(EngineActivityEventSchema.parse(toActivity({ type: "turn-item.updated", occurredAt, payload: command }))).toMatchObject({
      id: "eng_evt_turn-item_provider_codex_native-item_call_1",
      kind: "command",
      summary: "Ran command\n/bin/zsh -lc npm test",
      turnId: "run_fixture",
    });
    expect(toActivity({ type: "turn-item.updated", occurredAt, payload: { ...command, exitCode: 1 } }))
      .toMatchObject({ kind: "warning" });
    const { input: _input, exitCode: _exitCode, ...item } = command;
    expect(toActivity({ type: "turn-item.updated", occurredAt, payload: {
      ...item, id: "file_1", type: "file_change", title: null, fileName: "src/pay.ts",
    } })).toMatchObject({ kind: "file", summary: "File change\nsrc/pay.ts" });
    expect(toActivity({ type: "turn-item.updated", occurredAt, payload: {
      ...item, id: "todo_1", type: "todo_list", title: null,
      steps: [{ id: "a", text: "Reproduce", status: "completed" }, { id: "b", text: "Fix", status: "running" }],
    } })).toMatchObject({ kind: "plan", summary: "Todo list\nReproduce\nFix" });
    expect(toActivity({ type: "turn-item.updated", occurredAt, payload: {
      ...item, id: "error_1", type: "error", title: null,
      failure: { class: "provider_error", message: "Overloaded", code: null, retryable: true },
    } })).toMatchObject({ kind: "warning", summary: "Error\nOverloaded" });
    for (const type of ["reasoning", "assistant_message", "user_message", "checkpoint"]) {
      expect(toActivity({ type: "turn-item.updated", occurredAt, payload: { ...command, type } })).toBeUndefined();
    }
  });

  it("reports a run's outcome and T3's requests for attention", () => {
    const run = {
      id: "run:thread:fixture:ordinal:1", threadId: "thread_fixture", status: "completed",
      startedAt: "2026-08-09T00:25:30.000Z", completedAt: "2026-08-09T00:25:45.000Z",
    };
    expect(toActivity({ type: "run.updated", occurredAt, payload: run })).toMatchObject({
      kind: "turn", turnStatus: "completed", turnId: run.id, durationMs: 15_000, summary: "T3 turn completed.",
    });
    expect(toActivity({ type: "run.updated", occurredAt, payload: { ...run, status: "running", completedAt: null } }))
      .toMatchObject({ kind: "turn", summary: "T3 turn updated." });
    expect(toActivity({ type: "run.updated", occurredAt, payload: { ...run, status: "rolled_back" } }))
      .toMatchObject({ turnStatus: "failed" });
    expect(toActivity({ type: "provider-session.updated", threadId: "thread_fixture", occurredAt, payload: {
      id: "session_1", status: "error", lastError: "Provider session crashed.",
    } })).toMatchObject({ kind: "warning", summary: "T3 provider session error: Provider session crashed." });
    expect(toActivity({ type: "runtime-request.updated", threadId: "thread_fixture", occurredAt, payload: {
      id: "request_1", kind: "user_input", status: "pending", createdAt: occurredAt,
    } })).toMatchObject({ kind: "status", summary: "T3 is waiting for a user input response." });
    expect(toActivity({ type: "thread.metadata-updated", occurredAt, payload: { id: "thread_fixture" } })).toBeUndefined();
  });

  it("rebuilds ordered messages and completion from a T3 snapshot", () => {
    const projection = t3Projection({
      thread: { id: "thread_fixture", projectId: "project_fixture" },
      messages: [{
        id: "message_two", role: "assistant", text: "Second update.", runId: "run_fixture",
        createdAt: "2026-08-09T00:25:42.000Z",
      }, {
        id: "message_one", role: "assistant", text: "First update.", runId: "run_fixture",
        createdAt: "2026-08-09T00:25:32.000Z",
      }, {
        id: "message_streaming", role: "assistant", text: "Still typ", runId: "run_fixture", streaming: true,
        createdAt: "2026-08-09T00:25:43.000Z",
      }],
      runs: [{
        id: "run_fixture", ordinal: 1, status: "completed",
        startedAt: "2026-08-09T00:25:30.000Z", completedAt: "2026-08-09T00:25:45.000Z",
      }],
    })!;

    expect(activitiesFromSnapshot(projection)).toEqual([
      expect.objectContaining({ kind: "assistant", summary: "First update." }),
      expect.objectContaining({ kind: "assistant", summary: "Second update." }),
      expect.objectContaining({ kind: "turn", turnStatus: "completed", durationMs: 15_000 }),
    ]);
  });
});
