import { lstat, readFile, realpath, rename } from "node:fs/promises";
import { arch } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { LocalStatusRepository } from "@faultline/local-manager";
import { createPlatformCrypto } from "@faultline/platform-crypto";
import {
  assertPathContained,
} from "@faultline/platform-paths";
import {
  DeviceCleanupRunner,
  cleanupOperationId,
  validateCleanupPlan,
  type DeviceCleanupPlan,
} from "./cleanup-runner.js";
import { executeDeviceUpdatePlan } from "./device-update-execution.js";
import { executeDeviceRepairPlan } from "./device-repair-execution.js";
import { executeDeviceHardwareUpgradePlan } from "./device-hardware-upgrade-execution.js";
import {
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { verifyFaultlineOwnedRoot } from "./owned-paths.js";
import {
  DeviceReleaseVerifier,
  type ReleaseTrustValue,
} from "./release-verifier.js";
import {
  createPlatformServiceController,
  installedServiceContext,
} from "./service-factory.js";

export interface LifecycleExecutionOptions {
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  nodePath?: string;
}

export async function executeLifecyclePlan(
  inputPath: string,
  options: LifecycleExecutionOptions,
): Promise<void> {
  const claimedPath = await claimPlan(inputPath);
  if (basename(claimedPath) === "device-hardware-upgrade.json.running") {
    await executeDeviceHardwareUpgradePlan(claimedPath, { trust: options.trust });
    return;
  }
  const input = JSON.parse(await readFile(claimedPath, "utf8")) as
    | DeviceCleanupPlan
    | { kind?: unknown };
  if ("kind" in input && input.kind === "device-hardware-upgrade") {
    throw new Error("Hardware upgrade plans must use their exact staged filename.");
  }
  if ("kind" in input && input.kind === "device-update") {
    await executeDeviceUpdatePlan(claimedPath, input, { trust: options.trust });
    return;
  }
  if ("kind" in input && input.kind === "device-repair") {
    await executeDeviceRepairPlan(claimedPath, input, {
      trust: options.trust,
    });
    return;
  }
  const plan = validateCleanupPlan(input as DeviceCleanupPlan);
  await validatePlanOwnership(claimedPath, plan);
  const record = await readInstallationRecord(plan.installationRecordPath);
  validateRecordMatchesPlan(record, plan);
  const architecture = supportedArchitecture();
  const endpointCrypto = new Map(
    await Promise.all(record.endpoints.map(async (endpoint) => [
      endpoint.role,
      await createPlatformCrypto({
        dataRoot: endpoint.platformCryptoRoot,
        nativeBindingPath: lifecycleNativeBindingPath(
          endpoint.installRoot,
          architecture,
        ),
      }),
    ] as const)),
  );
  const deviceInstallRoot = record.endpoints.find(
    (endpoint) => endpoint.role === "developer",
  )?.installRoot ?? record.endpoints[0]?.installRoot;
  if (!deviceInstallRoot) {
    throw new Error("The installed Device has no endpoint release.");
  }
  const deviceCrypto = await createPlatformCrypto({
    dataRoot: record.deviceCryptoRoot,
    nativeBindingPath: lifecycleNativeBindingPath(
      deviceInstallRoot,
      architecture,
    ),
  });
  const serviceContext = await installedServiceContext(record);
  const runner = new DeviceCleanupRunner({
    paths: record.paths,
    services: createPlatformServiceController({
      paths: record.paths,
      nodePath: options.nodePath ?? process.execPath,
      linuxDeveloperUserLabel: record.endpoints.find(
        (endpoint) => endpoint.role === "developer",
      )?.owningUserLabel,
      linuxDeveloperUserId: record.endpoints.find(
        (endpoint) => endpoint.role === "developer",
      )?.owningUserId,
      ...serviceContext,
    }),
    endpointCrypto: (role) => {
      const crypto = endpointCrypto.get(role);
      if (!crypto) throw new Error(`No local key provider exists for ${role}.`);
      return crypto;
    },
    deviceCrypto,
    verifier: new DeviceReleaseVerifier(options.trust, {
      platform: record.paths.platform,
      architecture,
    }),
    statusRepository: new LocalStatusRepository(record.statusPath),
  });
  await runner.execute(plan);
}

async function claimPlan(inputPath: string): Promise<string> {
  const path = resolve(inputPath);
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("Lifecycle plan must be a regular file.");
  }
  const actual = await realpath(path);
  if (actual !== path) throw new Error("Lifecycle plan path cannot traverse a link.");
  if (path.endsWith(".running")) return path;
  const claimed = `${path}.running`;
  await rename(path, claimed);
  return claimed;
}

async function validatePlanOwnership(
  claimedPath: string,
  plan: DeviceCleanupPlan,
): Promise<void> {
  const root = resolve(dirname(claimedPath));
  const parent = resolve(root, "..");
  assertPathContained(claimedPath, root);
  if (!await verifyFaultlineOwnedRoot(
    root,
    parent,
    "lifecycle-state",
    cleanupOperationId(plan.authorization),
  )) {
    throw new Error("Lifecycle plan is not inside its exact Faultline-owned request directory.");
  }
}

function validateRecordMatchesPlan(
  record: DeviceInstallationRecord,
  plan: DeviceCleanupPlan,
): void {
  if (record.deviceId !== plan.deviceId
    || record.releaseVersion !== plan.releaseVersion) {
    throw new Error("Lifecycle plan does not match the installed Device release.");
  }
  const installedRoles = new Set(record.endpoints.map((endpoint) => endpoint.role));
  if (plan.roles.some((role) => !installedRoles.has(role))) {
    throw new Error("Lifecycle plan contains an uninstalled endpoint role.");
  }
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Faultline Device releases do not support ${value}.`);
  }
  return value;
}

function lifecycleNativeBindingPath(
  installRoot: string,
  architecture: "x64" | "arm64",
): string {
  return assertPathContained(
    resolve(
      installRoot,
      "native",
      lifecycleNativeCryptoFilename(process.platform, architecture),
    ),
    installRoot,
  );
}

export function lifecycleNativeCryptoFilename(
  platform: NodeJS.Platform,
  architecture: "x64" | "arm64",
): string {
  return platform === "win32" && architecture === "arm64"
    ? "faultline-platform-crypto.win32-arm64.exe"
    : `faultline-platform-crypto.${platform}-${architecture}.node`;
}

export function parseEmbeddedReleaseTrust(value: string): Record<string, ReleaseTrustValue> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Embedded Device release trust is invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Embedded Device release trust is invalid.");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (!entries.length || entries.some(([id, key]) =>
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(id)
    || !(typeof key === "string" || (key && typeof key === "object" && !Array.isArray(key))))) {
    throw new Error("Embedded Device release trust is invalid.");
  }
  return parsed as Record<string, ReleaseTrustValue>;
}

export function parseOptionalEmbeddedReleaseTrust(
  value: unknown,
): Record<string, ReleaseTrustValue> | undefined {
  return typeof value === "string" && value.trim()
    ? parseEmbeddedReleaseTrust(value)
    : undefined;
}
