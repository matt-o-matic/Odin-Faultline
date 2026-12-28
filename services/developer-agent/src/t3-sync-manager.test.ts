import type {
  EngineRouteSelection,
  Incident,
  InvestigationJob,
  T3SessionReference,
  T3SyncUpdate,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { T3TransportError } from "./t3-client.js";
import * as diskUsage from "./worktree-disk-usage.js";
import { T3EngineAdapter, type T3RetainedSessionWatchRequest } from "./t3-engine.js";
import { T3SyncManager } from "./t3-sync-manager.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("T3 retained-session synchronization", () => {
  it("backs off repeated failures and stops after one hour", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-14T10:00:00.000Z");
    const runId = "job_sync_timeout";
    const session = {
      sessionId: "thread_sync_timeout",
      threadId: "thread_sync_timeout",
      adapterId: "t3",
      accountId: "codex",
      modelId: "gpt-5.6-luna",
      runtimeMode: "full-access",
      interactionMode: "default",
      startedAt: "2026-08-14T09:00:00.000Z",
      status: "failed",
      active: true,
      cursor: 42,
      cursorState: "continuous",
      gapDetected: false,
      archiveComplete: true,
      environmentId: "env_fixture",
      projectId: "project_fixture",
      routeSelectionId: "route_fixture",
      worktreePath: "/tmp/faultline-sync-timeout",
      commandLedger: [],
    } satisfies T3SessionReference;
    const route = {
      selectionId: "route_fixture",
      adapterId: "t3",
    } as EngineRouteSelection;
    const job = {
      id: runId,
      organizationId: "org_fixture",
      state: "failed",
      engineId: "t3",
      engineSessionId: session.sessionId,
      t3ThreadId: session.threadId,
      t3Sessions: [session],
      engineRoutes: [{
        engineSessionId: session.sessionId,
        selection: route,
      }],
      engineWorkspace: {
        status: "retained",
        stationId: "dev_fixture",
        retainedAt: session.startedAt,
        baselineRevision: "a".repeat(40),
      },
      engineActivity: [],
    } as unknown as InvestigationJob;
    const updates: T3SyncUpdate[] = [];
    const brokerRequest = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/workspace")) {
        return Response.json({ job, incident: {} as Incident });
      }
      if (path.endsWith("/t3-sync")) {
        updates.push(JSON.parse(String(init?.body)) as T3SyncUpdate);
        return Response.json(job);
      }
      return new Response(null, { status: 404 });
    });
    const watchRetainedSession = vi.fn(async () => {
      throw new T3TransportError("T3 transport unavailable.");
    });
    const manager = new T3SyncManager(
      brokerRequest,
      { watchRetainedSession } as unknown as T3EngineAdapter,
      () => undefined,
    );

    manager.track(runId);
    await vi.advanceTimersByTimeAsync(60 * 60_000);

    expect(watchRetainedSession.mock.calls.length).toBeGreaterThan(2);
    expect(updates.at(-1)).toMatchObject({
      status: "error",
      detail: expect.stringMatching(/stopped after one hour/i),
    });
    const attemptsAtTimeout = watchRetainedSession.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(watchRetainedSession).toHaveBeenCalledTimes(attemptsAtTimeout);

    manager.track(runId);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(watchRetainedSession).toHaveBeenCalledTimes(attemptsAtTimeout);

    manager.stop(runId);
    manager.track(runId);
    await vi.advanceTimersByTimeAsync(1);
    expect(watchRetainedSession.mock.calls.length).toBeGreaterThan(attemptsAtTimeout);
  });

  it.each([false, true])("recovers an exact retained route with stale prior route=%s", async (staleRoute) => {
    const session = {
      sessionId: "thread_route_recovery",
      threadId: "thread_route_recovery",
      adapterId: "t3",
      accountId: "codex",
      modelId: "gpt-5.6-luna",
      reasoningEffort: "max",
      runtimeMode: "full-access",
      interactionMode: "default",
      startedAt: "2026-08-14T09:00:00.000Z",
      status: "completed",
      active: true,
      cursor: 42,
      cursorState: "continuous",
      gapDetected: false,
      archiveComplete: true,
      environmentId: "env_fixture",
      projectId: "project_fixture",
      routeSelectionId: "route_recovered",
      worktreePath: "/tmp/faultline-route-recovery",
      commandLedger: [],
    } satisfies T3SessionReference;
    const job = {
      id: "job_route_recovery",
      organizationId: "org_fixture",
      engineId: "t3",
      engineSessionId: session.sessionId,
      t3ThreadId: session.threadId,
      t3Sessions: [session],
      engineRoutes: staleRoute ? [{
        engineSessionId: "thread_before_handoff",
        selection: { selectionId: "route_before_handoff", adapterId: "t3", accountId: "codex", modelId: "gpt-5.6-sol" },
      }] : [],
    } as unknown as InvestigationJob;
    const route = {
      selectionId: session.routeSelectionId,
      adapterId: "t3",
      accountId: session.accountId,
      modelId: session.modelId,
    } as EngineRouteSelection;
    const brokerRequest = vi.fn(async (path: string) => {
      if (path.endsWith("/workspace")) {
        return Response.json({ job, incident: {} as Incident });
      }
      if (path.endsWith("/t3-sync")) return Response.json(job);
      return new Response(null, { status: 404 });
    });
    const measure = vi.spyOn(diskUsage, "measureWorktreeDiskUsage").mockImplementation(async (_path, options) => {
      await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return {};
    });
    const watchRetainedSession = vi.fn(async (request: T3RetainedSessionWatchRequest) => {
      await request.onSessionProgress?.({ adapterId: "t3", status: "completed", phase: "synchronized", cursor: 42, t3Session: session });
    });
    const recover = vi.fn(async () => route);
    const manager = new T3SyncManager(
      brokerRequest,
      { watchRetainedSession } as unknown as T3EngineAdapter,
      () => undefined,
      recover,
    );

    manager.track(job.id);
    await vi.waitFor(() => expect(watchRetainedSession).toHaveBeenCalledOnce());

    expect(recover).toHaveBeenCalledWith(session);
    expect(watchRetainedSession).toHaveBeenCalledWith(expect.objectContaining({ route }));
    await vi.waitFor(() => expect(measure).toHaveBeenCalledOnce());
    const signal = measure.mock.calls[0]?.[1]?.signal;
    expect(signal).toBe(watchRetainedSession.mock.calls[0]?.[0].signal);
    expect(signal?.aborted).toBe(false);
    manager.stop(job.id);
    expect(signal?.aborted).toBe(true);
    await watchRetainedSession.mock.results[0]?.value;
  });
});
