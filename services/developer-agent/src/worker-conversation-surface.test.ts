import type { EngineAdapter } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  createConversationSurface,
  steerRun,
  stopRunNow,
} from "./worker-conversation-surface.js";
import {
  interruptedPipelineUpdate,
  T3StopRequested,
  T3TurnInterrupted,
  type ActiveJob,
  type ClaimedJob,
} from "./worker-support.js";

describe("active engine conversation controls", () => {
  it("routes steering and interruption through the retained Codex adapter", async () => {
    const calls: string[] = [];
    const primary = {
      id: "t3",
      steer: async () => { calls.push("t3-steer"); },
      interrupt: async () => { calls.push("t3-interrupt"); },
    } as unknown as EngineAdapter;
    const codex = {
      id: "codex",
      steer: async (_runId: string, message: string) => { calls.push(`codex-steer:${message}`); },
      interrupt: async () => { calls.push("codex-interrupt"); },
    } as unknown as EngineAdapter;
    const activeJobs = new Map<string, ActiveJob>([["run_codex", {
      controller: new AbortController(),
      claimAttempt: 1,
      leaseExpiresAt: Date.now() + 10_000,
      engineTurn: true,
      engine: codex,
    }]]);
    const surface = createConversationSurface(
      activeJobs,
      primary,
      async () => false,
      (runId) => activeJobs.get(runId)?.engine,
    );

    await expect(steerRun(surface, "run_codex", "keep the retained thread")).resolves.toBe(true);
    await expect(stopRunNow(surface, "run_codex")).resolves.toBe(true);
    expect(calls).toEqual([
      "codex-steer:keep the retained thread",
      "codex-interrupt",
    ]);
    expect(activeJobs.get("run_codex")?.stopNow).toBe(true);
  });

  it("classifies an intentional T3 stop as an operator-controlled resumable checkpoint", () => {
    const update = interruptedPipelineUpdate(
      new T3StopRequested(),
      {
        engineId: "t3",
        engineSessionId: "thread_stopped",
        engineSessionResumable: true,
        t3Environment: { environmentId: "env", endpoint: "https://t3.example.test", status: "available", observedAt: "2026-08-04T16:00:00.000Z", capabilities: { repositoryIdentity: true } },
        t3Project: { environmentId: "env", projectId: "project", workspaceRoot: "/tmp/worktree", observedAt: "2026-08-04T16:00:00.000Z" },
        t3ThreadId: "thread_stopped",
        t3EventCursor: 12,
        t3Automation: { mode: "paused", cursor: 12, gapDetected: false, lastSyncedAt: "2026-08-04T16:00:00.000Z" },
        t3Sessions: [],
        engineWorkspace: { status: "retained", stationId: "dev_station", retainedAt: "2026-08-04T16:00:00.000Z" },
      } as unknown as ClaimedJob,
    );

    expect(update).toMatchObject({
      state: "blocked",
      control: "operator",
      engineId: "t3",
      engineSessionId: "thread_stopped",
      engineSessionResumable: true,
      engineWorkspace: { status: "retained" },
      t3Automation: { mode: "paused" },
    });
    expect(update?.state).not.toBe("failed");
    // Stop means stop: any queued engine follow-up is cleared with it.
    expect(update?.pendingEngineFollowUp).toBeNull();
  });

  it("treats a turn interrupted from the T3 client exactly like an operator stop", () => {
    const update = interruptedPipelineUpdate(
      new T3TurnInterrupted(),
      {
        engineId: "t3",
        engineSessionId: "thread_external",
        engineSessionResumable: true,
        t3ThreadId: "thread_external",
        t3Automation: { mode: "enabled", cursor: 3, gapDetected: false },
        engineWorkspace: { status: "retained", stationId: "dev_station", retainedAt: "2026-09-21T16:50:00.000Z" },
      } as unknown as ClaimedJob,
    );
    expect(update).toMatchObject({
      state: "blocked",
      control: "operator",
      engineSessionResumable: true,
      t3Automation: { mode: "paused" },
      pendingEngineFollowUp: null,
    });
    expect(update?.message).toMatch(/outside Faultline/);
  });
});
