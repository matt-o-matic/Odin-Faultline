import type {
  EngineSessionProgress,
  T3ArchivePending,
  T3SessionReference,
} from "@faultline/contracts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimedJob } from "./worker-support.js";
import {
  persistInterruptedT3Checkpoint,
  retryT3ArchivePending,
} from "./worker-t3-archive.js";
import {
  t3ProgressArchivePending,
} from "./t3-worker-support.js";

const NOW = "2026-08-04T16:00:00.000Z";
const spoolRoots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
});

afterEach(async () => {
  await Promise.all(spoolRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("durable T3 archive retry", () => {
  it("retains all distinct redacted projections in a failure checkpoint", async () => {
    const progress = progressWithSecrets();
    const pending = await pendingFor(
      progress,
      new Error("upload failed Authorization: Bearer secret-token"),
    );

    expect(pending.map((entry) => entry.category)).toEqual([
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ]);
    const transcript = await readFile(pending[0]!.spoolPath, "utf8");
    const events = await readFile(pending[1]!.spoolPath, "utf8");
    expect(transcript).not.toContain("secret-token");
    expect(transcript).not.toContain("sk-test-secret");
    expect(events).not.toContain("sub-test-secret");
    expect(transcript).not.toBe(events);
    expect(pending[0]?.lastError).not.toContain("secret-token");
    expect(pending[0]?.spoolPath).toContain(".ndjson");
    expect(pending).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: "thread_archive",
        threadId: "thread_archive",
        captureGeneration: "legacy_thread_archive",
        startSequence: 9,
        endSequence: 9,
      }),
    ]));
  });

  it("advances the durable pending checkpoint before each spool deletion", async () => {
    const uploads: string[] = [];
    const updates: Array<Record<string, unknown>> = [];
    await retryT3ArchivePending({
      brokerRequest: async (_path, init) => {
        const body = JSON.parse(String(init?.body)) as { category: string };
        uploads.push(body.category);
        return Response.json({ ok: true });
      },
      job: job(),
      pending: await pending(),
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    });

    expect(uploads).toEqual([
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ]);
    expect(updates.map((update) => (update.t3ArchivePending as unknown[]).length)).toEqual([2, 1, 0]);
    expect(updates.at(-1)).toEqual(expect.objectContaining({
      state: "verifying",
      t3ArchivePending: [],
      t3Sessions: [expect.objectContaining({
        sessionId: "thread_archive",
        cursor: 9,
        status: "failed",
        active: true,
        archiveComplete: true,
      })],
    }));
  });

  it("increments and preserves the durable pending checkpoint during an outage", async () => {
    const updates: Array<Record<string, unknown>> = [];
    await expect(retryT3ArchivePending({
      brokerRequest: async () => new Response(null, { status: 503 }),
      job: job(),
      pending: await pending(),
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    })).rejects.toThrow(/Artifact upload failed/);

    const failed = updates.at(-1);
    expect(failed).toMatchObject({
      state: "verifying",
      message: "T3 archive retry failed; unfinished chunks remain durably pending.",
    });
    expect((failed?.t3ArchivePending as Array<{ attempts: number }>)[0]?.attempts).toBe(2);
  });

  it("quarantines a missing spool chunk visibly and clears its retry marker", async () => {
    const [missing] = await pending();
    await rm(missing!.spoolPath, { force: true });
    const updates: Array<Record<string, unknown>> = [];

    await retryT3ArchivePending({
      brokerRequest: async () => Response.json({ ok: true }),
      job: job(),
      pending: [missing!],
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      state: "verifying",
      t3ArchivePending: [],
      message: "T3 archive evidence was quarantined visibly; remaining chunks will continue.",
      engineActivity: [expect.objectContaining({
        kind: "warning",
        summary: expect.stringContaining("spool file disappeared"),
      })],
    });
    expect(updates[0]?.t3Sessions).toBeUndefined();
  });

  it("quarantines a repeatedly failing archive upload after three attempts", async () => {
    const [exhausted] = await pending();
    const updates: Array<Record<string, unknown>> = [];

    await retryT3ArchivePending({
      brokerRequest: async () => new Response(null, { status: 503 }),
      job: job(),
      pending: [{ ...exhausted!, attempts: 2 }],
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    });

    expect(updates.at(-1)).toMatchObject({
      t3ArchivePending: [],
      engineActivity: [expect.objectContaining({
        kind: "warning",
        summary: expect.stringContaining("3 failed uploads"),
      })],
    });
    await expect(readFile(exhausted!.spoolPath, "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps repeated lost-evidence warnings within the job activity contract", async () => {
    const missing = (await pending()).slice(0, 2).map((entry, index) => ({
      ...entry,
      chunkId: `missing_${index}`,
      spoolPath: `${entry.spoolPath}.missing`,
    }));
    const activity = Array.from({ length: 100 }, (_, index) => ({
      id: `eng_evt_existing_${index}`,
      occurredAt: NOW,
      kind: "status" as const,
      summary: `Existing activity ${index}`,
    }));
    const updates: Array<Record<string, unknown>> = [];

    await retryT3ArchivePending({
      brokerRequest: async () => Response.json({ ok: true }),
      job: { ...job(), engineActivity: activity },
      pending: missing,
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    });

    expect(updates).toHaveLength(2);
    expect(updates.every((update) =>
      (update.engineActivity as unknown[]).length === 100)).toBe(true);
    expect(updates.at(-1)?.engineActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "eng_evt_archive_lost_missing_0" }),
      expect.objectContaining({ id: "eng_evt_archive_lost_missing_1" }),
    ]));
  });

  it("retains only unfinished chunks across success, failure, and retry", async () => {
    const firstPending = await pending();
    const updates: Array<Record<string, unknown>> = [];
    let attempt = 0;
    await expect(retryT3ArchivePending({
      brokerRequest: async (_path) => {
        attempt += 1;
        if (attempt >= 2 && attempt <= 4) return new Response(null, { status: 503 });
        return Response.json({ ok: true });
      },
      job: job(),
      pending: firstPending,
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    })).rejects.toThrow(/Artifact upload failed/);

    const unfinished = updates.at(-1)?.t3ArchivePending as T3ArchivePending[];
    expect(unfinished).toHaveLength(2);
    await expect(readFile(firstPending[0]!.spoolPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(firstPending[1]!.spoolPath, "utf8")).resolves.toContain("t3-orchestration-events");

    await retryT3ArchivePending({
      brokerRequest: async () => Response.json({ ok: true }),
      job: job(),
      pending: unfinished,
      update: async (update) => { updates.push(update as Record<string, unknown>); },
    });
    expect((updates.at(-1)?.t3ArchivePending as unknown[])).toHaveLength(0);
  });

  it("keeps the uploaded spool file when the checkpoint write fails", async () => {
    const pendingEntries = await pending();
    await expect(retryT3ArchivePending({
      brokerRequest: async () => Response.json({ ok: true }),
      job: job(),
      pending: pendingEntries,
      update: async () => { throw new Error("checkpoint store unavailable"); },
    })).rejects.toThrow("checkpoint store unavailable");
    await expect(readFile(pendingEntries[0]!.spoolPath, "utf8")).resolves.toContain('"text"');
  });

  it("does not reintroduce a chunk when spool deletion crashes after checkpointing", async () => {
    const pendingEntries = await pending();
    const updates: Array<Record<string, unknown>> = [];
    await retryT3ArchivePending({
      brokerRequest: async () => Response.json({ ok: true }),
      job: job(),
      pending: pendingEntries,
      update: async (update) => { updates.push(update as Record<string, unknown>); },
      removeSpool: async () => { throw new Error("spool cleanup interrupted"); },
    });
    expect((updates.at(-1)?.t3ArchivePending as unknown[])).toHaveLength(0);
    expect(updates.at(-1)?.t3Sessions).toEqual([
      expect.objectContaining({ sessionId: "thread_archive", active: true, archiveComplete: true }),
    ]);
    await expect(readFile(pendingEntries[0]!.spoolPath, "utf8")).resolves.toContain('"text"');
  });

  it("persists the interrupted checkpoint after the engine signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("engine turn aborted by Stop now"));
    const uploads: string[] = [];
    const progress = {
      ...progressWithSecrets(),
      phase: "event" as const,
      status: "running" as const,
      t3Session: { ...session(), status: "running" as const, active: true },
    };

    const checkpoint = await persistInterruptedT3Checkpoint({
      brokerRequest: async (_path, init) => {
        const body = JSON.parse(String(init?.body)) as { category: string };
        uploads.push(body.category);
        return Response.json({ ok: true });
      },
      job: job(),
      progress,
    });

    expect(uploads).toEqual([
      "t3-transcript",
      "t3-orchestration-events",
      "t3-session-rollup",
    ]);
    expect(checkpoint).toMatchObject({
      state: "blocked",
      control: "operator",
      engineSessionId: "thread_archive",
      engineSessionResumable: true,
      t3Automation: { mode: "paused", cursor: 9 },
      t3ArchivePending: [],
    });
  });
});

