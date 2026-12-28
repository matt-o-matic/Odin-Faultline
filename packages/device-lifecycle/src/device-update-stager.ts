import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { arch } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as tar from "tar";
import {
  DEVICE_STATE_SCHEMA_VERSION,
  DeviceReleaseStateSchema,
  type DeviceReleaseState,
} from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import type { DecommissionWorkloadControl } from "./decommission-coordinator.js";
import {
  DeviceReleaseStateRepository,
} from "./device-release-state.js";
import {
  compareDeviceVersions,
  deviceVersionIncluded,
  type DeviceUpdatePlan,
} from "./device-update-plan.js";
import {
  installedLifecycleRuntime,
} from "./device-update-files.js";
import {
  installationRecordPath,
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { enqueueMacosLifecycleRequest } from "./macos-lifecycle-request.js";
import { removeOwnedLifecycleOperation } from "./lifecycle-operation.js";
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

export interface InstalledDeviceUpdateCoordinatorOptions {
  role: "developer" | "intake";
  installationRecordPath: string;
  workload: DecommissionWorkloadControl;
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  fetch?: typeof fetch;
  authenticatedFetch?(path: string, init?: RequestInit): Promise<Response>;
  preparePeer?(request: DeviceUpdatePeerRequest): Promise<boolean>;
  cancelPeer?(operationId: string): Promise<void>;
  spawn?: typeof spawnProcess;
}

export interface DeviceUpdatePeerRequest {
  operationId: string;
  desiredVersion: string;
  updatePolicy: "drain" | "emergency";
}

export type DeviceUpdateStageResult =
  | { state: "not-coordinator"; detail: string }
  | { state: "current"; detail: string; release?: DeviceReleaseState }
  | { state: "draining"; detail: string; release: DeviceReleaseState }
  | { state: "scheduled"; detail: string; release: DeviceReleaseState }
  | { state: "failed"; detail: string; release?: DeviceReleaseState };

const unavailableManifestSha256 = "0".repeat(64);
const abandonedOperationGraceMs = 5 * 60_000;
const maximumAutomaticUpdateAttempts = 4;
const maximumReleaseBytes = 1024 * 1024 * 1024;
const releaseInactivityTimeoutMs = 120_000;

class RetiredCandidateReleaseError extends Error {}

export class InstalledDeviceUpdateCoordinator {
  private readonly fetcher: typeof fetch;
  private readonly spawn: typeof spawnProcess;
  private running = false;

  constructor(private readonly options: InstalledDeviceUpdateCoordinatorOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.spawn = options.spawn ?? spawnProcess;
  }

  async reconcile(input: {
    desiredVersion?: string;
    allowDowngrade?: boolean;
    rolloutRing: "canary" | "stable";
    updatePolicy: "drain" | "emergency";
  }): Promise<DeviceUpdateStageResult> {
    if (this.running) return { state: "current", detail: "Device update reconciliation is already running." };
    this.running = true;
    try {
      return await this.reconcileExclusive(input);
    } finally {
      this.running = false;
    }
  }

  async releaseState(): Promise<DeviceReleaseState | undefined> {
    const record = await readInstallationRecord(this.options.installationRecordPath);
    return new DeviceReleaseStateRepository(`${record.statusPath}.release.json`).read();
  }

  private async reconcileExclusive(input: {
    desiredVersion?: string;
    allowDowngrade?: boolean;
    rolloutRing: "canary" | "stable";
    updatePolicy: "drain" | "emergency";
  }): Promise<DeviceUpdateStageResult> {
    const record = await readInstallationRecord(this.options.installationRecordPath);
    const stateRepository = new DeviceReleaseStateRepository(`${record.statusPath}.release.json`);
    const previous = await stateRepository.read();
    if (!this.isCoordinator(record)) {
      return {
        state: "not-coordinator",
        detail: "The privileged Intake endpoint coordinates this whole-Device update.",
      };
    }
    if (!input.desiredVersion) {
      if (previous?.interventionRequired
        || previous?.state === "failed"
        || previous?.state === "rolled_back") {
        await stateRepository.replace({
          ...previous,
          desiredVersion: record.releaseVersion,
          currentVersion: record.releaseVersion,
          stagedVersion: undefined,
          state: "current",
          updateAttempts: 0,
          nextAttemptAt: undefined,
          interventionRequired: false,
          requestedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          failureDetail: undefined,
          rollbackDetail: undefined,
        });
      }
      return { state: "current", detail: `Device ${record.releaseVersion} is current.` };
    }
    await this.pruneCompletedOperations(record, previous);
    if (input.desiredVersion === record.releaseVersion) {
      const release = previous
        && (previous.desiredVersion !== input.desiredVersion
          || previous.state !== "healthy"
          || previous.currentVersion !== input.desiredVersion
          || previous.stagedVersion !== undefined
          || previous.failureDetail !== undefined
          || previous.rollbackDetail !== undefined)
        ? await stateRepository.replace({
            ...previous,
            desiredVersion: input.desiredVersion,
            currentVersion: input.desiredVersion,
            rolloutRing: input.rolloutRing,
            stagedVersion: undefined,
            state: "healthy",
            requestedAt: previous.desiredVersion === input.desiredVersion
              ? previous.requestedAt
              : new Date().toISOString(),
            completedAt: new Date().toISOString(),
            failureDetail: undefined,
            rollbackDetail: undefined,
            updateAttempts: 0,
            nextAttemptAt: undefined,
            interventionRequired: false,
          })
        : previous;
      return {
        state: "current",
        detail: `Device ${record.releaseVersion} is current.`,
        release,
      };
    }
    const requestedAt = previous?.desiredVersion === input.desiredVersion
      ? previous.requestedAt
      : new Date().toISOString();
    const operationId = updateOperationId(
      record.deviceId,
      input.desiredVersion,
      requestedAt,
    );
    if (previous?.desiredVersion === input.desiredVersion
      && previous.state === "staged"
      && await this.resumeLifecycle(record, operationId)) {
      return {
        state: "scheduled",
        detail: `Whole-Device release ${input.desiredVersion} is already scheduled.`,
        release: await stateRepository.read() ?? previous,
      };
    }
    const failedRetryDue = previous
      && ["failed", "rolled_back"].includes(previous.state)
      && !previous.interventionRequired
      && Boolean(previous.nextAttemptAt)
      && Date.now() >= Date.parse(previous.nextAttemptAt!);
    if (previous?.desiredVersion === input.desiredVersion
      && ["installing", "verifying", "rolling_back", "healthy", "failed", "rolled_back"].includes(previous.state)
      && !failedRetryDue) {
      if (["installing", "verifying", "rolling_back"].includes(previous.state)) {
        if (!await this.resumeLifecycle(record, operationId)) {
          throw new Error("Pending Device update lifecycle plan is missing.");
        }
      }
      return {
        state: previous.state === "failed" ? "failed" : "current",
        detail: previous.interventionRequired
          ? `Automatic retries stopped after ${previous.updateAttempts} attempts. Clear the requested version before retrying.`
          : previous.failureDetail ?? previous.rollbackDetail
          ?? `Device update ${previous.state.replace("_", " ")}.`,
        release: previous,
      };
    }
    try {
      const staged = await this.stage(
        record,
        input.desiredVersion,
        operationId,
        input.rolloutRing,
        input.allowDowngrade ?? false,
      );
      let release = await stateRepository.replace(DeviceReleaseStateSchema.parse({
        schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
        deviceId: record.deviceId,
        organizationId: await this.organizationId(record),
        desiredVersion: input.desiredVersion,
        currentVersion: record.releaseVersion,
        previousVersion: record.releaseVersion,
        stagedVersion: input.desiredVersion,
        platform: platform(record),
        manifestSha256: staged.manifestSha256,
        rolloutRing: input.rolloutRing,
        state: "staged",
        updateAttempts: previous?.desiredVersion === input.desiredVersion
          ? Math.min(maximumAutomaticUpdateAttempts, previous.updateAttempts + 1)
          : 1,
        nextAttemptAt: undefined,
        interventionRequired: false,
        componentHealth: Object.fromEntries(
          staged.release.manifest.components.map((component) => [component.name, "unknown"]),
        ),
        requestedAt,
        startedAt: new Date().toISOString(),
      }));
      const peerReady = await this.options.preparePeer?.({
        operationId,
        desiredVersion: input.desiredVersion,
        updatePolicy: input.updatePolicy,
      }) ?? true;
      if (!peerReady) {
        release = await stateRepository.write({ ...release, state: "draining" });
        return {
          state: "draining",
          detail: "Waiting for the other installed endpoint to become available and drain.",
          release,
        };
      }
      await this.options.workload.pauseNewWork(operationId);
      await this.options.workload.flush();
      if (input.updatePolicy === "emergency") {
        await this.options.workload.abortActiveOperations();
      }
      const active = await this.options.workload.activeOperations();
      if (active > 0) {
        release = await stateRepository.write({ ...release, state: "draining" });
        return {
          state: "draining",
          detail: `Waiting for ${active} active operation(s) before updating.`,
          release,
        };
      }
      const plan = this.plan(record, input, operationId, staged);
      const planPath = assertPathContained(
        resolve(staged.operationRoot, "device-update.json"),
        staged.operationRoot,
      );
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      release = await stateRepository.write({ ...release, state: "installing" });
      await this.spawnLifecycle(record, planPath);
      return {
        state: "scheduled",
        detail: `Whole-Device release ${input.desiredVersion} is verified and scheduled.`,
        release,
      };
    } catch (error) {
      const detail = safeError(error);
      const current = await stateRepository.read();
      const installed = await readInstallationRecord(
        this.options.installationRecordPath,
      ).catch(() => undefined);
      const operationRoot = resolve(
        dirname(record.statusPath),
        "updates",
        operationId,
      );
      await removeOwnedLifecycleOperation(operationRoot, operationId)
        .catch(() => false);
      if (installed?.releaseVersion === input.desiredVersion
        && current?.desiredVersion === input.desiredVersion) {
        const release = current.state === "healthy"
          && current.currentVersion === input.desiredVersion
          && current.stagedVersion === undefined
          && current.failureDetail === undefined
          && current.rollbackDetail === undefined
          ? current
          : await stateRepository.replace({
              ...current,
              currentVersion: input.desiredVersion,
              stagedVersion: undefined,
              state: "healthy",
              completedAt: current.completedAt ?? new Date().toISOString(),
              failureDetail: undefined,
              rollbackDetail: undefined,
            });
        await this.options.workload.resumeWork(operationId).catch(() => undefined);
        return {
          state: "current",
          detail: `Device ${input.desiredVersion} is current.`,
          release,
        };
      }
      const updateAttempts = current?.desiredVersion === input.desiredVersion
        ? Math.min(maximumAutomaticUpdateAttempts, current.updateAttempts + 1)
        : 1;
      const retry = error instanceof RetiredCandidateReleaseError
        ? { nextAttemptAt: undefined, interventionRequired: true }
        : failedUpdateSchedule(updateAttempts);
      const failed = await stateRepository.replace({
        ...(current ?? {
          schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
          deviceId: record.deviceId,
          organizationId: await this.organizationId(record),
          desiredVersion: input.desiredVersion,
          currentVersion: installed?.releaseVersion ?? record.releaseVersion,
          previousVersion: installed?.releaseVersion ?? record.releaseVersion,
          platform: platform(record),
          manifestSha256: unavailableManifestSha256,
          rolloutRing: input.rolloutRing,
          state: "failed" as const,
          componentHealth: {},
          requestedAt,
        }),
        desiredVersion: input.desiredVersion,
        currentVersion: installed?.releaseVersion ?? record.releaseVersion,
        stagedVersion: undefined,
        manifestSha256: current?.desiredVersion === input.desiredVersion
          ? current.manifestSha256
          : unavailableManifestSha256,
        rolloutRing: input.rolloutRing,
        state: "failed",
        updateAttempts,
        ...retry,
        componentHealth: current?.desiredVersion === input.desiredVersion
          ? current.componentHealth
          : {},
        requestedAt,
        startedAt: current?.desiredVersion === input.desiredVersion
          ? current.startedAt
          : requestedAt,
        completedAt: new Date().toISOString(),
        failureDetail: detail,
        rollbackDetail: undefined,
      });
      await this.options.workload.resumeWork(operationId).catch(() => undefined);
      await this.options.cancelPeer?.(operationId).catch(() => undefined);
      return { state: "failed", detail, release: failed };
    }
  }

  private async resumeLifecycle(
    record: DeviceInstallationRecord,
    operationId: string,
  ): Promise<boolean> {
    const operationRoot = resolve(dirname(record.statusPath), "updates", operationId);
    if (!await verifyFaultlineOwnedRoot(
      operationRoot,
      resolve(operationRoot, ".."),
      "lifecycle-state",
      operationId,
    )) {
      throw new Error("Pending Device update operation root is invalid.");
    }
    const pending = resolve(operationRoot, "device-update.json");
    const running = `${pending}.running`;
    const path = await lstat(running).then(() => running).catch(async () =>
      lstat(pending).then(() => pending).catch(() => undefined));
    if (!path) return false;
    if (await lifecycleExecutionActive(`${running}.lock`)) return true;
    await this.spawnLifecycle(record, path);
    return true;
  }

  private async pruneCompletedOperations(
    record: DeviceInstallationRecord,
    state: DeviceReleaseState | undefined,
  ): Promise<void> {
    const updatesRoot = resolve(dirname(record.statusPath), "updates");
    const entries = await readdir(updatesRoot, { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
    const activeOperationId = state
      && [
        "pending",
        "downloading",
        "staged",
        "draining",
        "installing",
        "verifying",
      ].includes(state.state)
      ? updateOperationId(record.deviceId, state.desiredVersion, state.requestedAt)
      : undefined;
    for (const entry of entries) {
      if (!entry.isDirectory()
        || entry.isSymbolicLink()
        || !/^upd_[A-Za-z0-9._-]{8,200}$/.test(entry.name)
        || entry.name === activeOperationId) continue;
      const operationRoot = assertPathContained(
        resolve(updatesRoot, entry.name),
        updatesRoot,
      );
      const operationMetadata = await stat(operationRoot).catch(() => undefined);
      if (!operationMetadata
        || Date.now() - operationMetadata.mtimeMs < abandonedOperationGraceMs
        || await lifecycleExecutionActive(resolve(operationRoot, "staging.lock"))
        || await lifecycleExecutionActive(
          resolve(operationRoot, "device-update.json.running.lock"),
        )) continue;
      await removeOwnedLifecycleOperation(operationRoot, entry.name)
        .catch(() => false);
    }
  }

  private async spawnLifecycle(
    record: DeviceInstallationRecord,
    planPath: string,
  ): Promise<void> {
    if (record.paths.platform === "macos"
      && record.lifecycleRequestDirectory) {
      const operationId = basename(dirname(planPath));
      if (!operationId) throw new Error("Device update operation ID is unavailable.");
      await enqueueMacosLifecycleRequest(record, operationId, planPath);
      return;
    }
    const invocation = lifecycleSpawnInvocation(record, planPath);
    const child = this.spawn(
      invocation.command,
      invocation.arguments,
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      },
    );
    validateSpawn(child);
    child.unref();
  }

  private async stage(
    record: DeviceInstallationRecord,
    version: string,
    operationId: string,
    rolloutRing: "canary" | "stable",
    allowDowngrade: boolean,
  ): Promise<{
    operationRoot: string;
    release: VerifiedDeviceRelease;
    manifestSha256: string;
  }> {
    const stateParent = resolve(dirname(record.statusPath), "updates");
    await mkdir(stateParent, { recursive: true });
    const operationRoot = assertPathContained(
      resolve(stateParent, operationId),
      stateParent,
    );
    await ensureFaultlineOwnedRoot(
      operationRoot,
      stateParent,
      "lifecycle-state",
      operationId,
    );
    const payloadRoot = assertPathContained(resolve(operationRoot, "payload"), operationRoot);
    const manifestPath = assertPathContained(resolve(payloadRoot, "manifest.json"), payloadRoot);
    const existing = await this.verifyExisting(record, version, operationId, operationRoot, payloadRoot, manifestPath, allowDowngrade);
    if (existing) return existing;
    const archivePath = assertPathContained(resolve(operationRoot, "release.tgz"), operationRoot);
    const response = await this.fetchRelease(record, version, rolloutRing);
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > maximumReleaseBytes) {
      throw new Error("Device release exceeds the 1 GiB update limit.");
    }
    await writeReleaseArchive(response, archivePath);
    await rm(payloadRoot, { recursive: true, force: true });
    await mkdir(payloadRoot, { recursive: true });
    const extraction = { entries: 0, bytes: 0 };
    await tar.x({
      cwd: payloadRoot,
      file: archivePath,
      strict: true,
      preservePaths: false,
      filter: (path, entry) => guardedArchiveEntry(path, entry, extraction),
    });
    await rm(archivePath, { force: true });
    const release = await verifier(record, this.options.trust).verify(manifestPath, payloadRoot);
    this.validateRelease(record, version, release, allowDowngrade);
    return {
      operationRoot,
      release,
      manifestSha256: await sha256File(manifestPath),
    };
  }

  private async verifyExisting(
    record: DeviceInstallationRecord,
    version: string,
    operationId: string,
    operationRoot: string,
    payloadRoot: string,
    manifestPath: string,
    allowDowngrade: boolean,
  ) {
    if (!await verifyFaultlineOwnedRoot(
      operationRoot,
      resolve(operationRoot, ".."),
      "lifecycle-state",
      operationId,
    )) return undefined;
    const manifestStat = await lstat(manifestPath).catch(() => undefined);
    if (!manifestStat?.isFile()) return undefined;
    const release = await verifier(record, this.options.trust).verify(manifestPath, payloadRoot);
    this.validateRelease(record, version, release, allowDowngrade);
    return {
      operationRoot,
      release,
      manifestSha256: await sha256File(manifestPath),
    };
  }

  private async fetchRelease(
    record: DeviceInstallationRecord,
    version: string,
    rolloutRing: "canary" | "stable",
  ): Promise<Response> {
    const architecture = supportedArchitecture();
    const filename = `faultline-update-${record.paths.platform}-${architecture}-${version}.tgz`;
    const path = [
      rolloutRing === "canary"
        ? "/releases/device-candidate"
        : "/releases/device-update",
      record.paths.platform,
      architecture,
      encodeURIComponent(version),
      encodeURIComponent(filename),
    ].join("/");
    const url = new URL(path, record.brokerOrigin);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("Device updates require HTTPS.");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), releaseInactivityTimeoutMs);
    const init = { signal: controller.signal };
    let response: Response;
    try {
      response = rolloutRing === "canary"
        && this.options.authenticatedFetch
        ? await this.options.authenticatedFetch(path, init)
        : await this.fetcher(url, init);
    } finally {
      clearTimeout(timeout);
    }
    if (response.status === 410) {
      throw new RetiredCandidateReleaseError(
        `Candidate Device release ${version} was retired; clear the requested version before retrying.`,
      );
    }
    if (!response.ok) throw new Error(`Device release request failed (${response.status}).`);
    return response;
  }

  private validateRelease(
    record: DeviceInstallationRecord,
    version: string,
    release: VerifiedDeviceRelease,
    allowDowngrade: boolean,
  ): void {
    if (release.manifest.version !== version) {
      throw new Error("Signed Device release version does not match desired state.");
    }
    const downgrade = compareDeviceVersions(version, record.releaseVersion) < 0;
    if (downgrade && !allowDowngrade) {
      throw new Error(`Device release ${version} is older than installed ${record.releaseVersion}.`);
    }
    if (!downgrade
      && !deviceVersionIncluded(release.manifest.rollback.compatibleFrom, record.releaseVersion)) {
      throw new Error(
        `Device release ${version} is not compatible with installed ${record.releaseVersion}.`,
      );
    }
  }

  private plan(
    record: DeviceInstallationRecord,
    input: {
      desiredVersion?: string;
      allowDowngrade?: boolean;
      rolloutRing: "canary" | "stable";
      updatePolicy: "drain" | "emergency";
    },
    operationId: string,
    staged: { operationRoot: string; manifestSha256: string },
  ): DeviceUpdatePlan {
    return {
      schemaVersion: 1,
      kind: "device-update",
      operationId,
      installationRecordPath: record.lifecycleRequestDirectory
        ? installationRecordPath(record.paths, "machine")
        : resolve(this.options.installationRecordPath),
      stagedRoot: resolve(staged.operationRoot, "payload"),
      statePath: `${record.statusPath}.release.json`,
      desiredVersion: input.desiredVersion!,
      previousVersion: record.releaseVersion,
      allowDowngrade: input.allowDowngrade ?? false,
      rolloutRing: input.rolloutRing,
      updatePolicy: input.updatePolicy,
      manifestSha256: staged.manifestSha256,
      createdAt: new Date().toISOString(),
    };
  }

  private isCoordinator(record: DeviceInstallationRecord): boolean {
    const hasIntake = record.endpoints.some((endpoint) => endpoint.role === "intake");
    return hasIntake ? this.options.role === "intake" : this.options.role === "developer";
  }

  private async organizationId(record: DeviceInstallationRecord): Promise<string> {
    const endpoint = record.endpoints.find((candidate) => candidate.role === this.options.role);
    if (!endpoint) throw new Error("Update coordinator endpoint is not installed.");
    const identity = JSON.parse(await readFile(endpoint.identityPath, "utf8")) as {
      agent?: { organizationId?: unknown };
    };
    if (typeof identity.agent?.organizationId !== "string") {
      throw new Error("Installed endpoint identity does not contain an organization.");
    }
    return identity.agent.organizationId;
  }
}

