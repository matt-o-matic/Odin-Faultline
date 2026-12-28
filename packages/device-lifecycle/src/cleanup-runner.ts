import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, posix, resolve, win32 } from "node:path";
import {
  AgentIdSchema,
  DecommissionCleanupAuthorizationSchema,
  type DecommissionCleanupAuthorization,
  type DeviceRole,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { LocalStatusRepository } from "@faultline/local-manager";
import {
  assertPathContained,
  type FaultlinePlatform,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import type {
  DecommissionCleanupScheduler,
} from "./decommission-coordinator.js";
import {
  ensureFaultlineOwnedRoot,
  removeFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";
import type { DeviceReleaseVerifier } from "./release-verifier.js";
import { sha256File } from "./release-verifier.js";
import type { DeviceServiceController } from "./service-controller.js";
import {
  inspectLinuxCommandLink,
  removeLinuxCommandLink,
} from "./linux-cli.js";

export interface RecordedWorktree {
  path: string;
  ownerId: string;
}

export interface DeviceCleanupPlan {
  schemaVersion: 1;
  installationRecordPath: string;
  authorization:
    | DecommissionCleanupAuthorization
    | LocalEmergencyCleanupAuthorization;
  deviceId: string;
  roles: DeviceRole[];
  releaseVersion: string;
  wholeDevice: boolean;
  bindingKeyId?: string;
  worktrees: RecordedWorktree[];
  createdAt: string;
}

export interface LocalEmergencyCleanupAuthorization {
  source: "local-emergency";
  operationId: string;
  removeWorktrees: boolean;
  removeMetadata: boolean;
  endpointIds: string[];
}

export interface DeviceCleanupRunnerOptions {
  paths: FaultlinePlatformPaths;
  services: DeviceServiceController;
  endpointCrypto(role: DeviceRole): PlatformCryptoProvider;
  deviceCrypto?: PlatformCryptoProvider;
  verifier: DeviceReleaseVerifier;
  statusRepository: LocalStatusRepository;
}

export class DeviceCleanupRunner {
  constructor(private readonly options: DeviceCleanupRunnerOptions) {}

  async execute(input: DeviceCleanupPlan): Promise<void> {
    const plan = validateCleanupPlan(input);
    const release = await this.preflight(plan);
    for (const role of plan.roles) {
      await this.options.services.stop(role).catch(() => undefined);
      await this.options.services.remove(role);
    }
    if (plan.authorization.removeMetadata) {
      for (const role of plan.roles) await this.removeEndpointIdentity(role);
    }
    await this.removeReleaseComponents(plan, release);
    if (plan.wholeDevice) {
      await removeLinuxCommandLink(this.options.paths);
    }
    if (plan.authorization.removeWorktrees) await this.removeWorktrees(plan.worktrees);
    if (plan.authorization.removeMetadata) await this.removeRoleMetadata(plan.roles);
    if (plan.wholeDevice && plan.authorization.removeMetadata) {
      if (plan.bindingKeyId && this.options.deviceCrypto) {
        await this.options.deviceCrypto.deleteKey(plan.bindingKeyId);
      }
      await this.removeWholeDeviceMetadata();
    }
    if (!plan.wholeDevice || !plan.authorization.removeMetadata) {
      await this.writeTerminalStatus(plan);
    }
  }

  private async preflight(plan: DeviceCleanupPlan): Promise<PreflightRelease[]> {
    const releases: PreflightRelease[] = [];
    for (const scope of ["user", "machine"] as const) {
      const root = this.releaseRoot(scope, plan.releaseVersion);
      if (!await pathExists(root)) continue;
      if (!await verifyFaultlineOwnedRoot(root, resolve(root, ".."), "release")) {
        throw new Error(`Release root is not an exact marked Faultline directory: ${root}`);
      }
      const manifest = this.options.verifier.verifyManifest(
        JSON.parse(await readFile(resolve(root, "manifest.json"), "utf8")),
      );
      const components: Array<{ path: string; sha256: string; name: string }> = [];
      for (const component of manifest.components) {
        if (component.installScope !== scope) continue;
        const selected = component.roles.some((role) => plan.roles.includes(role))
          || (plan.wholeDevice && component.roles.length === 0);
        if (!selected) continue;
        const path = assertPathContained(resolve(root, component.relativePath), root);
        if (!await pathExists(path)) continue;
        if (await sha256File(path) !== component.sha256) {
          throw new Error(`Refusing to remove modified release component ${component.name}.`);
        }
        components.push({ path, sha256: component.sha256, name: component.name });
      }
      releases.push({ root, components });
    }
    if (!releases.length) throw new Error("Installed signed Device release manifest was not found.");
    if (plan.authorization.removeWorktrees) {
      for (const worktree of plan.worktrees) {
        if (!await pathExists(worktree.path)) continue;
        if (!await verifyFaultlineOwnedRoot(
          worktree.path,
          this.options.paths.user.worktrees,
          "worktree",
          worktree.ownerId,
        )) {
          throw new Error(`Worktree is not an exact marked Faultline path: ${worktree.path}`);
        }
      }
    }
    if (plan.authorization.removeMetadata) {
      for (const role of plan.roles) {
        const parent = role === "developer"
          ? this.options.paths.user.data
          : this.options.paths.machine.data;
        const root = resolve(parent, role);
        if (!await pathExists(root)) continue;
        if (!await verifyFaultlineOwnedRoot(
          root,
          parent,
          role === "developer" ? "developer-data" : "intake-data",
        )) {
          throw new Error(`Role metadata is not an exact marked Faultline path: ${root}`);
        }
      }
      if (plan.wholeDevice) await this.preflightWholeDeviceMetadata();
    }
    if (plan.wholeDevice) await inspectLinuxCommandLink(this.options.paths);
    return releases;
  }

  private async removeEndpointIdentity(role: DeviceRole): Promise<void> {
    const path = this.identityPath(role);
    const identity = await readFile(path, "utf8")
      .then((value) => JSON.parse(value) as {
        version?: unknown;
        signingKey?: { keyId?: unknown };
      })
      .catch(() => undefined);
    if (identity?.version === 4 && typeof identity.signingKey?.keyId === "string") {
      await this.options.endpointCrypto(role).deleteKey(identity.signingKey.keyId);
    }
    await unlink(path).catch(ignoreMissing);
  }

  private async removeReleaseComponents(
    plan: DeviceCleanupPlan,
    releases: PreflightRelease[],
  ): Promise<void> {
    for (const release of releases) {
      for (const component of release.components) await unlink(component.path);
      if (plan.wholeDevice) {
        await removeFaultlineOwnedRoot(
          release.root,
          resolve(release.root, ".."),
          "release",
        );
      }
    }
  }

  private async removeWorktrees(worktrees: RecordedWorktree[]): Promise<void> {
    for (const worktree of worktrees) {
      await removeFaultlineOwnedRoot(
        worktree.path,
        this.options.paths.user.worktrees,
        "worktree",
        worktree.ownerId,
      );
    }
  }

  private async removeRoleMetadata(roles: DeviceRole[]): Promise<void> {
    for (const role of roles) {
      const parent = role === "developer"
        ? this.options.paths.user.data
        : this.options.paths.machine.data;
      await removeFaultlineOwnedRoot(
        resolve(parent, role),
        parent,
        role === "developer" ? "developer-data" : "intake-data",
      );
    }
  }

  private async preflightWholeDeviceMetadata(): Promise<void> {
    for (const [root, kind] of this.wholeDeviceMetadataRoots()) {
      if (!await pathExists(root)) continue;
      if (!await verifyFaultlineOwnedRoot(root, this.options.paths.user.data, kind)) {
        throw new Error(`Faultline metadata root is not exact and marked: ${root}`);
      }
    }
    for (const path of this.wholeDeviceMetadataFiles()) {
      const metadata = await lstat(path).catch(() => undefined);
      if (metadata && (!metadata.isFile() || metadata.isSymbolicLink())) {
        throw new Error(`Faultline metadata file is not a regular file: ${path}`);
      }
    }
  }

  private async removeWholeDeviceMetadata(): Promise<void> {
    for (const [root, kind] of this.wholeDeviceMetadataRoots()) {
      await removeFaultlineOwnedRoot(root, this.options.paths.user.data, kind);
    }
    for (const path of this.wholeDeviceMetadataFiles()) {
      await unlink(path).catch(ignoreMissing);
    }
  }

  private wholeDeviceMetadataRoots(): Array<[
    string,
    "device-data" | "installer-data" | "installer-ownership",
  ]> {
    return [
      [assertPathContained(resolve(this.options.paths.user.data, "device"), this.options.paths.user.data), "device-data"],
      [assertPathContained(resolve(this.options.paths.user.data, "installer"), this.options.paths.user.data), "installer-data"],
      [assertPathContained(resolve(this.options.paths.user.data, "installer-ownership"), this.options.paths.user.data), "installer-ownership"],
    ];
  }

  private wholeDeviceMetadataFiles(): string[] {
    return [
      assertPathContained(resolve(this.options.paths.user.data, "status.json"), this.options.paths.user.data),
      assertPathContained(resolve(this.options.paths.user.config, "installation.json"), this.options.paths.user.config),
      assertPathContained(resolve(this.options.paths.machine.config, "installation.json"), this.options.paths.machine.config),
    ];
  }

  private async writeTerminalStatus(plan: DeviceCleanupPlan): Promise<void> {
    const prior = await this.options.statusRepository.read();
    if (!prior) return;
    const removed = new Set(plan.roles);
    const endpoints = prior.endpoints.filter((endpoint) => !removed.has(endpoint.role));
    const next: LocalDeviceStatusProjection = {
      ...prior,
      enrollmentState: plan.wholeDevice ? "decommissioned" : "active",
      endpoints,
      brokerConnection: "offline",
      safeDetail: localEmergencyAuthorization(plan.authorization)
        ? plan.wholeDevice
          ? "Faultline was removed locally while the Hub was unreachable. A tenant administrator must force-remove the stale Device in the Hub."
          : "The endpoint was removed locally while the Hub was unreachable. A tenant administrator must force-remove its stale Hub entry."
        : plan.wholeDevice
          ? "This Device was decommissioned and its broker credentials were revoked."
          : "The selected endpoint role was decommissioned and revoked.",
      updatedAt: new Date().toISOString(),
    };
    await this.options.statusRepository.write(next);
  }

  private identityPath(role: DeviceRole): string {
    const parent = role === "developer"
      ? this.options.paths.user.data
      : this.options.paths.machine.data;
    return assertPathContained(resolve(parent, role, "identity.json"), parent);
  }

  private releaseRoot(scope: "user" | "machine", version: string): string {
    const base = scope === "user"
      ? this.options.paths.user.developerInstall
      : this.options.paths.machine.install;
    const versions = resolve(base, "releases");
    return assertPathContained(resolve(versions, version), versions);
  }
}

interface PreflightRelease {
  root: string;
  components: Array<{ path: string; sha256: string; name: string }>;
}

export interface LifecycleProcessSchedulerOptions {
  stateRoot: string;
  stateParent: string;
  executable: string;
  runtimeExecutable?: string;
  platform?: FaultlinePlatform;
  role?: DeviceRole;
  resolveExecution?(
    plan: DeviceCleanupPlan,
  ): Promise<{
    executable: string;
    runtimeExecutable?: string;
  }>;
  buildPlan(
    authorization: DecommissionCleanupAuthorization,
    payload: {
      decommissionRequestId: string;
      endpointId?: string;
      mode: "force" | "drain";
      removeWorktrees: boolean;
      removeMetadata: boolean;
    },
  ): Promise<DeviceCleanupPlan>;
  spawn?: typeof spawn;
}

export class LifecycleProcessScheduler implements DecommissionCleanupScheduler {
  constructor(private readonly options: LifecycleProcessSchedulerOptions) {}

  async schedule(
    authorization: DeviceCleanupPlan["authorization"],
    payload: Parameters<LifecycleProcessSchedulerOptions["buildPlan"]>[1],
  ): Promise<void> {
    const parsed = DecommissionCleanupAuthorizationSchema.parse(authorization);
    const stateRoot = resolve(this.options.stateRoot);
    assertPathContained(stateRoot, this.options.stateParent);
    await mkdir(stateRoot, { recursive: true });
    const root = await ensureFaultlineOwnedRoot(
      assertPathContained(resolve(stateRoot, parsed.decommissionRequestId), stateRoot),
      stateRoot,
      "lifecycle-state",
      parsed.decommissionRequestId,
    );
    const plan = validateCleanupPlan(await this.options.buildPlan(parsed, payload));
    if (cleanupOperationId(plan.authorization)
      !== parsed.decommissionRequestId) {
      throw new Error("Cleanup plan does not match broker authorization.");
    }
    const planPath = assertPathContained(resolve(root, "plan.json"), root);
    await atomicWrite(planPath, plan);
    const launch = this.options.spawn ?? spawn;
    const execution = this.options.resolveExecution
      ? await this.options.resolveExecution(plan)
      : {
          executable: this.options.executable,
          runtimeExecutable: this.options.runtimeExecutable,
        };
    const executable = resolve(execution.executable);
    const command = execution.runtimeExecutable
      ? resolve(execution.runtimeExecutable)
      : executable;
    let child: ChildProcess;
    if (this.options.platform === "linux") {
      const transient = linuxTransientLaunch(
        this.options.role ?? "intake",
        parsed.decommissionRequestId,
        command,
        [...(execution.runtimeExecutable ? [executable] : []), planPath],
      );
      child = launch(transient.command, transient.args, transient.options);
      await successfulSubmission(child);
    } else {
      child = launch(
        command,
        [...(execution.runtimeExecutable ? [executable] : []), planPath],
        schedulerSpawnOptions(),
      );
      child.once("error", () => undefined);
      child.unref();
    }
  }
}

export function validateCleanupPlan(input: DeviceCleanupPlan): DeviceCleanupPlan {
  const authorization = validateCleanupAuthorization(input.authorization);
  if (input.schemaVersion !== 1 || !/^dvc_[\w.-]+$/.test(input.deviceId)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(input.releaseVersion)
    || typeof input.installationRecordPath !== "string"
    || !(posix.isAbsolute(input.installationRecordPath)
      || win32.isAbsolute(input.installationRecordPath))
    || !Array.isArray(input.roles) || input.roles.length < 1
    || input.roles.some((role) => !["developer", "intake"].includes(role))
    || new Set(input.roles).size !== input.roles.length
    || !Array.isArray(input.worktrees)) {
    throw new Error("Cleanup plan is invalid.");
  }
  if (input.wholeDevice
    && input.roles.length !== cleanupEndpointIds(authorization).length) {
    throw new Error(
      "Whole-Device cleanup role count does not match selected endpoints.",
    );
  }
  return { ...input, authorization };
}

export function cleanupOperationId(
  authorization: DeviceCleanupPlan["authorization"],
): string {
  return localEmergencyAuthorization(authorization)
    ? authorization.operationId
    : authorization.decommissionRequestId;
}

function cleanupEndpointIds(
  authorization: DeviceCleanupPlan["authorization"],
): string[] {
  return localEmergencyAuthorization(authorization)
    ? authorization.endpointIds
    : authorization.revokedEndpointIds;
}

function validateCleanupAuthorization(
  input: DeviceCleanupPlan["authorization"],
): DeviceCleanupPlan["authorization"] {
  if (!localEmergencyAuthorization(input)) {
    return DecommissionCleanupAuthorizationSchema.parse(input);
  }
  if (!/^local_[A-Za-z0-9._-]{1,240}$/.test(input.operationId)
    || typeof input.removeWorktrees !== "boolean"
    || typeof input.removeMetadata !== "boolean"
    || !Array.isArray(input.endpointIds)
    || input.endpointIds.length < 1
    || input.endpointIds.length > 2
    || new Set(input.endpointIds).size !== input.endpointIds.length
    || input.endpointIds.some((id) => !AgentIdSchema.safeParse(id).success)) {
    throw new Error("Local emergency cleanup authorization is invalid.");
  }
  return input;
}

function localEmergencyAuthorization(
  input: DeviceCleanupPlan["authorization"],
): input is LocalEmergencyCleanupAuthorization {
  return "source" in input && input.source === "local-emergency";
}

function schedulerSpawnOptions(): SpawnOptions {
  const selectedEnvironment = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP"]
      .flatMap((name) => process.env[name] ? [[name, process.env[name]!]] : []),
  );
  return {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: selectedEnvironment,
  };
}

function linuxTransientLaunch(
  role: DeviceRole,
  requestId: string,
  command: string,
  args: string[],
): { command: string; args: string[]; options: SpawnOptions } {
  const unit = `faultline-lifecycle-${requestId.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
  return {
    command: "systemd-run",
    args: [
      ...(role === "developer" ? ["--user"] : []),
      "--quiet",
      `--unit=${unit}`,
      "--property=Type=exec",
      "--property=UMask=0077",
      "--",
      command,
      ...args,
    ],
    options: {
      ...schedulerSpawnOptions(),
      detached: false,
    },
  };
}

async function successfulSubmission(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolveSubmission, rejectSubmission) => {
    child.once("error", rejectSubmission);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveSubmission();
      else rejectSubmission(new Error(
        `Lifecycle service submission failed (${code ?? signal ?? "unknown"}).`,
      ));
    });
  });
}

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== "ENOENT") throw error;
}

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true).catch(() => false);
}
