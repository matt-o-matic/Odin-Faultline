import { describe, expect, it, vi } from "vitest";
import { acceptWorkerJob } from "./worker-accept.js";
import type { ActiveJob, ClaimedJob } from "./worker-support.js";

describe("acceptWorkerJob", () => {
  it("rejects a broker claim without an authoritative lease deadline", async () => {
    const activeJobs = new Map<string, ActiveJob>();
    const execute = vi.fn();

    await expect(acceptWorkerJob({
      jobId: "job_missing_lease",
      maximumConcurrency: 1,
      activeJobs,
      resourceCapacityAvailable: async () => true,
      brokerRequest: async () => Response.json(job()),
      execute,
      setFailure: vi.fn(),
    })).rejects.toThrow(/without a valid lease expiry/i);

    expect(activeJobs.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("records the broker lease deadline exactly before starting work", async () => {
    const activeJobs = new Map<string, ActiveJob>();
    const leaseExpiresAt = "2026-08-18T20:00:00.000Z";
    const execute = vi.fn(async () => undefined);

    await expect(acceptWorkerJob({
      jobId: "job_valid_lease",
      maximumConcurrency: 1,
      activeJobs,
      resourceCapacityAvailable: async () => true,
      brokerRequest: async () => Response.json(job({ leaseExpiresAt })),
      execute,
      setFailure: vi.fn(),
    })).resolves.toBe(true);

    expect(activeJobs.get("job_valid_lease")?.leaseExpiresAt)
      .toBe(Date.parse(leaseExpiresAt));
    expect(execute).toHaveBeenCalledOnce();
  });
});

function job(overrides: Partial<ClaimedJob> = {}): ClaimedJob {
  return {
    id: "job_valid_lease",
    organizationId: "org_test",
    incidentId: "incident_test",
    state: "claimed",
    attempts: 1,
    createdAt: "2026-08-18T19:00:00.000Z",
    updatedAt: "2026-08-18T19:00:00.000Z",
    incident: { id: "incident_test" },
    ...overrides,
  } as ClaimedJob;
}
