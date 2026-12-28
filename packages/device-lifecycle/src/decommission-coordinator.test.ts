import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DecommissionAgentUpdate,
  DecommissionCleanupAuthorization,
  DecommissionRequest,
} from "@faultline/contracts";
import {
  DecommissionCoordinator,
  type DecommissionCleanupScheduler,
  type DecommissionStatusReporter,
  type DecommissionWorkloadControl,
} from "./decommission-coordinator.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("DecommissionCoordinator", () => {
  it("returns from a drain request immediately, pauses new work, and schedules cleanup after activity reaches zero", async () => {
    const fixture = await coordinatorFixture([1, 0]);
    const result = await fixture.coordinator.handle(decommissionPayload("drain"));

    expect(result).toMatchObject({
      state: "succeeded",
      result: { state: "draining" },
    });
    expect(result.brokerFinalized).toBeUndefined();
    await fixture.coordinator.waitForIdle();
    expect(fixture.workload.pauseNewWork).toHaveBeenCalledOnce();
    expect(fixture.workload.abortActiveOperations).not.toHaveBeenCalled();
    expect(fixture.workload.flush).toHaveBeenCalledOnce();
    expect(fixture.reporter.report).toHaveBeenCalledWith(
      "dcm_test",
      expect.objectContaining({ state: "ready_for_revocation" }),
    );
    expect(fixture.cleanup.schedule).toHaveBeenCalledOnce();
  });

  it("cancels a pending drain and resumes work before revocation", async () => {
    const fixture = await coordinatorFixture([1, 1, 1]);
    await fixture.coordinator.handle(decommissionPayload("drain"));
    const cancelled = await fixture.coordinator.cancel({
      type: "device.decommission.cancel",
      data: { decommissionRequestId: "dcm_test" },
    });
    await fixture.coordinator.waitForIdle();

    expect(cancelled.state).toBe("succeeded");
    expect(fixture.workload.resumeWork).toHaveBeenCalledWith("dcm_test");
    expect(fixture.reporter.report).not.toHaveBeenCalled();
    expect(fixture.cleanup.schedule).not.toHaveBeenCalled();
  });

  it("interrupts active work for force removal and skips a terminal command report after broker revocation", async () => {
    const fixture = await coordinatorFixture([3]);
    const result = await fixture.coordinator.handle(decommissionPayload("force"));

    expect(result).toMatchObject({
      state: "succeeded",
      brokerFinalized: true,
      result: { cleanupAuthorized: true },
    });
    expect(fixture.workload.abortActiveOperations).toHaveBeenCalledOnce();
    expect(fixture.cleanup.schedule).toHaveBeenCalledOnce();
  });
});

async function coordinatorFixture(activeCounts: number[]) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-decommission-"));
  directories.push(directory);
  let index = 0;
  const workload: DecommissionWorkloadControl = {
    pauseNewWork: vi.fn(async () => undefined),
    resumeWork: vi.fn(async () => undefined),
    activeOperations: vi.fn(async () =>
      activeCounts[Math.min(index++, activeCounts.length - 1)] ?? 0),
    flush: vi.fn(async () => undefined),
    abortActiveOperations: vi.fn(async () => undefined),
  };
  const authorization: DecommissionCleanupAuthorization = {
    decommissionRequestId: "dcm_test",
    authorized: true,
    removeWorktrees: false,
    removeMetadata: true,
    revokedEndpointIds: ["dev_test"],
  };
  const reporter: DecommissionStatusReporter = {
    report: vi.fn(async (_requestId: string, update: DecommissionAgentUpdate) => {
      if (update.state === "failed") {
        const failed: DecommissionRequest = {
          schemaVersion: 1,
          decommissionRequestId: "dcm_test",
          organizationId: "org_test",
          deviceId: "dvc_test",
          mode: "drain",
          removeWorktrees: false,
          removeMetadata: true,
          state: "failed",
          requestedBy: "test",
          requestedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          failureDetail: update.failureDetail,
        };
        return failed;
      }
      return authorization;
    }),
  };
  const cleanup: DecommissionCleanupScheduler = {
    schedule: vi.fn(async () => undefined),
  };
  return {
    workload,
    reporter,
    cleanup,
    coordinator: new DecommissionCoordinator({
      statePath: join(directory, "decommission.json"),
      workload,
      reporter,
      cleanup,
      pollIntervalMs: 10,
    }),
  };
}

function decommissionPayload(mode: "force" | "drain") {
  return {
    type: "device.decommission" as const,
    data: {
      decommissionRequestId: "dcm_test",
      mode,
      removeWorktrees: false,
      removeMetadata: true,
    },
  };
}
