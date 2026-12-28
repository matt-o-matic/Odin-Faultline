import { resolve } from "node:path";
import { lstat } from "node:fs/promises";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import type { DeviceInstallationRecord } from "./installation-record.js";
import { LinuxSystemdAdapter } from "./linux-systemd.js";
import { MacosLaunchdAdapter } from "./macos-launchd.js";
import {
  ManagedServiceController,
  type ServicePlatformAdapter,
} from "./managed-service-controller.js";
import type { PlatformCommandRunner } from "./platform-command.js";
import { WindowsServiceAdapter } from "./windows-services.js";

export interface PlatformServiceControllerOptions {
  paths: FaultlinePlatformPaths;
  nodePath?: string;
  nodePaths?: Partial<Record<import("@faultline/contracts").DeviceRole, string>>;
  commandRunner?: PlatformCommandRunner;
  fetch?: typeof fetch;
  linuxDeveloperUserLabel?: string;
  linuxDeveloperUserId?: number;
  macosUserId?: number;
  windowsInteractiveAccount?: string;
}

export function createPlatformServiceController(
  options: PlatformServiceControllerOptions,
): ManagedServiceController {
  return new ManagedServiceController({
    statePaths: {
      developer: resolve(options.paths.user.data, "developer", "service-state.json"),
      intake: resolve(options.paths.machine.data, "intake", "service-state.json"),
    },
    stateOwnerIds: {
      ...((options.paths.platform === "macos" && options.macosUserId !== undefined)
        ? {
            developer: options.macosUserId,
            intake: 0,
          }
        : {}),
      ...((options.paths.platform === "linux"
        && options.linuxDeveloperUserId !== undefined)
        ? { developer: options.linuxDeveloperUserId }
        : {}),
    },
    nodePath: options.nodePath,
    nodePaths: options.nodePaths,
    adapter: platformAdapter(options),
    fetch: options.fetch,
  });
}

export async function installedServiceContext(
  record: DeviceInstallationRecord,
): Promise<Partial<PlatformServiceControllerOptions>> {
  const developer = record.endpoints.find((endpoint) =>
    endpoint.role === "developer");
  if (record.paths.platform === "linux") {
    if (!developer) return {};
    const root = await lstat(record.paths.user.root);
    if (!root.isDirectory() || root.isSymbolicLink() || root.uid <= 0) {
      throw new Error("The installed Linux owning-user directory is invalid.");
    }
    const userId = developer?.owningUserId ?? root.uid;
    const userName = developer?.owningUserLabel;
    if (userId !== root.uid || !userName) {
      throw new Error(
        "The installed Linux owning-user service context is unavailable.",
      );
    }
    return {
      linuxDeveloperUserLabel: userName,
      linuxDeveloperUserId: userId,
    };
  }
  if (record.paths.platform !== "macos") return {};
  const owner = record.endpoints.find((endpoint) =>
    endpoint.owningUserLabel && endpoint.owningUserId !== undefined
  ) ?? record.endpoints.find((endpoint) => endpoint.owningUserLabel);
  const root = await lstat(record.paths.user.root);
  if (!root.isDirectory() || root.isSymbolicLink() || root.uid <= 0) {
    throw new Error("The installed macOS owning-user directory is invalid.");
  }
  const userId = owner?.owningUserId ?? root.uid;
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("The installed macOS owning-user service context is unavailable.");
  }
  return { macosUserId: userId };
}

function platformAdapter(
  options: PlatformServiceControllerOptions,
): ServicePlatformAdapter {
  if (options.paths.platform === "windows") {
    return new WindowsServiceAdapter({
      commandRunner: options.commandRunner,
      interactiveAccount: options.windowsInteractiveAccount,
    });
  }
  if (options.paths.platform === "macos") {
    return new MacosLaunchdAdapter({
      userAgentDirectory: options.paths.supervision.developerRegistrationRoot,
      machineDaemonDirectory: options.paths.supervision.intakeRegistrationRoot,
      machineDataDirectory: options.paths.machine.data,
      userId: options.macosUserId,
      commandRunner: options.commandRunner,
    });
  }
  return new LinuxSystemdAdapter({
    userUnitDirectory: options.paths.supervision.developerRegistrationRoot,
    machineUnitDirectory: options.paths.supervision.intakeRegistrationRoot,
    developerUserLabel: options.linuxDeveloperUserLabel,
    developerUserId: options.linuxDeveloperUserId,
    commandRunner: options.commandRunner,
  });
}
