import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  rm,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { arch, platform } from "node:os";
import { dirname, resolve } from "node:path";
import {
  redactCredentials,
  type DeviceRole,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { assertPathContained } from "@faultline/platform-paths";
import { repairCrypto } from "./device-repair-crypto.js";
import {
  executeDeviceRepairPlan,
  type DeviceRepairExecutionOptions,
} from "./device-repair-execution.js";
import { installedLifecycleRuntime } from "./device-update-files.js";
import {
  deviceRepairUserIdentityAttestationChallenge,
  deviceRepairEndpointIdentityBindingSha256,
  DeviceRepairStateRepository,
  validateDeviceRepairPlan,
  type DeviceRepairPlan,
  type DeviceRepairUserEndpointProof,
  type DeviceRepairUserIdentityAttestation,
} from "./device-repair-plan.js";
import {
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import {
  ensureFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";
import {
  DeviceReleaseVerifier,
  sha256File,
  type ReleaseTrustValue,
  type VerifiedDeviceRelease,
} from "./release-verifier.js";

interface PendingRepair {
  schemaVersion: 1;
  operationId: string;
  planPath: string;
}

export interface StageDeviceRepairOptions
  extends Omit<DeviceRepairExecutionOptions, "trust"> {
  payloadRoot: string;
  installationRecordPath: string;
  roles?: readonly DeviceRole[];
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  operationBase?: string;
  executeStaged?(
    staged: StagedDeviceRepairExecution,
  ): Promise<void>;
}

export interface StagedDeviceRepairExecution {
  planPath: string;
  lifecycleExecutable: string;
  runtimeExecutable: string;
  roles: DeviceRole[];
}

export interface DeviceRepairResult {
  operationId: string;
  statePath: string;
  roles: DeviceRole[];
  resumed: boolean;
}

export async function stageAndExecuteDeviceRepair(
  options: StageDeviceRepairOptions,
): Promise<DeviceRepairResult> {
  const record = await readInstallationRecord(options.installationRecordPath);
  const roles = selectedRoles(record, options.roles);
  const operationBase = resolve(
    options.operationBase ?? defaultOperationBase(record, roles),
  );
  await mkdir(operationBase, { recursive: true });
  const pendingPath = assertPathContained(
    resolve(operationBase, "pending.json"),
    operationBase,
  );
  const pending = await readPendingRepair(pendingPath);
  if (pending) {
    const plan = await readPendingPlan(pending, operationBase);
    if (
      plan.releaseVersion
      && plan.releaseVersion !== record.releaseVersion
    ) {
      await cleanupStagedPayload(plan.value, operationBase);
      await clearPendingPointer(pendingPath);
    } else {
      if (!plan.completed) {
        await executeRepair(record, plan.planPath, plan.value, options);
      }
      await cleanupStagedPayload(plan.value, operationBase);
      await clearPendingPointer(pendingPath);
      return {
        operationId: plan.value.operationId,
        statePath: plan.value.statePath,
        roles: plan.value.roles,
        resumed: true,
      };
    }
  }
  const release = await verifySourceRelease(options.payloadRoot, record, options.trust);
  const operationId = `rep_${randomUUID().replace(/-/g, "")}`;
  const operationRoot = assertPathContained(
    resolve(operationBase, operationId),
    operationBase,
  );
  await ensureFaultlineOwnedRoot(
    operationRoot,
    operationBase,
    "lifecycle-state",
    operationId,
  );
  const stagedRoot = assertPathContained(
    resolve(operationRoot, "payload"),
    operationRoot,
  );
  await stageVerifiedRelease(release, stagedRoot);
  const manifestSha256 = await sha256File(resolve(stagedRoot, "manifest.json"));
  let plan: DeviceRepairPlan = {
    schemaVersion: 1,
    kind: "device-repair",
    operationId,
    installationRecordPath: resolve(options.installationRecordPath),
    stagedRoot,
    statePath: assertPathContained(
      resolve(operationRoot, "repair-state.json"),
      operationRoot,
    ),
    roles,
    manifestSha256,
    createdAt: new Date().toISOString(),
  };
  if (options.executeStaged) {
    plan = {
      ...plan,
      userIdentityAttestation: await createUserIdentityAttestation(
        record,
        release,
        plan,
        options.cryptoFactory,
      ),
    };
  }
  const planPath = assertPathContained(
    resolve(operationRoot, "device-repair.json.running"),
    operationRoot,
  );
  await writePrivateJson(planPath, plan);
  await writePendingPointer(pendingPath, {
    schemaVersion: 1,
    operationId,
    planPath,
  });
  await executeRepair(record, planPath, plan, options);
  await cleanupStagedPayload(plan, operationBase);
  await clearPendingPointer(pendingPath);
  return {
    operationId,
    statePath: plan.statePath,
    roles,
    resumed: false,
  };
}

async function verifySourceRelease(
  payloadRoot: string,
  record: DeviceInstallationRecord,
  trust: Readonly<Record<string, ReleaseTrustValue>>,
): Promise<VerifiedDeviceRelease> {
  const root = resolve(payloadRoot);
  const release = await new DeviceReleaseVerifier(trust, {
    platform: currentPlatform(),
    architecture: supportedArchitecture(),
  }).verify(resolve(root, "manifest.json"), root);
  if (release.manifest.version !== record.releaseVersion) {
    throw new Error(
      `Repair package ${release.manifest.version} does not match installed release ${record.releaseVersion}.`,
    );
  }
  return release;
}

async function createUserIdentityAttestation(
  record: DeviceInstallationRecord,
  release: VerifiedDeviceRelease,
  plan: DeviceRepairPlan,
  configuredCryptoFactory?: (
    dataRoot: string,
    role?: "device" | DeviceRole,
  ) => Promise<PlatformCryptoProvider>,
): Promise<DeviceRepairUserIdentityAttestation> {
  if (!record.bindingKeyId || !record.bindingPublicJwk) {
    throw new Error(
      "Device binding identity is incomplete; re-enrollment is required.",
    );
  }
  const cryptoFactory = configuredCryptoFactory
    ?? ((dataRoot: string, role: "device" | DeviceRole = "device") =>
      repairCrypto(release, dataRoot, role));
  const endpointProofs = await Promise.all(
    record.endpoints
      .filter((endpoint) => endpoint.role === "developer")
      .map(async (endpoint): Promise<DeviceRepairUserEndpointProof> => {
        const identity = await readUserEndpointIdentity(endpoint.identityPath);
        if (
          identity.agent?.id !== endpoint.endpointId
          || (identity.agent.deviceId !== undefined
            && identity.agent.deviceId !== record.deviceId)
          || identity.agent.status === "revoked"
          || typeof identity.signingKey?.keyId !== "string"
          || identity.signingKey.algorithm !== "ES256"
        ) {
          throw new Error(
            "Developer endpoint identity is unusable; re-enrollment is required.",
          );
        }
        const provider = await cryptoFactory(
          endpoint.platformCryptoRoot,
          "developer",
        );
        const signature = await provider.sign(
          identity.signingKey.keyId,
          `${plan.operationId}:developer-endpoint`,
        ).catch(() => undefined);
        if (!signature || signature.keyId !== identity.signingKey.keyId) {
          throw new Error(
            "Developer endpoint key is unusable; re-enrollment is required.",
          );
        }
        return {
          role: "developer",
          endpointId: endpoint.endpointId,
          identityBindingSha256:
            deviceRepairEndpointIdentityBindingSha256({
              version: identity.version,
              endpointId: identity.agent.id,
              deviceId: typeof identity.agent.deviceId === "string"
                ? identity.agent.deviceId
                : undefined,
              role: endpoint.role,
              keyId: identity.signingKey.keyId,
              algorithm: identity.signingKey.algorithm,
            }),
          keyId: identity.signingKey.keyId,
          signature: signature.signature,
        };
      }),
  );
  const unsigned = {
    schemaVersion: 1 as const,
    bindingKeyId: record.bindingKeyId,
    algorithm: "ES256" as const,
    endpointProofs,
  };
  const provider = await cryptoFactory(record.deviceCryptoRoot, "device");
  const signature = await provider.sign(
    record.bindingKeyId,
    deviceRepairUserIdentityAttestationChallenge(plan, unsigned),
  ).catch(() => undefined);
  if (!signature || signature.keyId !== record.bindingKeyId) {
    throw new Error(
      "Device binding identity is unusable; re-enrollment is required.",
    );
  }
  return {
    ...unsigned,
    signature: signature.signature,
  };
}

async function readUserEndpointIdentity(path: string): Promise<{
  version: 4;
  agent?: {
    id?: unknown;
    deviceId?: unknown;
    status?: unknown;
  };
  signingKey?: {
    keyId?: unknown;
    algorithm?: unknown;
  };
}> {
  const metadata = await lstat(path).catch(() => undefined);
  if (
    !metadata
    || !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.size < 2
    || metadata.size > 2 * 1024 * 1024
  ) {
    throw new Error(
      "Developer endpoint identity is unusable; re-enrollment is required.",
    );
  }
  try {
    const identity = JSON.parse(await readFile(path, "utf8")) as {
      version?: unknown;
      agent?: {
        id?: unknown;
        deviceId?: unknown;
        status?: unknown;
      };
      signingKey?: {
        keyId?: unknown;
        algorithm?: unknown;
      };
    };
    if (identity.version !== 4) throw new Error("invalid identity");
    return identity as Awaited<ReturnType<typeof readUserEndpointIdentity>>;
  } catch {
    throw new Error(
      "Developer endpoint identity is unusable; re-enrollment is required.",
    );
  }
}

async function stageVerifiedRelease(
  release: VerifiedDeviceRelease,
  stagedRoot: string,
): Promise<void> {
  await mkdir(stagedRoot, { recursive: true });
  const stagedPaths = new Map<string, string>();
  for (const component of release.manifest.components) {
    const source = release.componentPaths.get(component.name);
    if (!source) {
      throw new Error(`Verified component ${component.name} is unavailable.`);
    }
    const target = assertPathContained(
      resolve(stagedRoot, component.relativePath),
      stagedRoot,
    );
    const priorHash = stagedPaths.get(target);
    if (priorHash) {
      if (priorHash !== component.sha256) {
        throw new Error(
          `Signed components conflict at ${component.relativePath}.`,
        );
      }
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    stagedPaths.set(target, component.sha256);
  }
  await copyFile(
    release.manifestPath,
    assertPathContained(resolve(stagedRoot, "manifest.json"), stagedRoot),
    constants.COPYFILE_EXCL,
  );
}

async function readPendingRepair(
  path: string,
): Promise<PendingRepair | undefined> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("Pending Device repair pointer is not a regular file.");
    }
    const parsed = JSON.parse(await readFile(path, "utf8")) as PendingRepair;
    if (
      parsed.schemaVersion !== 1
      || !/^rep_[A-Za-z0-9._-]{8,200}$/.test(parsed.operationId)
      || typeof parsed.planPath !== "string"
    ) {
      throw new Error("Pending Device repair pointer is invalid.");
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readPendingPlan(
  pending: PendingRepair,
  operationBase: string,
): Promise<{
  planPath: string;
  value: DeviceRepairPlan;
  completed: boolean;
  releaseVersion?: string;
}> {
  const operationRoot = assertPathContained(
    resolve(operationBase, pending.operationId),
    operationBase,
  );
  const planPath = assertPathContained(resolve(pending.planPath), operationRoot);
  const metadata = await lstat(planPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("Pending Device repair plan is not a regular file.");
  }
  const value = validateDeviceRepairPlan(
    JSON.parse(await readFile(planPath, "utf8")),
  );
  if (value.operationId !== pending.operationId) {
    throw new Error("Pending Device repair pointer does not match its plan.");
  }
  const state = await new DeviceRepairStateRepository(value.statePath)
    .read()
    .catch(() => undefined);
  return {
    planPath,
    value,
    completed: state?.state === "healthy",
    releaseVersion: state?.releaseVersion,
  };
}

async function writePendingPointer(
  path: string,
  value: PendingRepair,
): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writePrivateJson(temporary, value);
  await rename(temporary, path);
}

async function clearPendingPointer(path: string): Promise<void> {
  await unlink(path);
}

async function cleanupStagedPayload(
  plan: DeviceRepairPlan,
  operationBase: string,
): Promise<void> {
  const operationRoot = assertPathContained(
    resolve(operationBase, plan.operationId),
    operationBase,
  );
  if (!await verifyFaultlineOwnedRoot(
    operationRoot,
    operationBase,
    "lifecycle-state",
    plan.operationId,
  )) {
    throw new Error(
      "Completed repair staging is outside its exact Faultline-owned operation root.",
    );
  }
  const stagedRoot = assertPathContained(
    resolve(plan.stagedRoot),
    operationRoot,
  );
  await rm(stagedRoot, { recursive: true, force: true });
}

async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

function selectedRoles(
  record: DeviceInstallationRecord,
  requested?: readonly DeviceRole[],
): DeviceRole[] {
  const installed = record.endpoints.map((endpoint) => endpoint.role);
  const roles = requested ? [...new Set(requested)] : installed;
  if (!roles.length || roles.some((role) => !installed.includes(role))) {
    throw new Error("Repair selected a role that is not installed.");
  }
  return roles;
}

function defaultOperationBase(
  record: DeviceInstallationRecord,
  roles: readonly DeviceRole[],
): string {
  const data = roles.includes("intake")
    ? record.paths.machine.data
    : record.paths.user.data;
  return assertPathContained(
    resolve(data, "lifecycle", "repairs"),
    data,
  );
}

function executionOptions(
  options: StageDeviceRepairOptions,
): Omit<DeviceRepairExecutionOptions, "trust"> {
  return {
    ...(options.serviceFactory
      ? { serviceFactory: options.serviceFactory }
      : {}),
    ...(options.cryptoFactory
      ? { cryptoFactory: options.cryptoFactory }
      : {}),
    ...(options.selfCheck ? { selfCheck: options.selfCheck } : {}),
  };
}

async function executeRepair(
  record: DeviceInstallationRecord,
  planPath: string,
  plan: DeviceRepairPlan,
  options: StageDeviceRepairOptions,
): Promise<void> {
  if (options.executeStaged) {
    await options.executeStaged({
      planPath,
      lifecycleExecutable: record.lifecycleExecutable,
      runtimeExecutable: installedLifecycleRuntime(record),
      roles: plan.roles,
    });
    return;
  }
  if (
    options.serviceFactory
    || options.cryptoFactory
    || options.selfCheck
  ) {
    await executeDeviceRepairPlan(planPath, plan, {
      ...executionOptions(options),
      trust: options.trust,
    });
    return;
  }
  const runtime = installedLifecycleRuntime(record);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(runtime, [record.lifecycleExecutable, planPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    const capture = (chunk: Buffer) => {
      output = `${output}${chunk.toString()}`.slice(-32_000);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Installed Device repair timed out."));
    }, 10 * 60_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolvePromise();
        return;
      }
      reject(new Error(
        redactCredentials(
          output.trim()
          || `Installed Device repair exited with code ${code ?? "unknown"}.`,
        ).slice(0, 2_000),
      ));
    });
  });
}

function currentPlatform(): "windows" | "macos" | "linux" {
  return platform() === "win32"
    ? "windows"
    : platform() === "darwin"
      ? "macos"
      : "linux";
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Faultline Device releases do not support ${value}.`);
  }
  return value;
}
