import {
  createPublicKey,
  verify as verifySignature,
} from "node:crypto";
import {
  lstat,
  readFile,
} from "node:fs/promises";
import { arch } from "node:os";
import {
  posix,
  resolve,
  win32,
} from "node:path";
import {
  DEVICE_STATE_SCHEMA_VERSION,
  redactCredentials,
  type DeviceRole,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import { LocalStatusRepository } from "@faultline/local-manager";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { assertPathContained } from "@faultline/platform-paths";
import { repairCrypto } from "./device-repair-crypto.js";
import {
  installVerifiedDeviceRelease,
  installedNodePaths,
  installedServiceDefinitions,
} from "./device-update-files.js";
import {
  deviceRepairUserIdentityAttestationChallenge,
  deviceRepairEndpointIdentityBindingSha256,
  DeviceRepairStateRepository,
  validateDeviceRepairPlan,
  type DeviceRepairPlan,
  type DeviceRepairState,
} from "./device-repair-plan.js";
import {
  readInstallationRecord,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import {
  claimLifecycleExecutionLock,
  releaseLifecycleExecutionLock,
  runManagerSelfCheck,
  validateOwnedLifecycleOperation,
} from "./lifecycle-operation.js";
import {
  DeviceReleaseVerifier,
  sha256File,
  type ReleaseTrustValue,
} from "./release-verifier.js";
import {
  createPlatformServiceController,
  installedServiceContext,
} from "./service-factory.js";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";

interface EndpointIdentitySnapshot {
  role: DeviceRole;
  endpointId: string;
  identityPath: string;
  bindingDigest: string;
  keyId: string;
}

interface RoleHealth {
  role: DeviceRole;
  endpointId: string;
  installedVersion: string;
  owningUserLabel?: string;
  capabilities: Array<{ id: string; version: number }>;
  appliedRevisionId?: string;
  appliedRevisionAuthor?: string;
}

export interface DeviceRepairExecutionOptions {
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  serviceFactory?: typeof createPlatformServiceController;
  cryptoFactory?: (
    dataRoot: string,
    role?: "device" | DeviceRole,
  ) => Promise<PlatformCryptoProvider>;
  selfCheck?: (
    nodePath: string,
    managerPath: string,
  ) => Promise<void>;
}

export async function executeDeviceRepairPlan(
  claimedPath: string,
  input: unknown,
  options: DeviceRepairExecutionOptions,
): Promise<void> {
  const plan = validateDeviceRepairPlan(input);
  await validateOwnedLifecycleOperation({
    claimedPath,
    operationId: plan.operationId,
    stagedRoot: plan.stagedRoot,
    statePath: plan.statePath,
    operationLabel: "Device repair",
  });
  const lock = await claimLifecycleExecutionLock(claimedPath);
  if (!lock) {
    throw new Error("Device repair is already running.");
  }
  const state = new DeviceRepairStateRepository(plan.statePath);
  let record: DeviceInstallationRecord | undefined;
  let services: DeviceServiceController | undefined;
  let priorDefinitions: EndpointServiceDefinition[] = [];
  try {
    record = await readInstallationRecord(plan.installationRecordPath);
    validateRecord(record, plan);
    const priorStatus = await repairableStatus(record);
    const priorState = await state.read();
    const attempt = matchingState(priorState, record, plan)
      ? priorState!.attempt + 1
      : 1;
    await writeState(
      state,
      record,
      plan,
      attempt,
      "verifying-identity",
    );
    const release = await verifier(record, options.trust).verify(
      resolve(plan.stagedRoot, "manifest.json"),
      plan.stagedRoot,
    );
    if (
      release.manifest.version !== record.releaseVersion
      || await sha256File(release.manifestPath) !== plan.manifestSha256
    ) {
      throw new Error(
        "Signed repair payload does not match the installed Device release.",
      );
    }
    const cryptoFactory = options.cryptoFactory
      ?? ((dataRoot: string, role: "device" | DeviceRole = "device") =>
        repairCrypto(release, dataRoot, role));
    await verifyDeviceBinding(record, plan, cryptoFactory);
    const identities = await verifyEndpointIdentities(
      record,
      plan,
      cryptoFactory,
    );
    const serviceContext = options.serviceFactory
      ? {}
      : await installedServiceContext(record);
    services = (options.serviceFactory
      ?? createPlatformServiceController)({
        paths: record.paths,
        nodePaths: installedNodePaths(record),
        ...serviceContext,
      });
    priorDefinitions = installedServiceDefinitions(record)
      .filter((definition) => plan.roles.includes(definition.role));
    await writeState(
      state,
      record,
      plan,
      attempt,
      "restoring-components",
    );
    for (const role of repairOrder(plan.roles)) {
      await services.stop(role).catch(() => undefined);
    }
    const installed = await installVerifiedDeviceRelease(record, release, {
      roles: plan.roles,
      repairConflicts: true,
    });
    const repairedServices = (options.serviceFactory
      ?? createPlatformServiceController)({
        paths: record.paths,
        nodePaths: installed.nodePaths,
        ...serviceContext,
      });
    services = repairedServices;
    for (const definition of installed.definitions) {
      await repairedServices.install({ ...definition, setupOnly: true });
    }
    for (const role of repairOrder(plan.roles)) {
      await repairedServices.start(role, true);
      await exactRoleHealth(
        repairedServices,
        record,
        role,
        false,
      );
    }
    await (options.selfCheck ?? runManagerSelfCheck)(
      installed.managerNodePath,
      installed.managerExecutable,
    );
    await verifyIdentityDigests(identities);
    await writeState(
      state,
      record,
      plan,
      attempt,
      "verifying-health",
    );
    const healthByRole = new Map<DeviceRole, RoleHealth>();
    for (const role of repairOrder(plan.roles)) {
      await repairedServices.activate(role);
      healthByRole.set(role, await exactRoleHealth(
        repairedServices,
        record,
        role,
        true,
      ));
    }
    for (const endpoint of record.endpoints) {
      if (!healthByRole.has(endpoint.role)) {
        healthByRole.set(endpoint.role, await exactRoleHealth(
          repairedServices,
          record,
          endpoint.role,
          true,
        ));
      }
    }
    await verifyIdentityDigests(identities);
    const nextStatus = await writeHealthyStatus(
      record,
      plan,
      priorStatus,
      [...healthByRole.values()],
    );
    await preserveRepairSeed(record, nextStatus);
    await writeState(
      state,
      record,
      plan,
      attempt,
      "healthy",
      `Release ${record.releaseVersion} passed identity, component, service, and broker health verification.`,
    );
  } catch (error) {
    const restoreFailure = services && priorDefinitions.length
      ? await restoreServiceDefinitions(services, priorDefinitions)
      : undefined;
    const detail = safeError(error, restoreFailure);
    if (record) {
      const prior = await state.read().catch(() => undefined);
      await writeState(
        state,
        record,
        plan,
        prior?.attempt ?? 1,
        "failed",
        detail,
      ).catch(() => undefined);
      await writeFailedStatus(record, detail).catch(() => undefined);
    }
    throw new Error(detail);
  } finally {
    await releaseLifecycleExecutionLock(lock);
  }
}

async function verifyDeviceBinding(
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
  cryptoFactory: (
    dataRoot: string,
    role?: "device" | DeviceRole,
  ) => Promise<PlatformCryptoProvider>,
): Promise<void> {
  if (!record.bindingKeyId) {
    throw new Error(
      "Device binding identity is missing; re-enrollment is required.",
    );
  }
  if (plan.userIdentityAttestation) {
    const attestation = plan.userIdentityAttestation;
    if (
      !record.bindingPublicJwk
      || attestation.bindingKeyId !== record.bindingKeyId
      || !validUserIdentityAttestationSignature(
        record.bindingPublicJwk,
        plan,
        attestation,
      )
    ) {
      throw new Error(
        "Device binding identity is unusable; re-enrollment is required.",
      );
    }
    return;
  }
  const provider = await cryptoFactory(record.deviceCryptoRoot, "device");
  const signature = await provider.sign(
    record.bindingKeyId,
    `${plan.operationId}:device-binding`,
  ).catch(() => undefined);
  if (!signature || signature.keyId !== record.bindingKeyId) {
    throw new Error(
      "Device binding identity is unusable; re-enrollment is required.",
    );
  }
}

async function verifyEndpointIdentities(
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
  cryptoFactory: (
    dataRoot: string,
    role?: "device" | DeviceRole,
  ) => Promise<PlatformCryptoProvider>,
): Promise<EndpointIdentitySnapshot[]> {
  const snapshots = await Promise.all(record.endpoints.map(async (endpoint) => {
    const role = endpoint.role;
    const metadata = await lstat(endpoint.identityPath)
      .catch(() => undefined);
    if (
      !metadata
      || !metadata.isFile()
      || metadata.isSymbolicLink()
      || metadata.size < 2
      || metadata.size > 2 * 1024 * 1024
    ) {
      throw new Error(
        `${role} endpoint identity is invalid; re-enrollment is required.`,
      );
    }
    let identity: {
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
    try {
      identity = JSON.parse(
        await readFile(endpoint.identityPath, "utf8"),
      ) as typeof identity;
    } catch {
      throw new Error(
        `${role} endpoint identity is unreadable; re-enrollment is required.`,
      );
    }
    if (
      identity.version !== 4
      || identity.agent?.id !== endpoint.endpointId
      || (identity.agent.deviceId !== undefined
        && identity.agent.deviceId !== record.deviceId)
      || identity.agent.status === "revoked"
      || typeof identity.signingKey?.keyId !== "string"
      || identity.signingKey.algorithm !== "ES256"
    ) {
      throw new Error(
        `${role} endpoint identity is mismatched or revoked; re-enrollment is required.`,
      );
    }
    const bindingDigest = deviceRepairEndpointIdentityBindingSha256({
      version: identity.version,
      endpointId: identity.agent.id,
      deviceId: typeof identity.agent.deviceId === "string"
        ? identity.agent.deviceId
        : undefined,
      role,
      keyId: identity.signingKey.keyId,
      algorithm: identity.signingKey.algorithm,
    });
    const userProof = role === "developer"
      ? plan.userIdentityAttestation?.endpointProofs.find(
          (proof) => proof.endpointId === endpoint.endpointId,
        )
      : undefined;
    if (userProof) {
      if (
        userProof.keyId !== identity.signingKey.keyId
        || (userProof.identityBindingSha256 !== undefined
          ? userProof.identityBindingSha256 !== bindingDigest
          : userProof.identitySha256 !== await sha256File(
              endpoint.identityPath,
            ))
      ) {
        throw new Error(
          `${role} endpoint key is unusable; re-enrollment is required.`,
        );
      }
    } else {
      const provider = await cryptoFactory(endpoint.platformCryptoRoot, role);
      const signature = await provider.sign(
        identity.signingKey.keyId,
        `${plan.operationId}:${role}-endpoint`,
      ).catch(() => undefined);
      if (!signature || signature.keyId !== identity.signingKey.keyId) {
        throw new Error(
          `${role} endpoint key is unusable; re-enrollment is required.`,
        );
      }
    }
    return {
      role,
      endpointId: endpoint.endpointId,
      identityPath: endpoint.identityPath,
      bindingDigest,
      keyId: identity.signingKey.keyId,
    };
  }));
  const attested = plan.userIdentityAttestation?.endpointProofs.length ?? 0;
  const developers = snapshots.filter((snapshot) =>
    snapshot.role === "developer").length;
  if (plan.userIdentityAttestation && attested !== developers) {
    throw new Error(
      "Developer endpoint key is unusable; re-enrollment is required.",
    );
  }
  return snapshots;
}

function validUserIdentityAttestationSignature(
  publicJwk: NonNullable<DeviceInstallationRecord["bindingPublicJwk"]>,
  plan: DeviceRepairPlan,
  attestation: NonNullable<DeviceRepairPlan["userIdentityAttestation"]>,
): boolean {
  const { signature, ...unsigned } = attestation;
  try {
    return verifySignature(
      "sha256",
      Buffer.from(
        deviceRepairUserIdentityAttestationChallenge(plan, unsigned),
        "utf8",
      ),
      createPublicKey({ key: publicJwk, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
}

async function verifyIdentityDigests(
  snapshots: EndpointIdentitySnapshot[],
): Promise<void> {
  for (const snapshot of snapshots) {
    const bindingDigest = await readIdentityBindingDigest(snapshot)
      .catch(() => undefined);
    if (bindingDigest !== snapshot.bindingDigest) {
      throw new Error(
        `${snapshot.role} identity changed during repair; repair failed closed.`,
      );
    }
  }
}

async function readIdentityBindingDigest(
  snapshot: EndpointIdentitySnapshot,
): Promise<string> {
  const identity = JSON.parse(
    await readFile(snapshot.identityPath, "utf8"),
  ) as {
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
  if (
    identity.version !== 4
    || identity.agent?.id !== snapshot.endpointId
    || identity.agent.status === "revoked"
    || identity.signingKey?.keyId !== snapshot.keyId
    || identity.signingKey.algorithm !== "ES256"
  ) {
    throw new Error("Endpoint identity binding changed.");
  }
  return deviceRepairEndpointIdentityBindingSha256({
    version: identity.version,
    endpointId: identity.agent.id,
    deviceId: typeof identity.agent.deviceId === "string"
      ? identity.agent.deviceId
      : undefined,
    role: snapshot.role,
    keyId: identity.signingKey.keyId,
    algorithm: identity.signingKey.algorithm,
  });
}

async function exactRoleHealth(
  services: DeviceServiceController,
  record: DeviceInstallationRecord,
  role: DeviceRole,
  requireBroker: boolean,
): Promise<RoleHealth> {
  const endpoint = record.endpoints.find(
    (candidate) => candidate.role === role,
  )!;
  const health = await services.health(role, {} as never);
  if (requireBroker && health.brokerIdentityRejected) {
    throw new Error(
      `${role} broker identity is revoked or no longer active; re-enrollment is required.`,
    );
  }
  if (
    !health.healthy
    || health.installedVersion !== record.releaseVersion
    || (requireBroker && (
      health.brokerConnected !== true
      || health.endpointId !== endpoint.endpointId
    ))
  ) {
    throw new Error(
      requireBroker
        ? `${role} did not reconnect to the broker as the installed endpoint.`
        : `${role} did not pass setup-only release health verification.`,
    );
  }
  return {
    role,
    endpointId: endpoint.endpointId,
    installedVersion: health.installedVersion,
    owningUserLabel: health.owningUserLabel,
    capabilities: health.capabilities,
    appliedRevisionId: health.appliedRevisionId,
    appliedRevisionAuthor: health.appliedRevisionAuthor,
  };
}

async function repairableStatus(
  record: DeviceInstallationRecord,
): Promise<LocalDeviceStatusProjection | undefined> {
  let prior: LocalDeviceStatusProjection | undefined;
  try {
    prior = await new LocalStatusRepository(record.statusPath).read();
  } catch (error) {
    if (record.statusSeed) return undefined;
    throw error;
  }
  if (prior && prior.deviceId !== record.deviceId) {
    throw new Error(
      "Local Device status belongs to another identity; re-enrollment is required.",
    );
  }
  if (!prior && !record.statusSeed) {
    throw new Error(
      "Local Device status cannot be reconstructed without its preserved status seed.",
    );
  }
  return prior;
}

async function writeHealthyStatus(
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
  prior: LocalDeviceStatusProjection | undefined,
  health: RoleHealth[],
): Promise<LocalDeviceStatusProjection> {
  const base = prior ?? statusFromSeed(record);
  const byRole = new Map(health.map((item) => [item.role, item]));
  const endpoints = record.endpoints.map((endpoint) => {
    const current = base.endpoints.find(
      (candidate) => candidate.role === endpoint.role,
    );
    const repaired = byRole.get(endpoint.role);
    return repaired
      ? {
          role: endpoint.role,
          installed: true,
          lifecycleState: "active" as const,
          healthState: "healthy" as const,
          readinessState: "ready" as const,
          installedVersion: repaired.installedVersion,
          owningUserLabel: repaired.owningUserLabel
            ?? current?.owningUserLabel,
          connectionState: "online" as const,
          capabilitySummary: repaired.capabilities.map((capability) => ({
            id: capability.id,
            state: "ready" as const,
          })),
        }
      : current ?? {
          role: endpoint.role,
          installed: true,
          lifecycleState: "active" as const,
          healthState: "unknown" as const,
          readinessState: "not_ready" as const,
          installedVersion: record.releaseVersion,
          connectionState: "offline" as const,
          capabilitySummary: [],
        };
  });
  const next: LocalDeviceStatusProjection = {
    ...base,
    deviceId: record.deviceId,
    enrollmentState: "active",
    managerVersion: record.releaseVersion,
    desiredVersion: record.releaseVersion,
    updateState: "healthy",
    endpoints,
    brokerOrigin: record.brokerOrigin,
    brokerConnection: "online",
    safeDetail: `Repair ${plan.operationId} restored and verified ${plan.roles.join(" and ")}.`,
    updatedAt: new Date().toISOString(),
  };
  await new LocalStatusRepository(record.statusPath).write(next);
  return next;
}

function statusFromSeed(
  record: DeviceInstallationRecord,
): LocalDeviceStatusProjection {
  const seed = record.statusSeed;
  if (!seed) {
    throw new Error("Local Device status seed is unavailable.");
  }
  return {
    schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
    deviceId: record.deviceId,
    hostname: seed.hostname,
    friendlyName: seed.friendlyName,
    platform: seed.platform,
    enrollmentState: "active",
    assuranceLevel: seed.assuranceLevel,
    assuranceProvider: seed.assuranceProvider,
    managerVersion: record.releaseVersion,
    desiredVersion: record.releaseVersion,
    updateState: "pending",
    endpoints: [],
    brokerOrigin: record.brokerOrigin,
    brokerConnection: "connecting",
    updatedAt: new Date().toISOString(),
  };
}

async function preserveRepairSeed(
  record: DeviceInstallationRecord,
  status: LocalDeviceStatusProjection,
): Promise<void> {
  const next: DeviceInstallationRecord = {
    ...record,
    statusSeed: {
      hostname: status.hostname,
      friendlyName: status.friendlyName,
      platform: status.platform,
      assuranceLevel: status.assuranceLevel,
      assuranceProvider: status.assuranceProvider,
    },
    updatedAt: new Date().toISOString(),
  };
  await writeInstallationRecords(
    record.paths,
    next,
    record.endpoints.some((endpoint) => endpoint.role === "intake")
      ? ["user", "machine"]
      : ["user"],
  );
}

async function writeFailedStatus(
  record: DeviceInstallationRecord,
  detail: string,
): Promise<void> {
  const repository = new LocalStatusRepository(record.statusPath);
  const prior = await repository.read().catch(() => undefined);
  if (!prior) return;
  await repository.write({
    ...prior,
    updateState: "failed",
    brokerConnection: "degraded",
    safeDetail: detail,
    updatedAt: new Date().toISOString(),
  });
}

async function restoreServiceDefinitions(
  services: DeviceServiceController,
  definitions: EndpointServiceDefinition[],
): Promise<string | undefined> {
  try {
    for (const definition of definitions) {
      await services.install(definition);
      await services.start(definition.role, false);
    }
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? error.message
      : "service restoration failed";
  }
}

async function writeState(
  repository: DeviceRepairStateRepository,
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
  attempt: number,
  state: DeviceRepairState["state"],
  detail?: string,
): Promise<DeviceRepairState> {
  const prior = await repository.read().catch(() => undefined);
  const now = new Date().toISOString();
  return repository.write({
    schemaVersion: 1,
    operationId: plan.operationId,
    deviceId: record.deviceId,
    releaseVersion: record.releaseVersion,
    roles: plan.roles,
    state,
    attempt,
    startedAt: prior?.startedAt ?? now,
    updatedAt: now,
    detail,
  });
}

function matchingState(
  state: DeviceRepairState | undefined,
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
): boolean {
  return Boolean(
    state
    && state.operationId === plan.operationId
    && state.deviceId === record.deviceId
    && state.releaseVersion === record.releaseVersion,
  );
}

function validateRecord(
  record: DeviceInstallationRecord,
  plan: DeviceRepairPlan,
): void {
  const pathApi = record.paths.platform === "windows" ? win32 : posix;
  const selected = pathApi.resolve(plan.installationRecordPath);
  const allowed = [
    pathApi.resolve(record.paths.user.config, "installation.json"),
    pathApi.resolve(record.paths.machine.config, "installation.json"),
  ];
  if (!allowed.includes(selected)) {
    throw new Error(
      "Repair installation record is outside Faultline configuration roots.",
    );
  }
  const installed = new Set(
    record.endpoints.map((endpoint) => endpoint.role),
  );
  if (plan.roles.some((role) => !installed.has(role))) {
    throw new Error("Repair plan selects an uninstalled endpoint role.");
  }
  assertPathContained(plan.statePath, resolve(plan.stagedRoot, ".."));
}

function verifier(
  record: DeviceInstallationRecord,
  trust: Readonly<Record<string, ReleaseTrustValue>>,
): DeviceReleaseVerifier {
  const architecture = arch();
  if (architecture !== "x64" && architecture !== "arm64") {
    throw new Error(
      `Faultline Device releases do not support ${architecture}.`,
    );
  }
  return new DeviceReleaseVerifier(trust, {
    platform: record.paths.platform,
    architecture,
  });
}

function repairOrder(roles: readonly DeviceRole[]): DeviceRole[] {
  return [...roles].sort((left, right) => {
    if (left === right) return 0;
    return left === "intake" ? -1 : 1;
  });
}

function safeError(
  error: unknown,
  restoreFailure?: string,
): string {
  const primary = redactCredentials(
    error instanceof Error ? error.message : "Device repair failed.",
  );
  const combined = restoreFailure
    ? `${primary} Service restoration also failed: ${redactCredentials(restoreFailure)}`
    : primary;
  return combined.slice(0, 2_000);
}
