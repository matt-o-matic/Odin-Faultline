import { describe, expect, it } from "vitest";
import type { T3Transport } from "./t3-client.js";
import type { ActiveT3Session, T3Capture } from "./t3-engine-support.js";
import { t3Projection } from "./t3-projection.js";
import { recoverTerminalThread } from "./t3-terminal-recovery.js";

describe("T3 terminal recovery", () => {
  it("accepts an authoritative completed snapshot missed by the stream", async () => {
    const projection = t3Projection({
      thread: { id: "thread_fixture", projectId: "project_fixture" },
      runs: [{ id: "run_fixture", ordinal: 1, status: "completed", userMessageId: "prompt_fixture" }],
      messages: [{ id: "answer_fixture", role: "assistant", text: "Completed outside the stream.", runId: "run_fixture" }],
    })!;
    const transport = {
      getThread: async () => ({ snapshotSequence: 12, projection }),
    } as unknown as T3Transport;
    const active = { threadId: "thread_fixture", cursor: 9 } as ActiveT3Session;
    const capture: T3Capture = {
      eventStream: [],
      orchestrationEvents: [],
      transcript: [],
      eventKeys: new Set(),
      messageIndexes: new Map(),
    };

    const recovered = await recoverTerminalThread(transport, {
      active,
      capture,
      expectedTurn: { messageId: "prompt_fixture" },
    });

    expect(recovered).toBe(projection);
    expect(capture.projection).toBe(projection);
    expect(capture.projectionSequence).toBe(12);
    // The read does not advance the archive cursor past unarchived events.
    expect(active.cursor).toBe(9);
    expect(active.turnId).toBe("run_fixture");
    expect(capture.transcript.join("\n")).toContain("Completed outside the stream.");
  });

  it("keeps waiting when the read shows the run still working", async () => {
    const projection = t3Projection({
      thread: { id: "thread_fixture", projectId: "project_fixture" },
      runs: [{ id: "run_fixture", ordinal: 1, status: "waiting", userMessageId: "prompt_fixture" }],
    })!;
    const transport = { getThread: async () => ({ snapshotSequence: 12, projection }) } as unknown as T3Transport;
    const capture = { eventStream: [], orchestrationEvents: [], transcript: [], eventKeys: new Set(), messageIndexes: new Map() } as T3Capture;
    await expect(recoverTerminalThread(transport, {
      active: { threadId: "thread_fixture", cursor: 9 } as ActiveT3Session,
      capture,
      expectedTurn: { messageId: "prompt_fixture" },
    })).resolves.toBeUndefined();
  });
});
