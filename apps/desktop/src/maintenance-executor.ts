import { resolve } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import {
  executeEmergencyRemoval,
  installationRecordPath,
  readInstallationRecord,
  requestDeviceUpdateReconciliation,
  readDeviceHardwareUpgradeStatus,
  upgradeDeviceHardware,
  stageAndExecuteDeviceRepair,
  type ReleaseTrustValue,
} from "@faultline/device-lifecycle";
import type {
  LocalMaintenanceExecutor,
  LocalRemovalRequest,
} from "@faultline/local-manager";
import {
  assertPathContained,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import { DesktopLifecycleLauncher } from "./cleanup-launcher.js";
import type { PrivilegeNarrator } from "./privilege-narration.js";

export class DesktopMaintenanceExecutor
implements LocalMaintenanceExecutor {
  private readonly recordPath: string;

  constructor(
    paths: FaultlinePlatformPaths,
    private readonly payloadRoot: string,
    private readonly trust: Readonly<Record<string, ReleaseTrustValue>>,
    launcher?: DesktopLifecycleLauncher,
    privilegeNarrator?: PrivilegeNarrator,
  ) {
    this.recordPath = installationRecordPath(paths, "user");
    this.launcher = launcher ?? new DesktopLifecycleLauncher(
      undefined,
      undefined,
      undefined,
      undefined,
      privilegeNarrator,
    );
  }

  private readonly launcher: DesktopLifecycleLauncher;

  hardwareUpgrade() {
    return upgradeDeviceHardware({
      installationRecordPath: this.recordPath,
      payloadRoot: this.payloadRoot,
      trust: this.trust,
      executeStaged: (staged) => this.launcher.hardwareUpgrade(staged),
    });
  }

  hardwareUpgradeStatus() {
    return readDeviceHardwareUpgradeStatus(this.recordPath, {
      payloadRoot: this.payloadRoot,
      trust: this.trust,
    });
  }

  async repair(
    roles?: readonly DeviceRole[],
  ): ReturnType<LocalMaintenanceExecutor["repair"]> {
    const record = await readInstallationRecord(this.recordPath);
    const selected = roles
      ? [...new Set(roles)]
      : record.endpoints.map((endpoint) => endpoint.role);
    const privileged = selected.includes("intake");
    const result = await stageAndExecuteDeviceRepair({
      installationRecordPath: this.recordPath,
      payloadRoot: this.payloadRoot,
      roles: selected,
      trust: this.trust,
      operationBase: assertPathContained(
        resolve(record.paths.user.data, "lifecycle", "repairs"),
        record.paths.user.data,
      ),
      ...(privileged
        ? {
            executeStaged: (staged) => this.launcher.repair(staged),
          }
        : {}),
    });
    return {
      operationId: result.operationId,
      roles: result.roles,
      resumed: result.resumed,
    };
  }

  async reconcileUpdate(): Promise<void> {
    await requestDeviceUpdateReconciliation(this.recordPath);
  }

  async remove(
    input: LocalRemovalRequest,
  ): ReturnType<LocalMaintenanceExecutor["remove"]> {
    return executeEmergencyRemoval(this.recordPath, input, {
      launch: (staged) => this.launcher.launch(staged),
    });
  }
}