async function writeReleaseArchive(
  response: Response,
  archivePath: string,
): Promise<void> {
  if (!response.body) throw new Error("Device release response did not contain a body.");
  await rm(archivePath, { force: true });
  let received = 0;
  let inactivityTimer: NodeJS.Timeout;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      clearTimeout(inactivityTimer);
      received += chunk.byteLength;
      if (received > maximumReleaseBytes) {
        callback(new Error("Device release exceeds the 1 GiB update limit."));
        return;
      }
      inactivityTimer = setTimeout(() => {
        limiter.destroy(new Error("Device release download became inactive."));
      }, releaseInactivityTimeoutMs);
      callback(null, chunk);
    },
  });
  inactivityTimer = setTimeout(() => {
    limiter.destroy(new Error("Device release download became inactive."));
  }, releaseInactivityTimeoutMs);
  try {
    await pipeline(
      Readable.from(response.body as unknown as AsyncIterable<Uint8Array>),
      limiter,
      createWriteStream(archivePath, { flags: "wx", mode: 0o600 }),
    );
  } finally {
    clearTimeout(inactivityTimer);
  }
}

function failedUpdateSchedule(updateAttempts: number): {
  nextAttemptAt?: string;
  interventionRequired: boolean;
} {
  const delays = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
  const delay = delays[updateAttempts - 1];
  return delay === undefined
    ? { interventionRequired: true }
    : {
        nextAttemptAt: new Date(Date.now() + delay).toISOString(),
        interventionRequired: false,
      };
}

