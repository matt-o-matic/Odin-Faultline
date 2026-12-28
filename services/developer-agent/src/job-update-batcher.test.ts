import type { InvestigationJob, JobUpdate } from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobUpdateBatcher, mergeJobUpdates } from "./job-update-batcher.js";

function recordingSender() {
  const sent: Array<{ at: number; update: JobUpdate }> = [];
  const send = async (update: JobUpdate) => {
    sent.push({ at: Date.now(), update });
    return { id: "job_fixture", state: update.state } as InvestigationJob;
  };
  return { sent, send };
}

describe("job update pacing", () => {
  afterEach(() => vi.useRealTimers());

  it("sends at most one request per interval and merges what arrives between", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T14:24:00.000Z"));
    const { sent, send } = recordingSender();
    const batcher = new JobUpdateBatcher(send, 5_000);
    const settled: Array<Promise<unknown>> = [];
    // One busy T3 run produced 26 updates in ten seconds.
    for (let index = 0; index < 26; index += 1) {
      settled.push(batcher.submit({
        state: "running-engine",
        message: `activity ${index}`,
      }));
      await vi.advanceTimersByTimeAsync(385);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all(settled);

    expect(sent.length).toBeLessThanOrEqual(3);
    for (let index = 1; index < sent.length; index += 1) {
      expect(sent[index]!.at - sent[index - 1]!.at).toBeGreaterThanOrEqual(5_000);
    }
    expect(sent.at(-1)!.update.message).toBe("activity 25");
  });

  it("keeps every state transition in its own request, in order", async () => {
    vi.useFakeTimers();
    const { sent, send } = recordingSender();
    const batcher = new JobUpdateBatcher(send, 5_000);
    const results = Promise.all([
      batcher.submit({ state: "running-engine", message: "turn started" }),
      batcher.submit({ state: "running-engine", message: "tool call" }),
      batcher.submit({ state: "verifying", message: "running checks" }),
      batcher.submit({ state: "verifying", message: "npm test" }),
      batcher.submit({ state: "complete", message: "done" }),
    ]);
    await vi.advanceTimersByTimeAsync(20_000);
    const jobs = await results;

    expect(sent.map((entry) => entry.update.state))
      .toEqual(["running-engine", "verifying", "complete"]);
    expect(sent.map((entry) => entry.update.message))
      .toEqual(["tool call", "npm test", "done"]);
    expect(jobs.map((job) => job?.state)).toEqual([
      "running-engine", "running-engine", "verifying", "verifying", "complete",
    ]);
  });

  it("fails only the callers whose request failed", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const batcher = new JobUpdateBatcher(async (update) => {
      calls += 1;
      if (calls === 1) throw new Error("broker refused the update");
      return { id: "job_fixture", state: update.state } as InvestigationJob;
    }, 5_000);
    const first = batcher.submit({ state: "running-engine" });
    const firstOutcome = first.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(1);
    const second = batcher.submit({ state: "running-engine" });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(firstOutcome).resolves.toBe("broker refused the update");
    await expect(second).resolves.toMatchObject({ state: "running-engine" });
  });

  it("drains pending updates before the station releases a run", async () => {
    vi.useFakeTimers();
    const { sent, send } = recordingSender();
    const batcher = new JobUpdateBatcher(send, 5_000);
    void batcher.submit({ state: "running-engine", message: "first" });
    await vi.advanceTimersByTimeAsync(1);
    void batcher.submit({ state: "running-engine", message: "late activity" });
    let drained = false;
    const drain = batcher.drain().then(() => { drained = true; });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(drained).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await drain;
    expect(sent.map((entry) => entry.update.message)).toEqual(["first", "late activity"]);
  });
});

describe("job update merging", () => {
  it("applies later values without clearing fields the later update omits", () => {
    expect(mergeJobUpdates(
      { state: "running-engine", message: "progress", t3EventCursor: 4, pendingEngineFollowUp: null },
      { state: "running-engine", t3EventCursor: 9, t3ArchivePending: [] },
    )).toEqual({
      state: "running-engine",
      message: "progress",
      t3EventCursor: 9,
      pendingEngineFollowUp: null,
      t3ArchivePending: [],
    });
  });

  it("unions the collections the broker merges by identity", () => {
    const reference = (externalId: string, title: string) => ({
      adapterId: "github" as const,
      kind: "issue" as const,
      externalId,
      url: `https://github.com/acme/app/issues/${externalId}`,
      status: "OPEN",
      title,
      organizationId: "org_initial",
    });
    const session = (sessionId: string, status: "running" | "completed") => ({
      sessionId,
      status,
    });
    const merged = mergeJobUpdates(
      {
        state: "running-engine",
        providerReferences: [reference("1", "old"), reference("2", "kept")],
        t3Sessions: [session("thread_a", "running")] as never,
      },
      {
        state: "running-engine",
        providerReferences: [reference("1", "new")],
        t3Sessions: [session("thread_b", "running"), session("thread_a", "completed")] as never,
      },
    );
    expect(merged.providerReferences?.map((entry) => [entry.externalId, entry.title]))
      .toEqual([["2", "kept"], ["1", "new"]]);
    expect(merged.t3Sessions?.map((entry) => [entry.sessionId, entry.status]))
      .toEqual([["thread_b", "running"], ["thread_a", "completed"]]);
  });
});
