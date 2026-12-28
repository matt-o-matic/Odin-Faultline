import type { EngineSessionProgress, T3SessionReference } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { T3CommandRejectedError } from "./t3-client.js";
import { adapter, FixtureT3Transport, NOW, route } from "./t3-engine-test-harness.js";

/** A retained thread whose last turn an operator ran directly in T3. */
async function retainedThread(options: ConstructorParameters<typeof FixtureT3Transport>[0] = {}, title = "[Faultline] - job_t3_fixture") {
  const transport = new FixtureT3Transport(options);
  await transport.dispatch({
    type: "thread.create", commandId: "create", threadId: "fixture-thread", projectId: "project_fixture",
    title, runtimeMode: "auto", interactionMode: "default", branch: null, worktreePath: process.cwd(),
    modelSelection: { instanceId: "provider_fixture", model: "gpt-5.6-luna", options: [{ id: "reasoningEffort", value: "max" }] },
  });
  const cursor = transport.sequence;
  transport.operatorTurn("Context added directly in T3.", "Provider answered the operator.");
  transport.commands.length = 0;
  return { transport, cursor };
}

async function watch(transport: FixtureT3Transport, cursor: number) {
  const controller = new AbortController();
  const progress: EngineSessionProgress[] = [];
  await adapter(transport).watchRetainedSession({
    runId: "job_t3_fixture",
    workingDirectory: process.cwd(),
    route: route(),
    session: session(cursor),
    signal: controller.signal,
    onSessionProgress: async (value) => {
      progress.push(value);
      if (value.phase === "synchronized") controller.abort();
    },
  });
  return progress;
}

describe("retained T3 session synchronization", () => {
  it("prefixes a title T3 generated after the turn once catch-up completes", async () => {
    const { transport, cursor } = await retainedThread({}, "Investigate checkout discovery");
    await watch(transport, cursor);
    expect(transport.commands.filter((command) => command.type === "thread.metadata.update"))
      .toEqual([expect.objectContaining({ title: "[Faultline] - Investigate checkout discovery" })]);
  });

  it("archives an operator's direct turn, keeps the thread's own modes, and settles without creating a thread", async () => {
    const { transport, cursor } = await retainedThread();
    const progress = await watch(transport, cursor);

    const last = progress.at(-1)!;
    expect(last.t3Transcript).toContain("Context added directly in T3.");
    expect(last.t3Transcript).toContain("Provider answered the operator.");
    expect(last.t3OrchestrationEvents).toContain('"actor":"human"');
    expect(last.t3Session).toMatchObject({ runtimeMode: "auto", status: "completed", promptCount: { count: 1 } });
    expect(transport.commands.map((command) => command.type)).toEqual(["thread.settle"]);
    expect(transport.projection?.thread.settledOverride).toBe("settled");
  });

  it("does not fail when a new run wins the settlement race", async () => {
    const { transport, cursor } = await retainedThread({
      rejectCommandType: "thread.settle",
      rejectWith: new T3CommandRejectedError(
        "T3 rejected thread.settle: Thread fixture-thread has active or blocked work and cannot be settled.",
        "thread.settle",
      ),
    });
    await expect(watch(transport, cursor)).resolves.toBeDefined();
    expect(transport.commands.map((command) => command.type)).toEqual(["thread.settle"]);
  });

  it("does not settle a thread whose operator turn is still running", async () => {
    const { transport, cursor } = await retainedThread();
    const run = transport.currentRun();
    transport.emit("run.updated", { ...run, status: "running", completedAt: null });
    const progress = await watch(transport, cursor);
    expect(transport.commands).toEqual([]);
    expect(progress.at(-1)?.t3Session?.status).toBe("running");
  });
});

function session(cursor: number): T3SessionReference {
  return {
    sessionId: "fixture-thread",
    environmentId: "env_fixture",
    projectId: "project_fixture",
    threadId: "fixture-thread",
    adapterId: "t3",
    accountId: "provider_fixture",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    worktreePath: process.cwd(),
    routeSelectionId: route().selectionId,
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    commandLedger: [],
    status: "completed",
    active: true,
    cursor,
    cursorState: "continuous",
    gapDetected: false,
    archiveComplete: true,
    startedAt: NOW,
    endedAt: NOW,
    t3Url: "https://t3.example.test",
  };
}
