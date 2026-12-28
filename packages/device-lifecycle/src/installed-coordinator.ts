import { dirname, posix, resolve, win32 } from "node:path";
import type { CommandExecutionResult } from "@faultline/agent-runtime";
import type {
  CommandPayload,
  DecommissionCleanupAuthorization,
  DeviceRole,
} from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import {
  LifecycleProcessScheduler,
  type DeviceCleanupPlan,
} from "./cleanup-runner.js";
import {
  DecommissionCoordinator,
  HttpDecommissionStatusReporter,
  type DecommissionWorkloadControl,
} from "./decommission-coordinator.js";
import {
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { installedLifecycleRuntime } from "./device-update-files.js";

type DecommissionPayload = Extract<CommandPayload, { type: "device.decommission" }>;
type DecommissionCancelPayload = Extract<CommandPayload, { type: "device.decommission.cancel" }>;

export interface InstalledDecommissionController {
  handle(payload: DecommissionPayload): Promise<CommandExecutionResult>;
  cancel(payload: DecommissionCancelPayload): Promise<CommandExecutionResult>;
  resumePending(): Promise<boolean>;
  waitForIdle(): Promise<void>;
}

export interface InstalledDecommissionControllerOptions {
  role: DeviceRole;
  installationRecordPath: string;
  workload: DecommissionWorkloadControl;
  authenticatedFetch(path: string, init: RequestInit): Promise<Response>;
  spawn?: typeof import("node:child_process").spawn;
}

export async function createInstalledDecommissionController(
  options: InstalledDecommissionControllerOptions,
): Promise<InstalledDecommissionController> {
  const record = await readInstallationRecord(options.installationRecordPath);
  const endpoint = record.endpoints.find((candidate) => candidate.role === options.role);
  if (!endpoint) {
    throw new Error(`Installation record does not contain the ${options.role} endpoint.`);
  }
  const roleDataRoot = resolve(dirname(endpoint.identityPath));
  const lifecycleRoot = assertPathContained(resolve(roleDataRoot, "lifecycle"), roleDataRoot);
  const scheduler = new LifecycleProcessScheduler({
    stateRoot: assertPathContained(resolve(lifecycleRoot, "pending"), lifecycleRoot),
    stateParent: lifecycleRoot,
    executable: record.lifecycleExecutable,
    runtimeExecutable: process.execPath,
    platform: record.paths.platform,
    role: options.role,
    resolveExecution: async () => {
      const current = await readInstallationRecord(
        options.installationRecordPath,
      );
      return {
        executable: current.lifecycleExecutable,
        runtimeExecutable: installedLifecycleRuntime(current),
      };
    },
    buildPlan: async (authorization, payload) =>
      buildCleanupPlan(
        await readInstallationRecord(options.installationRecordPath),
        authorization,
        payload,
        options.installationRecordPath,
      ),
    spawn: options.spawn,
  });
  return new DecommissionCoordinator({
    statePath: assertPathContained(resolve(lifecycleRoot, "decommission.json"), lifecycleRoot),
    workload: options.workload,
    reporter: new HttpDecommissionStatusReporter(options.authenticatedFetch),
    cleanup: scheduler,
  });
}

export function buildCleanupPlan(
  record: DeviceInstallationRecord,
  authorization: DecommissionCleanupAuthorization,
  payload: DecommissionPayload["data"],
  recordPath: string,
): DeviceCleanupPlan {
  if (authorization.decommissionRequestId !== payload.decommissionRequestId
    || authorization.removeWorktrees !== payload.removeWorktrees
    || authorization.removeMetadata !== payload.removeMetadata) {
    throw new Error("Broker cleanup authorization does not match the requested operation.");
  }
  const revoked = new Set(authorization.revokedEndpointIds);
  const selected = payload.endpointId
    ? record.endpoints.filter((endpoint) => endpoint.endpointId === payload.endpointId)
    : record.endpoints.filter((endpoint) => revoked.has(endpoint.endpointId));
  if (!selected.length
    || selected.some((endpoint) => !revoked.has(endpoint.endpointId))
    || selected.length !== revoked.size) {
    throw new Error("Broker cleanup authorization does not match installed endpoints.");
  }
  const wholeDevice = payload.endpointId === undefined;
  if (wholeDevice && selected.length !== record.endpoints.length) {
    throw new Error("Whole-Device cleanup did not revoke every installed endpoint.");
  }
  return {
    schemaVersion: 1,
    installationRecordPath: validateRecordPath(record, recordPath),
    authorization,
    deviceId: record.deviceId,
    roles: selected.map((endpoint) => endpoint.role),
    releaseVersion: record.releaseVersion,
    wholeDevice,
    bindingKeyId: wholeDevice ? record.bindingKeyId : undefined,
    worktrees: record.worktrees,
    createdAt: new Date().toISOString(),
  };
}

function validateRecordPath(
  record: DeviceInstallationRecord,
  path: string,
): string {
  const pathApi = record.paths.platform === "windows" ? win32 : posix;
  const selected = pathApi.resolve(path);
  const valid = [
    assertPathContained(pathApi.resolve(record.paths.user.config, "installation.json"), record.paths.user.config),
    assertPathContained(pathApi.resolve(record.paths.machine.config, "installation.json"), record.paths.machine.config),
  ].map((candidate) => pathApi.resolve(candidate));
  if (!valid.includes(selected)) {
    throw new Error("Cleanup plan installation record is not in a Faultline configuration root.");
  }
  return selected;
}
