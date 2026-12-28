import { randomUUID } from "node:crypto";
import {
  chown,
  cp,
  lstat,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { arch } from "node:os";
import { dirname, resolve } from "node:path";
import {
  DEVICE_STATE_SCHEMA_VERSION,
  DeviceReleaseStateSchema,
} from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import { DeviceReleaseStateRepository } from "./device-release-state.js";
import { executeDeviceUpdatePlan } from "./device-update-execution.js";
import {
  claimLifecycleExecutionLock,
  releaseLifecycleExecutionLock,
  removeOwnedLifecycleOperation,
} from "./lifecycle-operation.js";
import {
  validateDeviceUpdatePlan,
} from "./device-update-plan.js";
import {
  readInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import {
  DeviceReleaseVerifier,
  sha256File,
  type ReleaseTrustValue,
  type VerifiedDeviceRelease,
} from "./release-verifier.js";

export type EmbeddedDeviceUpdateResult =
  | { state: "not-installed" }
  | { state: "current"; version: string }
  | { state: "updated"; fromVersion: string; toVersion: string };

export interface StagedEmbeddedDeviceUpdate {
  planPath: string;
  lifecycleExecutable: string;
  runtimeExecutable: string;
  roles: Array<"developer" | "intake">;
}

export async function executeEmbeddedDeviceUpdate(options: {
  installationRecordPath: string;
  payloadRoot: string;
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  executeStaged?(staged: StagedEmbeddedDeviceUpdate): Promise<void>;
}): Promise<EmbeddedDeviceUpdateResult> {
  const record = await readInstallationRecord(options.installationRecordPath)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  if (!record) return { state: "not-installed" };
  if (!["linux", "macos"].includes(record.paths.platform)) {
    throw new Error(
      "The embedded package update is valid only on Linux and macOS.",
    );
  }
  const architecture = supportedArchitecture();
  const sourceRoot = resolve(options.payloadRoot);
  const sourceInfo = await lstat(sourceRoot);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
    throw new Error("The embedded Device payload root is invalid.");
  }
  const sourceRelease = await new DeviceReleaseVerifier(options.trust, {
    platform: record.paths.platform,
    architecture,
  }).verify(resolve(sourceRoot, "manifest.json"), sourceRoot);
  if (sourceRelease.manifest.version === record.releaseVersion) {
    return { state: "current", version: record.releaseVersion };
  }
  if (!sourceRelease.manifest.rollback.compatibleFrom.includes(
    record.releaseVersion,
  )) {
    throw new Error(
      `Device release ${sourceRelease.manifest.version} is not compatible with installed ${record.releaseVersion}.`,
    );
  }

  const operationId = `upd_pkg_${randomUUID()}`;
  const updatesRoot = resolve(dirname(record.statusPath), "updates");
  await mkdir(updatesRoot, { recursive: true });
  if (record.paths.platform === "macos" && process.geteuid?.() === 0) {
    const owner = await lstat(record.paths.user.root);
    if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid <= 0) {
      throw new Error("The installed macOS owning-user directory is invalid.");
    }
    await chown(updatesRoot, owner.uid, owner.gid);
  }
  const operationRoot = assertPathContained(
    resolve(updatesRoot, operationId),
    updatesRoot,
  );
  await ensureFaultlineOwnedRoot(
    operationRoot,
    updatesRoot,
    "lifecycle-state",
    operationId,
  );
  const stagingLock = await claimLifecycleExecutionLock(
    resolve(operationRoot, "staging"),
  );
  if (!stagingLock) {
    throw new Error("The embedded Device update is already being staged.");
  }
  const stagedRoot = assertPathContained(
    resolve(operationRoot, "payload"),
    operationRoot,
  );
  try {
    await cp(sourceRoot, stagedRoot, {
      recursive: true,
      dereference: false,
      errorOnExist: true,
      force: false,
    });
    const stagedRelease = await new DeviceReleaseVerifier(options.trust, {
      platform: record.paths.platform,
      architecture,
    }).verify(resolve(stagedRoot, "manifest.json"), stagedRoot);
    if (stagedRelease.manifest.version !== sourceRelease.manifest.version) {
      throw new Error("The staged package payload changed during installation.");
    }
    const manifestSha256 = await sha256File(stagedRelease.manifestPath);
    const organizationId = record.organizationId
      ?? await organizationIdFromRecord(record);
    const statePath = `${record.statusPath}.release.json`;
    await new DeviceReleaseStateRepository(statePath).replace(
      DeviceReleaseStateSchema.parse({
        schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
        deviceId: record.deviceId,
        organizationId,
        desiredVersion: stagedRelease.manifest.version,
        currentVersion: record.releaseVersion,
        previousVersion: record.releaseVersion,
        stagedVersion: stagedRelease.manifest.version,
        platform: {
          os: record.paths.platform,
          architecture,
          version: process.version,
        },
        manifestSha256,
        rolloutRing: "canary",
        state: "staged",
        componentHealth: Object.fromEntries(
          stagedRelease.manifest.components.map((component) => [
            component.name,
            "unknown",
          ]),
        ),
        requestedAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
      }),
    );
    const plan = validateDeviceUpdatePlan({
      schemaVersion: 1,
      kind: "device-update",
      operationId,
      installationRecordPath: resolve(options.installationRecordPath),
      stagedRoot,
      statePath,
      desiredVersion: stagedRelease.manifest.version,
      previousVersion: record.releaseVersion,
      allowDowngrade: false,
      rolloutRing: "canary",
      updatePolicy: "drain",
      manifestSha256,
      createdAt: new Date().toISOString(),
    });
    const planPath = assertPathContained(
      resolve(operationRoot, "device-update.json.running"),
      operationRoot,
    );
    await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    if (options.executeStaged) {
      const roles = record.endpoints.map((endpoint) => endpoint.role);
      const lifecycle = stagedLifecycleExecution(stagedRelease, roles);
      await options.executeStaged({
        planPath,
        ...lifecycle,
        roles,
      });
    } else {
      await executeDeviceUpdatePlan(planPath, plan, { trust: options.trust });
    }
    const updated = await readInstallationRecord(
      options.installationRecordPath,
    );
    if (updated.deviceId !== record.deviceId
      || updated.releaseVersion !== stagedRelease.manifest.version) {
      throw new Error(
        "The package lifecycle exited without committing the expected Device release.",
      );
    }
    await releaseLifecycleExecutionLock(stagingLock);
    await removeOwnedLifecycleOperation(operationRoot, operationId)
      .catch(() => false);
    return {
      state: "updated",
      fromVersion: record.releaseVersion,
      toVersion: stagedRelease.manifest.version,
    };
  } catch (error) {
    await releaseLifecycleExecutionLock(stagingLock).catch(() => undefined);
    await removeOwnedLifecycleOperation(operationRoot, operationId)
      .catch(() => false);
    throw error;
  }
}

