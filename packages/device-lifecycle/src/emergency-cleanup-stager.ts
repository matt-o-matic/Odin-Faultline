import { randomUUID } from "node:crypto";
import {
  mkdir,
  rename,
  writeFile,
} from "node:fs/promises";
import { resolve } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import {
  validateCleanupPlan,
  type DeviceCleanupPlan,
} from "./cleanup-runner.js";
import { installedNodePaths } from "./device-update-files.js";
import {
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";

export interface EmergencyCleanupInput {
  endpointRole?: DeviceRole;
  removeWorktrees: boolean;
  removeMetadata: boolean;
}

export interface StagedEmergencyCleanup {
  operationId: string;
  planPath: string;
  lifecycleExecutable: string;
  runtimeExecutable: string;
  roles: DeviceRole[];
  requiresElevation: boolean;
}

export async function stageEmergencyCleanup(
  installationRecordPath: string,
  input: EmergencyCleanupInput,
  operationId = `local_${randomUUID()}`,
): Promise<StagedEmergencyCleanup> {
  const record = await readInstallationRecord(installationRecordPath);
  const selected = selectEndpoints(record, input.endpointRole);
  const lifecycleParent = assertPathContained(
    resolve(record.paths.user.data, "device", "lifecycle", "emergency"),
    record.paths.user.data,
  );
  await mkdir(lifecycleParent, { recursive: true });
  const operationRoot = await ensureFaultlineOwnedRoot(
    assertPathContained(resolve(lifecycleParent, operationId), lifecycleParent),
    lifecycleParent,
    "lifecycle-state",
    operationId,
  );
  const plan = validateCleanupPlan({
    schemaVersion: 1,
    installationRecordPath: resolve(installationRecordPath),
    authorization: {
      source: "local-emergency",
      operationId,
      removeWorktrees: input.removeWorktrees,
      removeMetadata: input.removeMetadata,
      endpointIds: selected.map((endpoint) => endpoint.endpointId),
    },
    deviceId: record.deviceId,
    roles: selected.map((endpoint) => endpoint.role),
    releaseVersion: record.releaseVersion,
    wholeDevice: input.endpointRole === undefined,
    bindingKeyId: input.endpointRole === undefined
      ? record.bindingKeyId
      : undefined,
    worktrees: record.worktrees,
    createdAt: new Date().toISOString(),
  });
  const planPath = assertPathContained(
    resolve(operationRoot, "plan.json"),
    operationRoot,
  );
  await atomicWrite(planPath, plan);
  const nodePaths = installedNodePaths(record);
  const runtimeExecutable = plan.roles.includes("intake")
    ? nodePaths.intake
    : nodePaths.developer;
  if (!runtimeExecutable) {
    throw new Error("The installed lifecycle runtime is unavailable.");
  }
  return {
    operationId,
    planPath,
    lifecycleExecutable: record.lifecycleExecutable,
    runtimeExecutable,
    roles: plan.roles,
    requiresElevation: plan.roles.includes("intake"),
  };
}

function selectEndpoints(
  record: DeviceInstallationRecord,
  role?: DeviceRole,
): DeviceInstallationRecord["endpoints"] {
  const selected = role
    ? record.endpoints.filter((endpoint) => endpoint.role === role)
    : record.endpoints;
  if (!selected.length) {
    throw new Error("The selected endpoint is not installed on this Device.");
  }
  return selected;
}

async function atomicWrite(
  path: string,
  value: DeviceCleanupPlan,
): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}
