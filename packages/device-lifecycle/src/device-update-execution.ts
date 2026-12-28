import { arch } from "node:os";
import { dirname, resolve } from "node:path";
import {
  type DeviceReleaseState,
  type DeviceRole,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import { LocalStatusRepository } from "@faultline/local-manager";
import {
  installVerifiedDeviceRelease,
  installedNodePaths,
  installedServiceDefinitions,
  pruneInstalledDeviceReleases,
  type InstalledDeviceRelease,
} from "./device-update-files.js";
import {
  compareDeviceVersions,
  deviceVersionIncluded,
  validateDeviceUpdatePlan,
  type DeviceUpdatePlan,
} from "./device-update-plan.js";
import {
  DeviceReleaseStateRepository,
} from "./device-release-state.js";
import {
  readInstallationRecord,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import {
  createPlatformServiceController,
  installedServiceContext,
} from "./service-factory.js";
import type { EndpointServiceDefinition } from "./service-controller.js";
import {
  DeviceReleaseVerifier,
  sha256File,
  type ReleaseTrustValue,
} from "./release-verifier.js";
import {
  claimLifecycleExecutionLock,
  releaseLifecycleExecutionLock,
  removeOwnedLifecycleOperation,
  runManagerSelfCheck,
  validateOwnedLifecycleOperation,
} from "./lifecycle-operation.js";

export interface DeviceUpdateExecutionOptions {
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  serviceFactory?: typeof createPlatformServiceController;
  selfCheck?: (nodePath: string, managerPath: string) => Promise<void>;
}

export async function executeDeviceUpdatePlan(
  claimedPath: string,
  input: unknown,
  options: DeviceUpdateExecutionOptions,
): Promise<void> {
  const plan = validateDeviceUpdatePlan(input);
  await validateOwnedLifecycleOperation({
    claimedPath,
    operationId: plan.operationId,
    stagedRoot: plan.stagedRoot,
    statePath: plan.statePath,
    stateRoot: resolve(dirname(claimedPath), "..", ".."),
    operationLabel: "Device update",
  });
  const lock = await claimLifecycleExecutionLock(claimedPath);
  if (!lock) return;
  const stateRepository = new DeviceReleaseStateRepository(plan.statePath);
  try {
    const record = await readInstallationRecord(plan.installationRecordPath);
    if (record.releaseVersion === plan.desiredVersion) {
      const prior = await stateRepository.read();
      if (prior && prior.desiredVersion === plan.desiredVersion) {
        await writeLocalStatus(record, plan.desiredVersion, "healthy");
        await stateRepository.replace({
          ...prior,
          currentVersion: plan.desiredVersion,
          previousVersion: plan.previousVersion,
          stagedVersion: undefined,
          state: "healthy",
          completedAt: new Date().toISOString(),
          failureDetail: undefined,
          rollbackDetail: undefined,
        });
      }
      return;
    }
    validateRecord(record, plan);
    const release = await verifier(record, options.trust).verify(
      resolve(plan.stagedRoot, "manifest.json"),
      plan.stagedRoot,
    );
    if (release.manifest.version !== plan.desiredVersion
      || await sha256File(release.manifestPath) !== plan.manifestSha256
      || (compareDeviceVersions(plan.desiredVersion, record.releaseVersion) < 0
        ? !plan.allowDowngrade
        : !deviceVersionIncluded(
            release.manifest.rollback.compatibleFrom,
            record.releaseVersion,
          ))) {
      throw new Error("Staged Device release does not match the authorized update plan.");
    }
    const priorState = await requiredState(stateRepository, record, plan);
    const serviceContext = options.serviceFactory
      ? {}
      : await installedServiceContext(record);
    const oldServices = (options.serviceFactory ?? createPlatformServiceController)({
      paths: record.paths,
      nodePaths: installedNodePaths(record),
      ...serviceContext,
    });
    const priorDefinitions = new Map(
      installedServiceDefinitions(record).map((definition) => [
        definition.role,
        definition,
      ]),
    );
    await stateRepository.replace({ ...priorState, state: "installing" });
    for (const endpoint of record.endpoints) {
      await oldServices.stop(endpoint.role).catch(() => undefined);
    }
    let installed: InstalledDeviceRelease | undefined;
    try {
      installed = await installVerifiedDeviceRelease(record, release);
      const nextServices = (options.serviceFactory ?? createPlatformServiceController)({
        paths: record.paths,
        nodePaths: installed.nodePaths,
        ...serviceContext,
      });
      for (const definition of installed.definitions) {
        await nextServices.install({ ...definition, setupOnly: true });
        await nextServices.start(definition.role, true);
      }
      // The execution lock owns progress even if a legacy agent restaged during activation.
      await stateRepository.replace({
        ...priorState,
        state: "verifying",
        componentHealth: installed.componentHealth,
      });
      let endpointHealth = new Map<DeviceRole, boolean>();
      for (const endpoint of record.endpoints) {
        const health = await nextServices.health(endpoint.role, {} as never);
        const healthy = health.healthy
          && health.installedVersion === plan.desiredVersion;
        endpointHealth.set(endpoint.role, healthy);
        if (!healthy && isCriticalEndpoint(record, endpoint.role)) {
          throw new Error(`${endpoint.role} did not report exact release ${plan.desiredVersion}.`);
        }
      }
      await (options.selfCheck ?? runManagerSelfCheck)(
        installed.managerNodePath,
        installed.managerExecutable,
      );
      for (const role of activationOrder(record)) {
        await nextServices.activate(role);
      }
      for (const endpoint of record.endpoints) {
        let health = await nextServices.health(endpoint.role, {} as never);
        if (!health.healthy || health.installedVersion !== plan.desiredVersion) {
          await nextServices.start(endpoint.role, true).catch(() => undefined);
          health = await nextServices.health(endpoint.role, {} as never);
        }
        const healthy = health.healthy
          && health.installedVersion === plan.desiredVersion;
        endpointHealth.set(endpoint.role, healthy);
        if (!healthy && isCriticalEndpoint(record, endpoint.role)) {
          throw new Error(`${endpoint.role} activation health check failed.`);
        }
      }
      const componentHealth: Record<string, "healthy" | "unhealthy"> = Object.fromEntries(
        release.manifest.components.map((component) => [
          component.name,
          component.roles.length === 0
            || component.roles.every((role) => endpointHealth.get(role))
            ? "healthy"
            : "unhealthy",
        ]),
      );
      const nextRecord = updatedRecord(record, installed, plan.desiredVersion);
      await writeInstallationRecords(
        record.paths,
        nextRecord,
        record.endpoints.some((endpoint) => endpoint.role === "intake")
          ? true
          : ["user"],
      );
      await writeLocalStatus(record, plan.desiredVersion, "healthy");
      await stateRepository.write({
        ...priorState,
        currentVersion: plan.desiredVersion,
        previousVersion: plan.previousVersion,
        stagedVersion: undefined,
        state: "healthy",
        componentHealth,
        completedAt: new Date().toISOString(),
        failureDetail: undefined,
        rollbackDetail: undefined,
        updateAttempts: 0,
        nextAttemptAt: undefined,
        interventionRequired: false,
      });
      await pruneInstalledDeviceReleases(nextRecord, [
        plan.desiredVersion,
        plan.previousVersion,
        release.manifest.rollback.minimumRetainedVersion,
      ]).catch(() => undefined);
    } catch (error) {
      await rollback(
        record,
        priorDefinitions,
        stateRepository,
        priorState,
        safeError(error),
        options,
        serviceContext,
      );
      throw error;
    }
  } catch (error) {
    const prior = await stateRepository.read().catch(() => undefined);
    if (prior && !["rolled_back", "healthy"].includes(prior.state)) {
      await stateRepository.replace({
        ...prior,
        state: "failed",
        failureDetail: safeError(error),
        completedAt: new Date().toISOString(),
        ...failedUpdateSchedule(prior),
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    await releaseLifecycleExecutionLock(lock);
    await removeOwnedLifecycleOperation(dirname(claimedPath), plan.operationId)
      .catch(() => false);
  }
}

async function rollback(
  record: DeviceInstallationRecord,
  definitions: Map<DeviceRole, EndpointServiceDefinition>,
  stateRepository: DeviceReleaseStateRepository,
  state: DeviceReleaseState,
  detail: string,
  options: DeviceUpdateExecutionOptions,
  serviceContext: Partial<Parameters<typeof createPlatformServiceController>[0]>,
): Promise<void> {
  await stateRepository.replace({
    ...state,
    state: "rolling_back",
    failureDetail: detail,
  });
  const services = (options.serviceFactory ?? createPlatformServiceController)({
    paths: record.paths,
    nodePaths: installedNodePaths(record),
    ...serviceContext,
  });
  try {
    for (const endpoint of record.endpoints) {
      await services.stop(endpoint.role).catch(() => undefined);
    }
    for (const definition of definitions.values()) {
      await services.install(definition);
      await services.activate(definition.role);
    }
    for (const endpoint of record.endpoints) {
      const health = await services.health(endpoint.role, {} as never);
      if (!health.healthy || health.installedVersion !== record.releaseVersion) {
        throw new Error(`${endpoint.role} rollback health check failed.`);
      }
    }
    await writeLocalStatus(record, record.releaseVersion, "rolled_back");
    await stateRepository.write({
      ...state,
      state: "rolled_back",
      currentVersion: record.releaseVersion,
      stagedVersion: undefined,
      failureDetail: undefined,
      rollbackDetail: `Release ${state.desiredVersion} failed and ${record.releaseVersion} was restored: ${detail}`,
      completedAt: new Date().toISOString(),
      ...failedUpdateSchedule(state),
    });
  } catch (rollbackError) {
    for (const definition of definitions.values()) {
      await services.install(definition).catch(() => undefined);
      await services.start(definition.role, true).catch(() => undefined);
      await services.activate(definition.role).catch(() => undefined);
    }
    await stateRepository.replace({
      ...state,
      state: "failed",
      failureDetail: `Update failed (${detail}); rollback also failed (${safeError(rollbackError)}).`,
      completedAt: new Date().toISOString(),
      ...failedUpdateSchedule(state),
    });
  }
}

function isCriticalEndpoint(
  record: DeviceInstallationRecord,
  role: DeviceRole,
): boolean {
  const hasIntake = record.endpoints.some((endpoint) => endpoint.role === "intake");
  return hasIntake ? role === "intake" : role === "developer";
}

function failedUpdateSchedule(state: DeviceReleaseState): Pick<
  DeviceReleaseState,
  "nextAttemptAt" | "interventionRequired"
> {
  const delays = [15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
  const delay = delays[state.updateAttempts - 1];
  return delay === undefined
    ? { nextAttemptAt: undefined, interventionRequired: true }
    : {
        nextAttemptAt: new Date(Date.now() + delay).toISOString(),
        interventionRequired: false,
      };
}

async function requiredState(
  repository: DeviceReleaseStateRepository,
  record: DeviceInstallationRecord,
  plan: DeviceUpdatePlan,
): Promise<DeviceReleaseState> {
  const state = await repository.read();
  if (!state
    || state.deviceId !== record.deviceId
    || state.desiredVersion !== plan.desiredVersion
    || state.currentVersion !== plan.previousVersion
    || state.manifestSha256 !== plan.manifestSha256) {
    throw new Error("Persisted Device release state does not match the lifecycle plan.");
  }
  return state;
}

function updatedRecord(
  record: DeviceInstallationRecord,
  installed: InstalledDeviceRelease,
  version: string,
): DeviceInstallationRecord {
  return {
    ...record,
    releaseVersion: version,
    lifecycleExecutable: installed.lifecycleExecutable,
    lifecycleRequestDirectory:
      record.lifecycleRequestDirectory
      ?? (record.paths.platform === "macos"
        && record.endpoints.some((endpoint) => endpoint.role === "intake")
        ? resolve(record.paths.machine.data, "lifecycle-requests")
        : undefined),
    endpoints: record.endpoints.map((endpoint) => ({
      ...endpoint,
      installRoot: installed.endpointInstallRoots[endpoint.role] ?? endpoint.installRoot,
    })),
    updatedAt: new Date().toISOString(),
  };
}

function activationOrder(record: DeviceInstallationRecord): DeviceRole[] {
  return record.endpoints
    .map((endpoint) => endpoint.role)
    .sort((left, right) => {
      if (left === right) return 0;
      return left === "intake" ? -1 : 1;
    });
}

async function writeLocalStatus(
  record: DeviceInstallationRecord,
  version: string,
  updateState: "healthy" | "rolled_back",
): Promise<void> {
  const repository = new LocalStatusRepository(record.statusPath);
  const prior = await repository.read();
  if (!prior) return;
  const next: LocalDeviceStatusProjection = {
    ...prior,
    managerVersion: version,
    desiredVersion: version,
    previousVersion: prior.managerVersion,
    updateState,
    updateHistory: [
      {
        fromVersion: prior.managerVersion,
        toVersion: version,
        state: updateState,
        completedAt: new Date().toISOString(),
        detail: updateState === "rolled_back"
          ? `Update failed; Device release ${version} was restored.`
          : `Device release ${version} passed all health checks.`,
      },
      ...(prior.updateHistory ?? []),
    ].slice(0, 20),
    endpoints: prior.endpoints.map((endpoint) => ({
      ...endpoint,
      installedVersion: version,
      healthState: "healthy",
      connectionState: "connecting",
    })),
    safeDetail: updateState === "rolled_back"
      ? `Update failed; Device release ${version} was restored.`
      : `Device release ${version} passed all health checks.`,
    updatedAt: new Date().toISOString(),
  };
  await repository.write(next);
}

function validateRecord(record: DeviceInstallationRecord, plan: DeviceUpdatePlan): void {
  if (record.releaseVersion !== plan.previousVersion) {
    throw new Error("Device installation version no longer matches the update plan.");
  }
}

function verifier(
  record: DeviceInstallationRecord,
  trust: Readonly<Record<string, ReleaseTrustValue>>,
): DeviceReleaseVerifier {
  const architecture = arch();
  if (architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`Faultline Device releases do not support ${architecture}.`);
  }
  return new DeviceReleaseVerifier(trust, {
    platform: record.paths.platform,
    architecture,
  });
}

function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : "Device update failed.").slice(0, 2_000);
}
