import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  canonicalJson, DeviceHardwareUpgradeOperationIdSchema, DeviceHardwareUpgradeProgressSchema,
  DeviceHardwareUpgradeResponseSchema, HardwareUpgradeBindingKeySchema,
  type DeviceHardwareUpgradeProgress, type DeviceHardwareUpgradeResponse,
  type DeviceHardwareUpgradeRequest,
} from "@faultline/contracts";
import { type DeviceInstallationRecord, installationRecordPath, mutateInstallationRecord } from "./installation-record.js";

export interface HardwareUpgradeJournal {
  schemaVersion: 1;
  operationId: string;
  installationSha256: string;
  oldKeyId: string;
  oldBindingKey: DeviceHardwareUpgradeRequest["expectedBindingKey"];
  newKeyId: string;
  newBindingKey: DeviceHardwareUpgradeRequest["newBindingKey"];
  receipt?: DeviceHardwareUpgradeResponse;
  recordsUpdated: boolean;
  progress: DeviceHardwareUpgradeProgress;
}

export function hardwareUpgradeJournalPath(record: DeviceInstallationRecord): string {
  return resolve(record.paths.user.data, "device", "hardware-upgrade.json");
}

export function hardwareUpgradeOperationRoot(record: DeviceInstallationRecord, operationId: string): string {
  DeviceHardwareUpgradeOperationIdSchema.parse(operationId);
  return resolve(record.paths.user.data, "lifecycle", "hardware-upgrades", operationId);
}

export function hardwareUpgradeAcknowledgmentPath(record: DeviceInstallationRecord, operationId: string): string {
  DeviceHardwareUpgradeOperationIdSchema.parse(operationId);
  return resolve(record.paths.machine.config, "hardware-upgrades", `${operationId}.json`);
}