export function lifecycleSpawnInvocation(
  record: DeviceInstallationRecord,
  planPath: string,
  systemdInvocationId = process.env.INVOCATION_ID,
): { command: string; arguments: string[] } {
  if (record.paths.platform === "windows") {
    return { command: record.lifecycleExecutable, arguments: [planPath] };
  }
  const runtime = installedLifecycleRuntime(record);
  if (record.paths.platform !== "linux" || !systemdInvocationId) {
    return {
      command: runtime,
      arguments: [record.lifecycleExecutable, planPath],
    };
  }
  const operationId = basename(dirname(planPath));
  if (!/^upd_[A-Za-z0-9._-]{8,200}$/.test(operationId)) {
    throw new Error("Device update operation ID is invalid for systemd supervision.");
  }
  return {
    command: "systemd-run",
    arguments: [
      "--user",
      "--quiet",
      "--collect",
      "--no-block",
      `--unit=faultline-device-update-${operationId}`,
      "--service-type=exec",
      "--",
      runtime,
      record.lifecycleExecutable,
      planPath,
    ],
  };
}

function verifier(
  record: DeviceInstallationRecord,
  trust: Readonly<Record<string, ReleaseTrustValue>>,
): DeviceReleaseVerifier {
  return new DeviceReleaseVerifier(trust, {
    platform: record.paths.platform,
    architecture: supportedArchitecture(),
  });
}

