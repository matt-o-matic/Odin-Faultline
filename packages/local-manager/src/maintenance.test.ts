import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import {
  LocalMaintenanceController,
  type LocalMaintenanceExecutor,
} from "./maintenance.js";
import { LocalStatusRepository } from "./status-repository.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("LocalMaintenanceController", () => {
  it("requires an active macOS installation and supported executor for hardware protection", async () => {
    const { repository, executor, status } = await fixture();
    executor.hardwareUpgrade = vi.fn();
    executor.hardwareUpgradeStatus = vi.fn();
    const controller = new LocalMaintenanceController(repository, executor);
    await expect(controller.hardwareUpgrade()).rejects.toThrow(/supported macOS/);
    expect(executor.hardwareUpgrade).not.toHaveBeenCalled();
    await repository.write({ ...status, platform: { ...status.platform, os: "macos" }, enrollmentState: "identity_mismatch" });
    await expect(controller.hardwareUpgrade()).rejects.toThrow(/re-enrollment/);
    expect(executor.hardwareUpgrade).not.toHaveBeenCalled();
  });

  it("preserves incomplete hardware progress and blocks other lifecycle mutations until it returns", async () => {
    const { repository, executor, status } = await fixture();
    await repository.write({ ...status, platform: { ...status.platform, os: "macos" } });
    const progress = {
      operationId: "hwu_test",
      phase: "waiting-endpoints" as const,
      binding: "hardware" as const,
      endpoints: [],
      needsElevation: false,
      detail: "Waiting for Intake to connect.",
    };
    let finish!: () => void;
    executor.hardwareUpgrade = vi.fn(() => new Promise<typeof progress>((resolve) => {
      finish = () => resolve(progress);
    }));
    executor.hardwareUpgradeStatus = vi.fn(async () => progress);
    const controller = new LocalMaintenanceController(repository, executor);
    const operation = controller.hardwareUpgrade();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    await expect(controller.repair({})).rejects.toThrow(/hardware upgrade is already running/);
    await expect(controller.reconcileUpdate()).rejects.toThrow(/hardware upgrade is already running/);
    await expect(controller.remove({ removeWorktrees: false, removeMetadata: true, allowOffline: false })).rejects.toThrow(/hardware upgrade is already running/);
    await expect(controller.hardwareUpgradeStatus()).resolves.toEqual(progress);
    finish();
    await expect(operation).resolves.toEqual(progress);
    await expect(controller.reconcileUpdate()).resolves.toMatchObject({ operation: "update" });
  });

  it("runs only installed-role repair and reports the refreshed safe status", async () => {
    const { repository, executor } = await fixture();
    const controller = new LocalMaintenanceController(repository, executor);

    await expect(controller.repair({ roles: ["developer"] })).resolves
      .toMatchObject({
        operation: "repair",
        message: expect.stringContaining("rep_fixed"),
        repair: {
          operationId: "rep_fixed",
          roles: ["developer"],
          resumed: false,
        },
      });
    expect(executor.repair).toHaveBeenCalledWith(["developer"]);
    await expect(controller.repair({ roles: ["intake"] })).rejects
      .toThrow(/not installed/i);
  });

  it("passes only validated cleanup choices and blocks overlapping work", async () => {
    const { repository, executor } = await fixture();
    let finishRepair!: () => void;
    vi.mocked(executor.repair).mockImplementation(() =>
      new Promise((resolve) => {
        finishRepair = () => resolve({
          operationId: "rep_slow",
          roles: ["developer"],
          resumed: false,
        });
      }));
    const controller = new LocalMaintenanceController(repository, executor);
    const repair = controller.repair({ roles: ["developer"] });
    await vi.waitFor(() => expect(finishRepair).toBeTypeOf("function"));

    await expect(controller.remove({
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: true,
    })).rejects.toThrow(/repair is already running/i);
    finishRepair();
    await repair;
    await controller.remove({
      endpointRole: "developer",
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: true,
    });
    expect(executor.remove).toHaveBeenCalledWith({
      endpointRole: "developer",
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: true,
    });
  });

  it("requires re-enrollment instead of repair for identity mismatch", async () => {
    const { repository, executor, status } = await fixture();
    await repository.write({
      ...status,
      enrollmentState: "identity_mismatch",
    });
    const controller = new LocalMaintenanceController(repository, executor);

    await expect(controller.repair({})).rejects
      .toThrow(/re-enrollment is required/i);
    expect(executor.repair).not.toHaveBeenCalled();
  });
});

async function fixture(): Promise<{
  repository: LocalStatusRepository;
  executor: LocalMaintenanceExecutor;
  status: LocalDeviceStatusProjection;
}> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-maintenance-"));
  temporaryDirectories.push(directory);
  const repository = new LocalStatusRepository(join(directory, "status.json"));
  const status = testStatus();
  await repository.write(status);
  const executor: LocalMaintenanceExecutor = {
    repair: vi.fn(async (roles = ["developer"]) => ({
      operationId: "rep_fixed",
      roles: [...roles],
      resumed: false,
    })),
    reconcileUpdate: vi.fn(async () => undefined),
    remove: vi.fn(async () => ({
      brokerNotified: false,
      localCleanupStarted: true,
      detail: "Local cleanup started; remove the stale Device in the Hub.",
    })),
  };
  return { repository, executor, status };
}

function testStatus(): LocalDeviceStatusProjection {
  return {
    schemaVersion: 1,
    deviceId: "dvc_maintenance",
    hostname: "workstation",
    friendlyName: "Workstation",
    platform: { os: "windows", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "hardware_bound",
    assuranceProvider: "windows_tpm",
    managerVersion: "1.0.0",
    updateState: "healthy",
    endpoints: [{
      role: "developer",
      installed: true,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "1.0.0",
      connectionState: "online",
      capabilitySummary: [],
    }],
    brokerOrigin: "https://faultline.test/",
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
  };
}
