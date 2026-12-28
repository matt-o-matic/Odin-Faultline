import { afterEach, describe, expect, it, vi } from "vitest";
import { executeWorkerJob } from "./worker-execution.js";
import { submitWorkerJobUpdate } from "./worker-update.js";
import type { ActiveJob, BrokerRequest, ClaimedJob } from "./worker-support.js";

describe("worker job execution", () => {
  afterEach(() => vi.useRealTimers());

  it("sends paced updates before releasing the run", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const activeJobs = new Map<string, ActiveJob>([[
      "job_fixture",
      { controller, claimAttempt: 1, leaseExpiresAt: Date.now() + 600_000 },
    ]]);
    const sent: Array<{ message?: string; stillActive: boolean }> = [];
    const brokerRequest: BrokerRequest = async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as { state: string; message?: string };
      sent.push({ message: body.message, stillActive: activeJobs.has("job_fixture") });
      return Response.json({ id: "job_fixture", state: body.state });
    };
    const update = (jobId: string, value: Parameters<typeof submitWorkerJobUpdate>[0]["update"]) =>
      submitWorkerJobUpdate({ brokerRequest, activeJobs, jobId, update: value });

    const execution = executeWorkerJob({
      job: { id: "job_fixture", attempts: 1 } as ClaimedJob,
      controller,
      executionLimitMinutes: 360,
      activeJobs,
      brokerRequest,
      run: async () => {
        await update("job_fixture", { state: "running-engine", message: "turn started" });
        // Activity arriving just before the run returns is still waiting
        // for the next paced request.
        void update("job_fixture", { state: "running-engine", message: "final activity" });
      },
      update,
      publishInvestigationComment: async () => undefined,
      setLastFailure: () => undefined,
      setLastRunAt: () => undefined,
      progressFor: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await execution;

    expect(sent).toEqual([
      { message: "turn started", stillActive: true },
      { message: "final activity", stillActive: true },
    ]);
    expect(activeJobs.has("job_fixture")).toBe(false);
  });
});
