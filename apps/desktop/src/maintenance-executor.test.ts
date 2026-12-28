import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInstallationRecord } from "@faultline/device-lifecycle";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { DesktopLifecycleLauncher } from "./cleanup-launcher.js";
import { DesktopMaintenanceExecutor } from "./maintenance-executor.js";

const lifecycle = vi.hoisted(() => ({
  readInstallationRecord: vi.fn(),
  stageAndExecuteDeviceRepair: vi.fn(),
}));

vi.mock("@faultline/device-lifecycle", async (importOriginal) => ({
  ...await importOriginal<typeof import("@faultline/device-lifecycle")>(),
  readInstallationRecord: lifecycle.readInstallationRecord,
  stageAndExecuteDeviceRepair: lifecycle.stageAndExecuteDeviceRepair,
}));

beforeEach(() => {
  lifecycle.readInstallationRecord.mockReset();
  lifecycle.stageAndExecuteDeviceRepair.mockReset();
});

describe("DesktopMaintenanceExecutor", () => {
  it("stages a dual-role repair in the owning user's lifecycle directory", async () => {
    const paths = testPaths();
    lifecycle.readInstallationRecord.mockResolvedValue({
      endpoints: [
        { role: "developer" },
        { role: "intake" },
      ],
      paths,
    } as DeviceInstallationRecord);
    lifecycle.stageAndExecuteDeviceRepair.mockResolvedValue({
      operationId: "rep_dual_role",
      statePath: resolve(paths.user.data, "repair-state.json"),
      roles: ["developer", "intake"],
      resumed: false,
    });
    const launcher = new DesktopLifecycleLauncher("darwin");
    const executor = new DesktopMaintenanceExecutor(
      paths,
      "/Applications/Faultline.app/Contents/Resources/device-payload",
      { test: "public-key" },
      launcher,
    );

    await executor.repair();

    expect(lifecycle.stageAndExecuteDeviceRepair).toHaveBeenCalledWith(
      expect.objectContaining({
        roles: ["developer", "intake"],
        operationBase: resolve(paths.user.data, "lifecycle", "repairs"),
        executeStaged: expect.any(Function),
      }),
    );
  });
});

function testPaths(): FaultlinePlatformPaths {
  const user = "/Users/owner/Library/Application Support/Faultline";
  const machine = "/Library/Application Support/Faultline";
  return {
    platform: "macos",
    supervision: {
      developerRegistrationRoot: "/Users/owner/Library/LaunchAgents",
      intakeRegistrationRoot: "/Library/LaunchDaemons",
    },
    user: {
      root: user,
      config: resolve(user, "config"),
      data: resolve(user, "data"),
      logs: "/Users/owner/Library/Logs/Faultline",
      runtime: resolve(user, "runtime"),
      developerInstall: resolve(user, "app"),
      worktrees: resolve(user, "worktrees"),
    },
    machine: {
      install: machine,
      config: resolve(machine, "config"),
      data: resolve(machine, "data"),
      logs: "/Library/Logs/Faultline",
      runtime: resolve(machine, "runtime"),
    },
  };
}
