import { randomUUID } from "node:crypto";
import {
  chown,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, posix, resolve, win32 } from "node:path";
import {
  AgentPlatformSchema,
  AgentIdSchema,
  DeviceIdSchema,
  OrganizationIdSchema,
  DeviceAssuranceLevelSchema,
  DeviceAssuranceProviderSchema,
  DeviceBindingPublicKeySchema,
  SafeAssuranceEvidenceSchema,
  type AgentPlatform,
  type DeviceAssuranceLevel,
  type DeviceAssuranceProvider,
  type DeviceRole,
  type SafeAssuranceEvidence,
} from "@faultline/contracts";
import type { KeyDescriptor } from "@faultline/platform-crypto";
import {
  assertPathContained,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import type { InstallerJournal } from "@faultline/installer-core";
import type { RecordedWorktree } from "./cleanup-runner.js";
import { lockInstallationRecord } from "./installation-record-lock.js";

export interface InstalledEndpointRecord {
  endpointId: string;
  role: DeviceRole;
  owningUserLabel?: string;
  owningUserId?: number;
  identityPath: string;
  platformCryptoRoot: string;
  serviceStatePath: string;
  installRoot: string;
}

export interface DeviceInstallationRecord {
  schemaVersion: 1;
  deviceId: string;
  organizationId?: string;
  releaseVersion: string;
  brokerOrigin: string;
  installationOwnershipId?: string;
  bindingKeyId?: string;
  bindingPublicJwk?: KeyDescriptor["publicJwk"];
  machineCommitment?: string;
  assuranceEvidence?: SafeAssuranceEvidence;
  deviceCryptoRoot: string;
  statusPath: string;
  statusSeed?: {
    hostname: string;
    friendlyName: string;
    platform: AgentPlatform;
    assuranceLevel?: DeviceAssuranceLevel;
    assuranceProvider?: DeviceAssuranceProvider;
  };
  paths: FaultlinePlatformPaths;
  lifecycleExecutable: string;
  lifecycleRequestDirectory?: string;
  endpoints: InstalledEndpointRecord[];
  worktrees: RecordedWorktree[];
  updatedAt: string;
}

export function installationRecordPath(
  paths: FaultlinePlatformPaths,
  scope: "user" | "machine",
): string {
  const root = scope === "user" ? paths.user.config : paths.machine.config;
  return assertPathContained(resolve(root, "installation.json"), root);
}

export function readableInstallationRecordScopes(
  paths: FaultlinePlatformPaths,
  machineScopeOnly = false,
): readonly ("user" | "machine")[] {
  if (paths.platform === "linux") {
    return [machineScopeOnly ? "machine" : "user"];
  }
  return ["user", "machine"];
}

export async function writeInstallationRecords(
  paths: FaultlinePlatformPaths,
  record: DeviceInstallationRecord,
  scopes: boolean | readonly ("user" | "machine")[],
): Promise<void> {
  const validated = validateInstallationRecord(record);
  const selected = typeof scopes === "boolean"
    ? new Set<"user" | "machine">(scopes ? ["user", "machine"] : ["user"])
    : new Set(scopes);
  if (selected.has("user")) {
    await mutateInstallationRecord(installationRecordPath(paths, "user"),
      (current) => preserveHardwareBinding(current, validated));
  }
  if (selected.has("machine")) {
    await mutateInstallationRecord(
      installationRecordPath(paths, "machine"),
      (current) => preserveHardwareBinding(current, validated),
      paths.platform === "macos" ? 0o644 : 0o600,
    );
  }
}

export async function mutateInstallationRecord(
  path: string,
  mutation: (current: DeviceInstallationRecord | undefined) => DeviceInstallationRecord | Promise<DeviceInstallationRecord>,
  mode = 0o600,
): Promise<DeviceInstallationRecord> {
  await mkdir(dirname(path), { recursive: true });
  const lock = await lockInstallationRecord(path);
  try {
    const current = await readInstallationRecord(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const next = validateInstallationRecord(await mutation(current));
    await atomicWrite(path, next, mode);
    return next;
  } finally { await lock?.close(); }
}

function preserveHardwareBinding(
  current: DeviceInstallationRecord | undefined,
  incoming: DeviceInstallationRecord,
): DeviceInstallationRecord {
  if (!current || current.paths.platform !== "macos" || incoming.paths.platform !== "macos"
    || current.deviceId !== incoming.deviceId || !current.organizationId || current.organizationId !== incoming.organizationId
    || !current.installationOwnershipId || current.installationOwnershipId !== incoming.installationOwnershipId
    || current.assuranceEvidence?.provider !== "macos_secure_enclave" || !current.assuranceEvidence.hardwareBacked) return incoming;
  return { ...incoming, bindingKeyId: current.bindingKeyId, bindingPublicJwk: current.bindingPublicJwk,
    assuranceEvidence: current.assuranceEvidence,
    statusSeed: incoming.statusSeed ? { ...incoming.statusSeed,
      assuranceLevel: current.statusSeed?.assuranceLevel ?? "hardware_bound",
      assuranceProvider: current.statusSeed?.assuranceProvider ?? "macos_secure_enclave",
    } : current.statusSeed,
  };
}

export async function readInstallationRecord(path: string): Promise<DeviceInstallationRecord> {
  return validateInstallationRecord(JSON.parse(await readFile(resolve(path), "utf8")));
}

export function mergeInstallationRecords(
  baseInput: DeviceInstallationRecord,
  additionInput: DeviceInstallationRecord,
): DeviceInstallationRecord {
  const base = validateInstallationRecord(baseInput);
  const addition = validateInstallationRecord(additionInput);
  if (base.deviceId !== addition.deviceId
    || base.organizationId !== addition.organizationId
    || base.releaseVersion !== addition.releaseVersion
    || base.brokerOrigin !== addition.brokerOrigin
    || base.installationOwnershipId !== addition.installationOwnershipId) {
    throw new Error("Installation records do not describe the same installed Device.");
  }
  const endpoints = new Map(base.endpoints.map((endpoint) => [endpoint.role, endpoint]));
  for (const endpoint of addition.endpoints) {
    const existing = endpoints.get(endpoint.role);
    if (existing && JSON.stringify(existing) !== JSON.stringify(endpoint)) {
      throw new Error(`Installation records conflict for the ${endpoint.role} endpoint.`);
    }
    endpoints.set(endpoint.role, endpoint);
  }
  const worktrees = new Map(base.worktrees.map((worktree) => [worktree.path, worktree]));
  for (const worktree of addition.worktrees) {
    const existing = worktrees.get(worktree.path);
    if (existing && existing.ownerId !== worktree.ownerId) {
      throw new Error("Installation records conflict for an owned worktree.");
    }
    worktrees.set(worktree.path, worktree);
  }
  return validateInstallationRecord({
    ...base,
    lifecycleRequestDirectory:
      base.lifecycleRequestDirectory ?? addition.lifecycleRequestDirectory,
    endpoints: [...endpoints.values()],
    worktrees: [...worktrees.values()],
    updatedAt: new Date().toISOString(),
  });
}

export function createInstallationRecord(input: {
  journal: InstallerJournal;
  paths: FaultlinePlatformPaths;
  releaseVersion: string;
  lifecycleExecutable: string;
  statusPath: string;
  deviceCryptoRoot: string;
  endpointDetails(role: DeviceRole): Omit<InstalledEndpointRecord, "endpointId" | "role">;
}): DeviceInstallationRecord {
  const { journal } = input;
  if (!journal.deviceId) throw new Error("A finalized Device ID is required for installation state.");
  const organizationIds = new Set(
    journal.authorizedRoles.flatMap((role) => {
      const organizationId = journal.endpoints[role]?.agent?.organizationId;
      return organizationId ? [organizationId] : [];
    }),
  );
  if (organizationIds.size !== 1) {
    throw new Error("A single finalized organization is required for installation state.");
  }
  const endpoints = journal.authorizedRoles.map((role) => {
    const endpointId = journal.endpoints[role]?.agent?.id;
    if (!endpointId) throw new Error(`A finalized ${role} endpoint ID is required for installation state.`);
    return {
      endpointId,
      role,
      owningUserLabel: journal.endpoints[role]?.agent?.owningUserLabel,
      ...input.endpointDetails(role),
    };
  });
  return validateInstallationRecord({
    schemaVersion: 1,
    deviceId: journal.deviceId,
    organizationId: [...organizationIds][0],
    releaseVersion: input.releaseVersion,
    brokerOrigin: journal.brokerUrl,
    installationOwnershipId:
      journal.installationOwnershipId ?? journal.operationId,
    bindingKeyId: journal.bindingKeyId,
    bindingPublicJwk: journal.bindingPublicJwk,
    machineCommitment: journal.machineCommitment,
    assuranceEvidence: journal.assuranceEvidence,
    deviceCryptoRoot: resolveRecordPath(
      input.deviceCryptoRoot,
      input.paths.platform,
    ),
    statusPath: resolveRecordPath(
      input.statusPath,
      input.paths.platform,
    ),
    statusSeed: {
      hostname: journal.hostname,
      friendlyName: journal.friendlyName,
      platform: journal.platform,
      assuranceLevel: journal.assuranceLevel,
      assuranceProvider: journal.assuranceProvider,
    },
    paths: input.paths,
    lifecycleExecutable: resolveRecordPath(
      input.lifecycleExecutable,
      input.paths.platform,
    ),
    lifecycleRequestDirectory:
      input.paths.platform === "macos"
        && journal.authorizedRoles.includes("intake")
        ? resolve(input.paths.machine.data, "lifecycle-requests")
        : undefined,
    endpoints,
    worktrees: [],
    updatedAt: new Date().toISOString(),
  });
}

export function validateInstallationRecord(input: unknown): DeviceInstallationRecord {
  if (!input || typeof input !== "object") throw new Error("Installation record is invalid.");
  const record = input as Partial<DeviceInstallationRecord>;
  if (record.schemaVersion !== 1
    || !DeviceIdSchema.safeParse(record.deviceId).success
    || (record.organizationId !== undefined
      && !OrganizationIdSchema.safeParse(record.organizationId).success)
    || typeof record.releaseVersion !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(record.releaseVersion)
    || typeof record.brokerOrigin !== "string"
    || (record.installationOwnershipId !== undefined
      && (typeof record.installationOwnershipId !== "string"
        || !/^install_[A-Za-z0-9._-]{1,240}$/.test(
          record.installationOwnershipId,
        )))
    || !record.paths
    || !Array.isArray(record.endpoints)
    || !Array.isArray(record.worktrees)
    || typeof record.lifecycleExecutable !== "string"
    || !isAbsolutePath(record.lifecycleExecutable)
    || typeof record.deviceCryptoRoot !== "string"
    || !isAbsolutePath(record.deviceCryptoRoot)
    || typeof record.statusPath !== "string"
    || !isAbsolutePath(record.statusPath)
    || typeof record.updatedAt !== "string"
    || Number.isNaN(Date.parse(record.updatedAt))) {
    throw new Error("Installation record is invalid.");
  }
  validateBrokerOrigin(record.brokerOrigin);
  validatePlatformPaths(record.paths);
  validateLifecycleRequestDirectory(record);
  validateStatusSeed(record.statusSeed);
  validateDeviceIdentity(record);
  const roles = new Set<DeviceRole>();
  for (const endpoint of record.endpoints) {
    if (!endpoint || !AgentIdSchema.safeParse(endpoint.endpointId).success
      || !["developer", "intake"].includes(endpoint.role)
      || roles.has(endpoint.role)
      || (endpoint.owningUserLabel !== undefined
        && (typeof endpoint.owningUserLabel !== "string"
          || !endpoint.owningUserLabel.trim()
          || endpoint.owningUserLabel.length > 240
          || /[\0\r\n]/.test(endpoint.owningUserLabel)))
      || (endpoint.owningUserId !== undefined
        && (!Number.isSafeInteger(endpoint.owningUserId)
          || endpoint.owningUserId < 0))
      || ![
        endpoint.identityPath,
        endpoint.platformCryptoRoot,
        endpoint.serviceStatePath,
        endpoint.installRoot,
      ].every((path) => typeof path === "string" && isAbsolutePath(path))) {
      throw new Error("Installation endpoint record is invalid.");
    }
    roles.add(endpoint.role);
  }
  for (const worktree of record.worktrees) {
    if (!worktree || typeof worktree.path !== "string" || !isAbsolutePath(worktree.path)
      || typeof worktree.ownerId !== "string" || !worktree.ownerId) {
      throw new Error("Installation worktree record is invalid.");
    }
    assertPathContained(worktree.path, record.paths.user.worktrees);
  }
  assertNoSecretFields(record);
  return record as DeviceInstallationRecord;
}

function validateLifecycleRequestDirectory(
  record: Partial<DeviceInstallationRecord>,
): void {
  if (record.lifecycleRequestDirectory === undefined) return;
  if (record.paths?.platform !== "macos"
    || !isAbsolutePath(record.lifecycleRequestDirectory)
    || resolveRecordPath(
      record.lifecycleRequestDirectory,
      record.paths.platform,
    ) !== resolveRecordPath(
      resolve(record.paths.machine.data, "lifecycle-requests"),
      record.paths.platform,
    )
    || !record.endpoints?.some((endpoint) => endpoint.role === "intake")) {
    throw new Error("Installation lifecycle request directory is invalid.");
  }
}

function validateDeviceIdentity(record: Partial<DeviceInstallationRecord>): void {
  const extended = [
    record.bindingPublicJwk,
    record.machineCommitment,
    record.assuranceEvidence,
  ];
  if (extended.every((value) => value === undefined)) return;
  if (typeof record.bindingKeyId !== "string"
    || !record.bindingKeyId.trim()
    || !DeviceBindingPublicKeySchema.safeParse({
      algorithm: "ES256",
      publicJwk: record.bindingPublicJwk,
    }).success
    || typeof record.machineCommitment !== "string"
    || !/^[a-f0-9]{64}$/.test(record.machineCommitment)
    || !SafeAssuranceEvidenceSchema.safeParse(record.assuranceEvidence).success) {
    throw new Error("Installation Device identity metadata is invalid.");
  }
}

function validateStatusSeed(
  value: DeviceInstallationRecord["statusSeed"],
): void {
  if (value === undefined) return;
  if (!value
    || typeof value.hostname !== "string"
    || value.hostname.trim().length < 1
    || value.hostname.length > 255
    || typeof value.friendlyName !== "string"
    || value.friendlyName.trim().length < 1
    || value.friendlyName.length > 255
    || !AgentPlatformSchema.safeParse(value.platform).success
    || (value.assuranceLevel !== undefined
      && !DeviceAssuranceLevelSchema.safeParse(value.assuranceLevel).success)
    || (value.assuranceProvider !== undefined
      && !DeviceAssuranceProviderSchema.safeParse(
        value.assuranceProvider,
      ).success)) {
    throw new Error("Installation status seed is invalid.");
  }
}

function validateBrokerOrigin(value: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error("Installation broker origin must use HTTPS outside localhost.");
  }
}

function validatePlatformPaths(paths: FaultlinePlatformPaths): void {
  if (!["windows", "macos", "linux"].includes(paths.platform)) {
    throw new Error("Installation platform paths are invalid.");
  }
  const values = [
    paths.supervision?.developerRegistrationRoot,
    paths.supervision?.intakeRegistrationRoot,
    ...Object.values(paths.user ?? {}),
    ...Object.values(paths.machine ?? {}),
  ];
  if (!values.length || values.some((path) => typeof path !== "string" || !isAbsolutePath(path))) {
    throw new Error("Installation platform paths are invalid.");
  }
}

function isAbsolutePath(value: string): boolean {
  return posix.isAbsolute(value) || win32.isAbsolute(value);
}

function pathApi(platform: FaultlinePlatformPaths["platform"]) {
  return platform === "windows" ? win32 : posix;
}

function resolveRecordPath(
  value: string,
  platform: FaultlinePlatformPaths["platform"],
): string {
  const selected = pathApi(platform);
  if (selected.isAbsolute(value)) return selected.resolve(value);
  const fallback = platform === "windows" ? posix : win32;
  if (fallback.isAbsolute(value)) return fallback.resolve(value);
  return selected.resolve(value);
}

function assertNoSecretFields(value: unknown, path = ""): void {
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoSecretFields(child, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/(secret|token|private.?key|credential|password)/i.test(key)) {
      throw new Error(`Installation record cannot contain secret field ${path ? `${path}.` : ""}${key}.`);
    }
    assertNoSecretFields(child, path ? `${path}.${key}` : key);
  }
}

async function atomicWrite(
  path: string,
  value: DeviceInstallationRecord,
  mode = 0o600,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", mode);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
      await inheritFilesystemOwner(path, temporary);
      await file.sync();
    } finally { await file.close(); }
    await rename(temporary, path);
    if (process.platform !== "win32") {
      const directory = await open(dirname(path), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } finally { await rm(temporary, { force: true }); }
}

async function inheritFilesystemOwner(
  target: string,
  temporary: string,
): Promise<void> {
  if (process.platform === "win32") return;
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const owner = existing ?? await lstat(dirname(target));
  await chown(temporary, owner.uid, owner.gid);
}
