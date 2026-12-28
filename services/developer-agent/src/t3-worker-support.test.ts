import type {
  EngineSessionProgress,
  EngineRunResult,
  T3EnvironmentReference,
  T3ProjectReference,
  T3SessionReference,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  engineFailureUpdate,
  pauseT3AtBoundary,
  t3ArtifactUploads,
  T3_ARCHIVE_CHUNK_BYTES,
  t3ProgressArtifactUploads,
  t3ProgressLineageUpdate,
} from "./t3-worker-support.js";

const NOW = "2026-08-04T16:00:00.000Z";

describe("durable T3 worker projections", () => {
  it("retains failed session identity, cursor, and distinct canonical projections incrementally", async () => {
    const progress: EngineSessionProgress = {
      adapterId: "t3",
      sessionId: "thread_fixture",
      phase: "failed",
      status: "failed",
      cursor: 42,
      eventStream: "transport-only diagnostic stream",
      t3Transcript: JSON.stringify({ source: "t3.message", text: "human/provider transcript" }),
      t3OrchestrationEvents: JSON.stringify({ type: "thread.message-sent", sequence: 42 }),
      t3Environment: environment(),
      t3Project: project(),
      t3Session: session(),
      detail: "transport failed after partial replay",
    };

    expect(t3ProgressLineageUpdate(progress)).toMatchObject({
      t3ThreadId: "thread_fixture",
      t3EventCursor: 42,
      t3Sessions: [{ status: "failed", cursor: 42 }],
    });

    const uploads: Array<{
      category: string;
      content: string;
      suffix: string;
    }> = [];
    await Promise.all(t3ProgressArtifactUploads(progress, async (
      category,
      content,
      _contentType,
      operationKeySuffix,
    ) => {
      uploads.push({ category, content, suffix: operationKeySuffix });
    }));
    expect(uploads.map((upload) => upload.category)).toEqual([
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ]);
    expect(uploads[0]?.content).not.toBe(uploads[1]?.content);
    expect(uploads.every((upload) => upload.suffix.includes("chunk-"))).toBe(true);
  });

  it("splits oversized transcript and result projections into independently retryable chunks", async () => {
    const transcript = Array.from({ length: 120_000 }, (_, index) => JSON.stringify({
      sequence: index + 1,
      type: "thread.message-sent",
      text: "x".repeat(80),
    })).join("\n");
    const progress = {
      adapterId: "t3",
      sessionId: "thread_large",
      phase: "event",
      status: "running",
      cursor: 120_000,
      eventStream: "events",
      t3Transcript: transcript,
      t3Environment: environment(),
      t3Project: project(),
      t3Session: { ...session(), sessionId: "thread_large", threadId: "thread_large", cursor: 120_000 },
    } satisfies EngineSessionProgress;
    const progressChunks: Array<{ content: string; suffix: string }> = [];
    await Promise.all(t3ProgressArtifactUploads(progress, async (_category, content, _type, suffix) => {
      progressChunks.push({ content, suffix });
    }));
    expect(progressChunks.length).toBeGreaterThan(1);
    expect(progressChunks.every((chunk) => Buffer.byteLength(chunk.content) < T3_ARCHIVE_CHUNK_BYTES)).toBe(true);
    expect(new Set(progressChunks.map((chunk) => chunk.suffix)).size).toBe(progressChunks.length);

    const resultChunks: string[] = [];
    await Promise.all(t3ArtifactUploads({
      finalResponse: "complete",
      sessionId: "thread_large",
      t3Transcript: transcript,
      t3Environment: environment(),
      t3Project: project(),
      t3Session: { ...session(), sessionId: "thread_large", threadId: "thread_large", cursor: 120_000 },
      eventStream: "events",
    }, async (_category, content) => {
      resultChunks.push(content);
    }));
    expect(resultChunks.length).toBeGreaterThan(1);
    expect(resultChunks.every((content) => Buffer.byteLength(content) < T3_ARCHIVE_CHUNK_BYTES)).toBe(true);
  });

  it("stores only structured, redacted failure status", () => {
    const error = new Error("T3 route rejected Authorization: Bearer secret-token");
    Object.defineProperty(error, "engineFailure", {
      value: {
        code: "route-unavailable",
        status: "dependency",
        actionable: true,
        detail: error.message,
        adapterId: "t3",
        modelId: "gpt-5.6-luna",
      },
    });
    expect(engineFailureUpdate(error)).toEqual({
      engineFailure: expect.objectContaining({
        code: "route-unavailable",
        status: "dependency",
        actionable: true,
        adapterId: "t3",
        modelId: "gpt-5.6-luna",
      }),
    });
    expect(JSON.stringify(engineFailureUpdate(error))).not.toContain("secret-token");
  });

  it("parks a verified pause boundary with the retained T3 session and worktree", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const result = {
      finalResponse: "partial result",
      eventStream: "events",
      sessionId: "thread_fixture",
      t3Environment: environment(),
      t3Project: project(),
      t3Session: session(),
    } as EngineRunResult;
    await pauseT3AtBoundary({
      update: async (update) => { updates.push(update as Record<string, unknown>); },
      engineId: "t3",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: "dev_fixture",
        retainedAt: NOW,
        baselineRevision: "a".repeat(40),
      },
      manifest: { capturedAt: NOW, files: [], preexistingFiles: [], diffSummary: "" },
      verification: {
        tier: "focused",
        commands: [],
        commandResults: [],
        startedAt: NOW,
        completedAt: NOW,
        passed: true,
        summary: "passed",
      },
      verificationAttempts: [],
      previousAutomation: undefined,
      result,
    });

    expect(updates).toEqual([
      expect.objectContaining({
        state: "blocked",
        engineSessionId: "thread_fixture",
        engineWorkspace: expect.objectContaining({ status: "retained" }),
        t3Automation: expect.objectContaining({ mode: "paused", cursor: 42, gapDetected: false }),
        t3EventCursor: 42,
      }),
    ]);
  });
});

function environment(): T3EnvironmentReference {
  return {
    environmentId: "env_fixture",
    endpoint: "https://t3.example.test",
    platform: { os: "linux", arch: "x64" },
    capabilities: { repositoryIdentity: true },
    status: "available",
    observedAt: NOW,
  };
}

function project(): T3ProjectReference {
  return {
    environmentId: "env_fixture",
    projectId: "project_fixture",
    workspaceRoot: "/srv/fixture",
    observedAt: NOW,
  };
}

function session(): T3SessionReference {
  return {
    sessionId: "thread_fixture",
    environmentId: "env_fixture",
    projectId: "project_fixture",
    threadId: "thread_fixture",
    adapterId: "t3",
    accountId: "provider_fixture",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    worktreePath: "/srv/fixture/worktree",
    routeSelectionId: "route_fixture",
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    modelOptions: [{ id: "reasoning_effort", value: "max" }],
    commandLedger: [],
    status: "failed",
    active: false,
    cursor: 42,
    cursorState: "continuous",
    gapDetected: false,
    archiveComplete: true,
    startedAt: NOW,
    endedAt: NOW,
    t3Url: "https://t3.example.test",
  };
}
