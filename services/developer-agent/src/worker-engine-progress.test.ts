import { describe, expect, it, vi } from "vitest";
import { createWorkerEngineCallbacks } from "./worker-engine-progress.js";
import type { EngineRouteEvent, JobUpdate } from "@faultline/contracts";

describe("worker engine progress callbacks", () => {
  it("keeps prior routes when recording a handoff and reports the refreshed baseline", async () => {
    const prior = { eventId: "routeevt_prior", selection: { selectionId: "route_prior" } } as EngineRouteEvent;
    const handoff = { eventId: "routeevt_handoff", selection: { selectionId: "route_handoff" } } as EngineRouteEvent;
    const updates: JobUpdate[] = [];
    let baseline = "a".repeat(40);
    const callbacks = createWorkerEngineCallbacks({
      activeJobs: new Map(), jobId: "job_handoff", workerId: "agt_developer",
      retainedAt: "2026-08-18T12:00:00.000Z", baselineRevision: () => baseline,
      existingRoutes: [prior], existingActivity: [],
      update: async update => { updates.push(update); },
      uploadArtifact: async () => undefined, assertPolicyCurrent: () => undefined,
      assertPreparedWorktree: async () => undefined,
    });
    await callbacks.onRouteSelected?.(handoff);
    expect(updates[0]?.engineRoutes).toEqual([prior, handoff]);
    baseline = "b".repeat(40);
    await callbacks.onSessionProgress?.({ adapterId: "t3", sessionId: "new_thread", status: "running" });
    expect(updates[1]?.engineWorkspace?.baselineRevision).toBe(baseline);
  });
  it("rate-limits worktree checks and does not compare the whole policy per sync event", async () => {
    const assertPolicyCurrent = vi.fn();
    const assertPreparedWorktree = vi.fn(async () => undefined);
    const update = vi.fn(async () => undefined);
    const callbacks = createWorkerEngineCallbacks({
      activeJobs: new Map(),
      jobId: "job_progress",
      workerId: "agt_developer",
      retainedAt: "2026-08-18T12:00:00.000Z",
      baselineRevision: () => "a".repeat(40),
      existingActivity: [],
      update,
      uploadArtifact: async () => undefined,
      assertPolicyCurrent,
      assertPreparedWorktree,
    });
    const progress = {
      adapterId: "t3",
      sessionId: "thread_progress",
      phase: "synchronized" as const,
      status: "running" as const,
      detail: "Repository synchronized.",
    };

    await callbacks.onSessionProgress?.(progress);
    await callbacks.onSessionProgress?.(progress);

    expect(assertPolicyCurrent).not.toHaveBeenCalled();
    expect(assertPreparedWorktree).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(4);
  });
  it("queues engine activity without holding the T3 event loop on the broker", async () => {
    const updates: JobUpdate[] = [];
    let calls = 0;
    const callbacks = createWorkerEngineCallbacks({
      activeJobs: new Map(),
      jobId: "job_activity",
      workerId: "agt_developer",
      retainedAt: "2026-08-18T12:00:00.000Z",
      baselineRevision: () => "a".repeat(40),
      existingActivity: [],
      update: (update) => {
        updates.push(update);
        calls += 1;
        // The first request never answers; the second is refused.
        return calls === 1
          ? new Promise(() => undefined)
          : Promise.reject(new Error("Unable to update job job_activity (400)"));
      },
      uploadArtifact: async () => undefined,
      assertPolicyCurrent: () => undefined,
      assertPreparedWorktree: async () => undefined,
    });
    const event = (id: string) => ({
      id,
      occurredAt: "2026-09-26T14:24:50.000Z",
      kind: "status" as const,
      summary: id,
      threadId: "thread_activity",
      turnId: "turn_activity",
    });

    await expect(callbacks.onActivity?.(event("first"))).resolves.toBeUndefined();
    await expect(callbacks.onActivity?.(event("second"))).resolves.toBeUndefined();
    expect(updates.at(-1)?.engineActivity?.map((entry) => entry.id)).toEqual(["first", "second"]);
  });
});
