import type { EngineActivityEvent } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  adapter, assistantMessage, FixtureT3Transport, NOW, route, runRequest, runStatus,
} from "./t3-engine-test-harness.js";
import { appendSnapshotTranscript, captureEventActivity, type T3Capture } from "./t3-engine-support.js";
import { t3Projection } from "./t3-projection.js";

const chunks = ["Three files changed.\n\n", "Validation passed.\n\n", "The worktree is left uncommitted."];
const accumulated = (count: number) => chunks.slice(0, count).join("");

describe("T3 streamed transcript", () => {
  it("publishes the finished message once through streamed updates, a reconnect, and replay overlap", async () => {
    const transport = new FixtureT3Transport({
      turns: [[
        assistantMessage(accumulated(1), true),
        { close: true },
        assistantMessage(accumulated(2), true),
        assistantMessage(accumulated(3), false),
        runStatus("waiting"),
        runStatus("completed"),
      ]],
    });
    const activities: EngineActivityEvent[] = [];
    const request = runRequest(route());
    request.onActivity = async (activity) => { activities.push(activity); };

    const result = await adapter(transport).run(request);

    const answers = activities.filter((activity) => activity.kind === "assistant");
    expect(answers.map((activity) => activity.summary)).toEqual([chunks.join("").trim()]);
    const transcript = result.t3Transcript!.split("\n").map((line) => JSON.parse(line));
    expect(transcript.filter((message) => message.role === "assistant")).toEqual([
      expect.objectContaining({ messageId: "run_fixture_1_answer", text: chunks.join("") }),
    ]);
    expect(result.finalResponse).toBe(chunks.join("").trim());
  });

  it("recovers a run that completed while the stream was down", async () => {
    class DroppingTransport extends FixtureT3Transport {
      override async getThread(threadId: string) {
        const run = this.projection && this.currentRun();
        if (run?.status === "running" && this.log.some((entry) =>
          (entry.event.payload as { text?: string }).text === chunks.join(""))) {
          this.emit("run.updated", { ...run, status: "completed", completedAt: NOW });
        }
        return super.getThread(threadId);
      }
    }
    const transport = new DroppingTransport({ turns: [[assistantMessage(chunks.join("")), { close: true }]] });
    const activities: EngineActivityEvent[] = [];
    const request = runRequest(route());
    request.onActivity = async (activity) => { activities.push(activity); };

    const result = await adapter(transport).run(request);

    expect(result.finalResponse).toBe(chunks.join("").trim());
    expect(activities).toContainEqual(expect.objectContaining({ kind: "turn", turnStatus: "completed" }));
    expect(transport.commands.map((command) => command.type)).toEqual(["thread.create", "message.dispatch", "thread.settle"]);
  });

  it("replaces a captured partial message with the authoritative snapshot", () => {
    const capture: T3Capture = {
      eventStream: [], orchestrationEvents: [], transcript: [],
      eventKeys: new Set(), messageIndexes: new Map(),
    };
    captureEventActivity(capture, {
      type: "message.updated",
      occurredAt: NOW,
      payload: { id: "message_answer", role: "assistant", text: accumulated(1), streaming: true, createdAt: NOW },
    }, 20);
    const projection = t3Projection({
      thread: { id: "thread_fixture", projectId: "project_fixture" },
      messages: [{ id: "message_answer", role: "assistant", text: chunks.join(""), streaming: false, createdAt: NOW }],
    })!;
    appendSnapshotTranscript(capture, projection);
    appendSnapshotTranscript(capture, projection);

    expect(capture.transcript.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ messageId: "message_answer", text: chunks.join(""), source: "t3.snapshot.message" }),
    ]);
  });
});