export async function assertHardwareMachinePath(path: string, owner = 0): Promise<void> {
  let current = resolve(path);
  if (await realpath(current) !== current) throw new Error("The machine hardware path must not contain symbolic links.");
  for (;;) {
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink() || ![0, owner].includes(metadata.uid) || (metadata.mode & 0o022) !== 0) {
      throw new Error("The machine hardware path must be protected by administrator ownership.");
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function hardwareInstallationDigest(record: DeviceInstallationRecord): string {
  return createHash("sha256").update(canonicalJson({
    deviceId: record.deviceId, organizationId: record.organizationId,
    installationOwnershipId: record.installationOwnershipId,
    brokerOrigin: record.brokerOrigin, deviceCryptoRoot: record.deviceCryptoRoot,
    paths: record.paths,
    endpoints: [...record.endpoints].sort((left, right) => left.endpointId.localeCompare(right.endpointId)).map((endpoint) => ({
      endpointId: endpoint.endpointId, role: endpoint.role, identityPath: endpoint.identityPath,
      platformCryptoRoot: endpoint.platformCryptoRoot, serviceStatePath: endpoint.serviceStatePath,
    })),
  })).digest("hex");
}

export function publicBindingKey(publicJwk: DeviceInstallationRecord["bindingPublicJwk"]): HardwareUpgradeJournal["newBindingKey"] {
  return HardwareUpgradeBindingKeySchema.parse({ algorithm: "ES256", publicJwk: {
    kty: publicJwk?.kty, crv: publicJwk?.crv, x: publicJwk?.x, y: publicJwk?.y,
    ...(publicJwk?.kid ? { kid: publicJwk.kid } : {}),
  } });
}

export function sameBinding(left: HardwareUpgradeJournal["newBindingKey"], right: HardwareUpgradeJournal["newBindingKey"]): boolean {
  return left.publicJwk.x === right.publicJwk.x && left.publicJwk.y === right.publicJwk.y;
}

export function assertHardwareInstallation(record: DeviceInstallationRecord, recordPath: string): void {
  if (record.paths.platform !== "macos" || !record.organizationId || !record.installationOwnershipId
    || !record.bindingKeyId || !record.bindingPublicJwk || !record.statusSeed
    || resolve(recordPath) !== installationRecordPath(record.paths, "user")) {
    throw new Error("Hardware protection requires a complete installed Mac Device record.");
  }
}

export function assertJournalInstallation(journal: HardwareUpgradeJournal, record: DeviceInstallationRecord): void {
  if (journal.installationSha256 !== hardwareInstallationDigest(record)
    || ![journal.oldKeyId, journal.newKeyId].includes(record.bindingKeyId ?? "")
    || ![journal.oldBindingKey, journal.newBindingKey].some((key) => sameBinding(key, publicBindingKey(record.bindingPublicJwk)))) {
    throw new Error("The hardware upgrade does not match this Device installation.");
  }
}

export async function readHardwareJournal(record: DeviceInstallationRecord): Promise<HardwareUpgradeJournal | undefined> {
  const value = await readBoundedHardwareJson(hardwareUpgradeJournalPath(record), process.geteuid?.(), true, true);
  if (value === undefined) return undefined;
  const journal = value as HardwareUpgradeJournal;
  if (journal.schemaVersion !== 1 || typeof journal.installationSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(journal.installationSha256)
    || typeof journal.oldKeyId !== "string" || journal.oldKeyId.length > 160
    || !/^faultline-se-device-[a-f0-9]{32}$/.test(journal.newKeyId)
    || typeof journal.recordsUpdated !== "boolean") throw new Error("Hardware upgrade state is invalid.");
  DeviceHardwareUpgradeOperationIdSchema.parse(journal.operationId);
  HardwareUpgradeBindingKeySchema.parse(journal.oldBindingKey);
  HardwareUpgradeBindingKeySchema.parse(journal.newBindingKey);
  DeviceHardwareUpgradeProgressSchema.parse(journal.progress);
  if (journal.progress.operationId !== journal.operationId) throw new Error("Hardware upgrade state is invalid.");
  if (journal.receipt) DeviceHardwareUpgradeResponseSchema.parse(journal.receipt);
  assertJournalInstallation(journal, record);
  return journal;
}

export async function readBoundedHardwareJson(path: string, owner?: number, optional = false, privateOnly = false): Promise<unknown> {
  const metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!metadata) return undefined;
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 64_000
    || (owner !== undefined && metadata.uid !== owner) || (metadata.mode & (privateOnly ? 0o077 : 0o022)) !== 0
    || await realpath(path) !== resolve(path)) throw new Error("Hardware upgrade state ownership or permissions are invalid.");
  const file = await open(path, "r");
  try {
    const current = await file.stat();
    if (current.ino !== metadata.ino || current.dev !== metadata.dev) throw new Error("Hardware upgrade state changed while opening it.");
    const bytes = Buffer.alloc(64_001);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 64_000) throw new Error("Hardware upgrade state is too large.");
    return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
  } finally { await file.close(); }
}

export async function writeHardwareJson(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", mode);
    try { await file.writeFile(`${JSON.stringify(value)}\n`); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

export async function adoptHardwareRecord(record: DeviceInstallationRecord, journal: Pick<HardwareUpgradeJournal, "newKeyId" | "newBindingKey">, scope: "user" | "machine"): Promise<DeviceInstallationRecord> {
  return mutateInstallationRecord(installationRecordPath(record.paths, scope), (current) => {
    if (!current || hardwareInstallationDigest(current) !== hardwareInstallationDigest(record)
      || ![record.bindingKeyId, journal.newKeyId].includes(current.bindingKeyId)
      || ![publicBindingKey(record.bindingPublicJwk), journal.newBindingKey].some((key) => sameBinding(key, publicBindingKey(current.bindingPublicJwk)))) {
      throw new Error("The installed Device changed before its hardware record could be saved. Resume after checking the installation.");
    }
    return {
      ...current, bindingKeyId: journal.newKeyId, bindingPublicJwk: journal.newBindingKey.publicJwk,
      assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false },
      statusSeed: current.statusSeed && { ...current.statusSeed, assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave" },
      updatedAt: new Date().toISOString(),
    };
  }, scope === "machine" ? 0o644 : 0o600);
}