function stagedLifecycleExecution(
  release: VerifiedDeviceRelease,
  roles: Array<"developer" | "intake">,
): Pick<
  StagedEmbeddedDeviceUpdate,
  "lifecycleExecutable" | "runtimeExecutable"
> {
  const scope = roles.includes("intake") ? "machine" : "user";
  return {
    lifecycleExecutable: requiredComponent(
      release,
      `lifecycle-runner-${scope}`,
    ),
    runtimeExecutable: requiredComponent(release, `node-runtime-${scope}`),
  };
}

function requiredComponent(
  release: VerifiedDeviceRelease,
  name: string,
): string {
  const path = release.componentPaths.get(name);
  if (!path) {
    throw new Error(`Verified Device release is missing ${name}.`);
  }
  return path;
}

async function organizationIdFromRecord(
  record: Awaited<ReturnType<typeof readInstallationRecord>>,
): Promise<string> {
  for (const endpoint of record.endpoints) {
    const identity = JSON.parse(await readFile(
      endpoint.identityPath,
      "utf8",
    )) as { agent?: { organizationId?: unknown } };
    if (typeof identity.agent?.organizationId === "string") {
      return identity.agent.organizationId;
    }
  }
  throw new Error("The installed Device organization is unavailable.");
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Faultline Device releases do not support ${value}.`);
  }
  return value;
}