function platform(record: DeviceInstallationRecord): {
  os: "windows" | "linux" | "macos";
  architecture: string;
  version: string;
} {
  return {
    os: record.paths.platform,
    architecture: arch(),
    version: process.version,
  };
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Faultline Device releases do not support ${value}.`);
  }
  return value;
}

function updateOperationId(
  deviceId: string,
  version: string,
  requestedAt: string,
): string {
  const digest = createHash("sha256")
    .update(`${deviceId}\0${version}\0${requestedAt}`)
    .digest("hex")
    .slice(0, 24);
  return `upd_${digest}`;
}

function safeArchiveEntry(path: string, type: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (!normalized
    || normalized.includes("\0")
    || normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split("/").some((part) => part === "..")) return false;
  return type === "File" || type === "Directory";
}

function guardedArchiveEntry(
  path: string,
  entry: { type?: unknown; size?: unknown },
  state: { entries: number; bytes: number },
): boolean {
  const type = String(entry.type ?? "File");
  if (!safeArchiveEntry(path, type)) {
    throw new Error("Device release archive contains an unsafe entry.");
  }
  state.entries += 1;
  const size = type === "File" ? Number(entry.size ?? 0) : 0;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("Device release archive contains an invalid entry size.");
  }
  state.bytes += size;
  if (state.entries > 1_000 || state.bytes > 2 * 1024 * 1024 * 1024) {
    throw new Error("Device release archive exceeds extraction safety limits.");
  }
  return true;
}

function validateSpawn(child: ChildProcess): void {
  if (!child.pid) throw new Error("Device lifecycle runner did not start.");
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : "Device update failed.").slice(0, 2_000);
}

async function lifecycleExecutionActive(lockPath: string): Promise<boolean> {
  const owner = resolve(lockPath, "owner");
  const metadata = await stat(owner).catch(() => undefined);
  if (!metadata || Date.now() - metadata.mtimeMs > 30 * 60_000) return false;
  const pid = Number(await readFile(owner, "utf8").catch(() => "0"));
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