function job(): ClaimedJob {
  return {
    id: "job_archive",
    attempts: 1,
    state: "verifying",
    incident: { id: "incident_archive" },
    t3Sessions: [{ ...session(), archiveComplete: false, active: true }],
  } as unknown as ClaimedJob;
}

async function pending(): Promise<T3ArchivePending[]> {
  return pendingFor(
    progressWithSecrets(),
    new Error("upload failed"),
  );
}

async function pendingFor(
  progress: EngineSessionProgress,
  error: Error,
): Promise<T3ArchivePending[]> {
  const root = await mkdtemp(join(tmpdir(), "faultline-t3-archive-"));
  spoolRoots.push(root);
  return t3ProgressArchivePending(progress, error, root);
}

function progressWithSecrets(): EngineSessionProgress {
  return {
    adapterId: "t3",
    sessionId: "thread_archive",
    phase: "failed",
    status: "failed",
    cursor: 9,
    eventStream: "event stream",
    t3Transcript: JSON.stringify({ text: "Bearer secret-token", api_key: "sk-test-secret" }),
    t3OrchestrationEvents: JSON.stringify({ payload: { subscription_token: "sub-test-secret" } }),
    t3Environment: {
      environmentId: "env_archive",
      endpoint: "https://t3.example.test",
      platform: { os: "linux", arch: "x64" },
      capabilities: { repositoryIdentity: true },
      status: "available",
      observedAt: NOW,
    },
    t3Project: {
      environmentId: "env_archive",
      projectId: "project_archive",
      workspaceRoot: "/tmp/archive",
      observedAt: NOW,
    },
    t3Session: session(),
  };
}

function session(): T3SessionReference {
  return {
    sessionId: "thread_archive",
    environmentId: "env_archive",
    projectId: "project_archive",
    threadId: "thread_archive",
    adapterId: "t3",
    accountId: "provider_archive",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    worktreePath: "/tmp/archive",
    routeSelectionId: "route_archive",
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    status: "failed",
    active: false,
    cursor: 9,
    cursorState: "continuous",
    gapDetected: false,
    archiveComplete: true,
    startedAt: NOW,
    endedAt: NOW,
    t3Url: "https://t3.example.test",
  };
}
