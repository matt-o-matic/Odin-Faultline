import { ClaimedJobUpdateSchema } from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { submitWorkerJobUpdate, updateWorkerJob } from "./worker-update.js";
import type { ActiveJob } from "./worker-support.js";

describe("worker job updates", () => {
  it("delivers verification feedback above the former 2 KB limit", async () => {
    const detail = `full-suite verification failed: ${"x".repeat(2_100)}`;
    const activeJobs = new Map([[
      "job_fixture",
      {
        controller: new AbortController(),
        claimAttempt: 1,
        leaseExpiresAt: Date.now() + 60_000,
      },
    ]]);

    await expect(updateWorkerJob({
      brokerRequest: async (_path, init) => {
        const parsed = ClaimedJobUpdateSchema.parse(JSON.parse(String(init?.body)));
        return Response.json(parsed);
      },
      activeJobs,
      jobId: "job_fixture",
      update: {
        state: "failed",
        message: detail,
        failureCheckpoint: {
          stage: "verification",
          recoverableFrom: "verification",
          failedAt: "2026-08-08T22:20:12.829Z",
          detail,
        },
      },
    })).resolves.toMatchObject({
      message: detail,
      failureCheckpoint: { detail },
    });
  });

  it("preserves the broker's safe validation detail in update failures", async () => {
    const activeJobs = new Map([[
      "job_fixture",
      {
        controller: new AbortController(),
        claimAttempt: 1,
        leaseExpiresAt: Date.now() + 60_000,
      },
    ]]);

    await expect(updateWorkerJob({
      brokerRequest: async () => Response.json({
        error: "Invalid job update",
        issues: [{ path: ["failureCheckpoint", "detail"], message: "Too big" }],
      }, { status: 400 }),
      activeJobs,
      jobId: "job_fixture",
      update: { state: "failed" },
    })).rejects.toThrow(
      /Invalid job update.*failureCheckpoint.*detail.*Too big/,
    );
  });
});

describe("throttled job updates", () => {
  afterEach(() => vi.useRealTimers());

  const activeRun = () => new Map<string, ActiveJob>([[
    "job_fixture",
    {
      controller: new AbortController(),
      claimAttempt: 1,
      leaseExpiresAt: Date.now() + 600_000,
    },
  ]]);

  it("waits out a 429 instead of failing the run", async () => {
    vi.useFakeTimers();
    const activeJobs = activeRun();
    const attempts: number[] = [];
    const update = updateWorkerJob({
      brokerRequest: async (_path, init) => {
        attempts.push(Date.now());
        if (attempts.length === 1) {
          return Response.json(
            { error: "Request rate limit exceeded" },
            { status: 429, headers: { "retry-after": "12" } },
          );
        }
        return Response.json({ id: "job_fixture", ...JSON.parse(String(init?.body)) });
      },
      activeJobs,
      jobId: "job_fixture",
      update: { state: "running-engine", message: "T3 snapshot progress persisted." },
    });
    await vi.advanceTimersByTimeAsync(12_000);

    await expect(update).resolves.toMatchObject({ state: "running-engine" });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(12_000);
    expect(activeJobs.get("job_fixture")?.controller.signal.aborted).toBe(false);
  });

  it("retries a saturated broker no sooner than the pacing interval", async () => {
    vi.useFakeTimers();
    const attempts: number[] = [];
    const update = updateWorkerJob({
      brokerRequest: async () => {
        attempts.push(Date.now());
        return attempts.length === 1
          ? Response.json({ error: "saturated" }, { status: 503, headers: { "retry-after": "1" } })
          : Response.json({ id: "job_fixture", state: "running-engine" });
      },
      activeJobs: activeRun(),
      jobId: "job_fixture",
      update: { state: "running-engine" },
    });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(update).resolves.toMatchObject({ state: "running-engine" });
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(5_000);
  });

  it("gives up once the broker keeps refusing for two minutes", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const update = updateWorkerJob({
      brokerRequest: async () => {
        attempts += 1;
        return Response.json(
          { error: "Request rate limit exceeded" },
          { status: 429, headers: { "retry-after": "60" } },
        );
      },
      activeJobs: activeRun(),
      jobId: "job_fixture",
      update: { state: "running-engine" },
    });
    const outcome = update.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(180_000);

    await expect(outcome).resolves.toMatch(/Unable to update job job_fixture \(429\)/);
    expect(attempts).toBe(3);
  });

  it("keeps a submitted update when its caller stops waiting", async () => {
    vi.useFakeTimers();
    const activeJobs = activeRun();
    const sent: string[] = [];
    const caller = new AbortController();
    const waiting = submitWorkerJobUpdate({
      brokerRequest: async (_path, init) => {
        sent.push(String(init?.body));
        return Response.json({ id: "job_fixture", state: "running-engine" });
      },
      activeJobs,
      jobId: "job_fixture",
      update: { state: "running-engine", message: "activity" },
      signal: caller.signal,
    });
    const outcome = waiting.catch(() => "stopped waiting");
    caller.abort();
    await expect(outcome).resolves.toBe("stopped waiting");
    await vi.advanceTimersByTimeAsync(1);
    await activeJobs.get("job_fixture")?.updates?.drain();

    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({ message: "activity", claimAttempt: 1 });
  });
});
