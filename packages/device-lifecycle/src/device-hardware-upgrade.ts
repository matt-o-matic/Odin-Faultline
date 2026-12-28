import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DeviceHardwareUpgradeProgressSchema, type DeviceHardwareUpgradeProgress,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { LocalStatusRepository } from "@faultline/local-manager";
import { readInstallationRecord, type DeviceInstallationRecord } from "./installation-record.js";
import { DeviceReleaseVerifier, type ReleaseTrustValue, type VerifiedDeviceRelease } from "./release-verifier.js";
import { lockInstallationRecord } from "./installation-record-lock.js";
import { repairCrypto } from "./device-repair-crypto.js";
import {
  adoptHardwareRecord, assertHardwareInstallation, assertHardwareMachinePath, hardwareInstallationDigest, hardwareUpgradeAcknowledgmentPath, hardwareUpgradeJournalPath,
  hardwareUpgradeOperationRoot, publicBindingKey, readBoundedHardwareJson, readHardwareJournal,
  writeHardwareJson, type HardwareUpgradeJournal,
} from "./device-hardware-upgrade-state.js";
import { assertHardwareReceipt, HardwareUpgradeRequestError, postHardwareUpgrade, signHardwareStatus, signHardwareUpgrade, verifyHardwareSignature } from "./device-hardware-upgrade-protocol.js";
import { hardwareRecordPlanProof, verifiedHardwareInvocation, type DeviceHardwareRecordPlan } from "./device-hardware-upgrade-execution.js";

export interface StagedDeviceHardwareUpgradeExecution {
  planPath: string;
  lifecycleExecutable: string;
  runtimeExecutable: string;
}

export interface DeviceHardwareUpgradeOptions {
  installationRecordPath: string;
  payloadRoot: string;
  trust: Readonly<Record<string, ReleaseTrustValue>>;
  executeStaged?(staged: StagedDeviceHardwareUpgradeExecution): Promise<void>;
  request?: typeof fetch;
  cryptoFactory?(release: VerifiedDeviceRelease, record: DeviceInstallationRecord): Promise<PlatformCryptoProvider>;
  writeRecord?: typeof adoptHardwareRecord;
  acknowledgmentOwner?: number;
}

type Context = { release: VerifiedDeviceRelease; provider: PlatformCryptoProvider };
const contexts = new WeakMap<DeviceHardwareUpgradeOptions["trust"], Map<string, Promise<Context>>>();
const operations = new Map<string, Promise<unknown>>();

export async function upgradeDeviceHardware(options: DeviceHardwareUpgradeOptions): Promise<DeviceHardwareUpgradeProgress> {
  return serializedHardwareOperation(options.installationRecordPath, () => runHardwareUpgrade(options));
}

function serializedHardwareOperation<T>(recordPath: string, action: () => Promise<T>): Promise<T> {
  const key = resolve(recordPath);
  const previous = operations.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(action);
  operations.set(key, current);
  void current.finally(() => { if (operations.get(key) === current) operations.delete(key); }).catch(() => undefined);
  return current;
}

async function runHardwareUpgrade(options: DeviceHardwareUpgradeOptions): Promise<DeviceHardwareUpgradeProgress> {
  let record = await owningInstallation(options.installationRecordPath);
  const journalPath = hardwareUpgradeJournalPath(record);
  await mkdir(resolve(journalPath, ".."), { recursive: true, mode: 0o700 });
  const lock = await lockInstallationRecord(journalPath);
  let journal: HardwareUpgradeJournal | undefined;
  try {
    record = await owningInstallation(options.installationRecordPath);
    journal = await readHardwareJournal(record);
    const resuming = Boolean(journal);
    const { release, provider } = await hardwareContext(record, options, true);
    if (!journal) {
      const key = await provider.createKey("device", "Faultline Device hardware protection");
      if (!key.assuranceEvidence.hardwareBacked || key.assuranceEvidence.provider !== "macos_secure_enclave"
        || !/^faultline-se-device-[a-f0-9]{32}$/.test(key.keyId)) {
        await provider.deleteKey(key.keyId).catch(() => undefined);
        throw new Error("Secure Enclave hardware protection is unavailable. Existing Device keys were not changed.");
      }
      const operationId = `hwu_${randomUUID()}`;
      const newBindingKey = publicBindingKey(key.publicJwk);
      const challenge = `faultline:hardware-upgrade-local-proof:${operationId}`;
      if (!verifyHardwareSignature(newBindingKey, challenge, (await provider.sign(key.keyId, challenge)).signature)) {
        await provider.deleteKey(key.keyId).catch(() => undefined);
        throw new Error("The replacement hardware key failed local verification.");
      }
      journal = { schemaVersion: 1, operationId, installationSha256: hardwareInstallationDigest(record),
        oldKeyId: record.bindingKeyId!, oldBindingKey: publicBindingKey(record.bindingPublicJwk),
        newKeyId: key.keyId, newBindingKey, recordsUpdated: false,
        progress: { operationId, phase: "prepared", binding: "pending", needsElevation: requiresMachine(record),
          endpoints: record.endpoints.map((endpoint) => ({ endpointId: endpoint.endpointId, role: endpoint.role, state: "pending" })),
          detail: "Hardware key prepared. Waiting for the Hub to accept the Device binding." },
      };
      await writeHardwareJson(journalPath, journal);
    }
    const upgradeRequest = await signHardwareUpgrade(record, journal, provider, resuming);
    const receipt = await postHardwareUpgrade(record, upgradeRequest, false, options.request);
    assertHardwareReceipt(record, journal, receipt);
    journal.receipt = receipt;
    journal.progress = progress(record, journal);
    await writeHardwareJson(journalPath, journal);
    record = await (options.writeRecord ?? adoptHardwareRecord)(record, journal, "user");
    if (requiresMachine(record)) {
      const operationRoot = hardwareUpgradeOperationRoot(record, journal.operationId);
      const acknowledgementPath = hardwareUpgradeAcknowledgmentPath(record, journal.operationId);
      if (!await acknowledged(acknowledgementPath, journal, options.acknowledgmentOwner)) {
        if (!options.executeStaged) throw new Error("Administrator authorization is required to update the machine installation record.");
        const invocation = { ...await verifiedHardwareInvocation(record, release.manifest, options.acknowledgmentOwner),
          planPath: resolve(operationRoot, "device-hardware-upgrade.json.running") };
        const unsigned: Omit<DeviceHardwareRecordPlan, "signature"> = {
          schemaVersion: 1, kind: "device-hardware-upgrade", operationId: journal.operationId,
          installationRecordPath: resolve(record.paths.machine.config, "installation.json"),
          installationSha256: journal.installationSha256, releaseVersion: record.releaseVersion,
          upgradeRequest, statusRequest: await signHardwareStatus(record, journal, provider),
        };
        const plan: DeviceHardwareRecordPlan = { ...unsigned,
          signature: (await provider.sign(journal.newKeyId, hardwareRecordPlanProof(unsigned))).signature };
        await writeHardwareJson(invocation.planPath, plan);
        await options.executeStaged(invocation);
        if (!await acknowledged(acknowledgementPath, journal, options.acknowledgmentOwner)) {
          throw new Error("The machine installation record update was not confirmed. Resume the hardware upgrade.");
        }
      }
    }
    const statusRepository = new LocalStatusRepository(record.statusPath);
    const status = await statusRepository.read();
    if (!status || status.deviceId !== record.deviceId) throw new Error("The local Device status record cannot confirm this installation.");
    await statusRepository.write({ ...status, assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave", updatedAt: new Date().toISOString() });
    journal.recordsUpdated = true;
    journal.progress = progress(record, journal);
    await writeHardwareJson(journalPath, journal);
    // Retain the old binding key. Explicit retries still prove continuity with it.
    return journal.progress;
  } catch (error) {
    if (journal) {
      journal.progress = { ...progress(record, journal), phase: "failed",
        detail: error instanceof HardwareUpgradeRequestError ? error.message : journal.receipt
          ? "The Hub accepted the hardware key, but local completion needs attention. Resume to finish safely."
          : "The hardware upgrade was not confirmed. Resume to retry the saved key without changing this Device's identity." };
      await writeHardwareJson(journalPath, journal).catch(() => undefined);
      return journal.progress;
    }
    throw error;
  } finally { await lock?.close(); }
}

export async function readDeviceHardwareUpgradeStatus(installationRecordPath: string,
  options?: Omit<DeviceHardwareUpgradeOptions, "installationRecordPath" | "executeStaged">): Promise<DeviceHardwareUpgradeProgress | undefined> {
  return serializedHardwareOperation(installationRecordPath, () => refreshHardwareUpgradeStatus(installationRecordPath, options));
}

async function refreshHardwareUpgradeStatus(installationRecordPath: string,
  options?: Omit<DeviceHardwareUpgradeOptions, "installationRecordPath" | "executeStaged">): Promise<DeviceHardwareUpgradeProgress | undefined> {
  let record = await owningInstallation(installationRecordPath);
  let journal = await readHardwareJournal(record);
  if (!journal || !options || !journal.receipt) return journal?.progress;
  const lock = await lockInstallationRecord(hardwareUpgradeJournalPath(record));
  try {
    record = await owningInstallation(installationRecordPath);
    journal = await readHardwareJournal(record);
    if (!journal?.receipt) return journal?.progress;
    const { provider } = await hardwareContext(record, { ...options, installationRecordPath });
    const receipt = await postHardwareUpgrade(record, await signHardwareStatus(record, journal, provider), true, options.request);
    assertHardwareReceipt(record, journal, receipt);
    journal.receipt = receipt;
    journal.progress = progress(record, journal);
    await writeHardwareJson(hardwareUpgradeJournalPath(record), journal);
    return journal.progress;
  } catch (error) {
    return journal && { ...journal.progress, detail: error instanceof HardwareUpgradeRequestError
      ? error.message : "Could not refresh hardware upgrade status. Saved local progress is unchanged." };
  } finally { await lock?.close(); }
}

async function owningInstallation(path: string): Promise<DeviceInstallationRecord> {
  const record = await readInstallationRecord(path);
  assertHardwareInstallation(record, path);
  const owner = await lstat(record.paths.user.root);
  const metadata = await lstat(path);
  if (!owner.isDirectory() || owner.isSymbolicLink() || owner.uid === 0 || owner.uid !== process.geteuid?.()
    || metadata.uid !== owner.uid || !metadata.isFile() || metadata.isSymbolicLink()
    || (metadata.mode & 0o077) !== 0 || await realpath(path) !== resolve(path)) {
    throw new Error("Hardware protection must run as this Device's owning developer account.");
  }
  return record;
}

async function hardwareContext(record: DeviceInstallationRecord, options: DeviceHardwareUpgradeOptions, refresh = false): Promise<Context> {
  const key = `${resolve(options.payloadRoot)}:${record.releaseVersion}:${record.deviceCryptoRoot}`;
  let cached = contexts.get(options.trust);
  if (!cached) { cached = new Map(); contexts.set(options.trust, cached); }
  if (refresh) cached.delete(key);
  let pending = cached.get(key);
  if (!pending) {
    pending = (async () => {
      if (process.arch !== "arm64" && process.arch !== "x64") throw new Error("Unsupported Mac architecture.");
      const release = await new DeviceReleaseVerifier(options.trust, { platform: "macos", architecture: process.arch })
        .verify(resolve(options.payloadRoot, "manifest.json"), options.payloadRoot);
      if (release.manifest.version !== record.releaseVersion) throw new Error("Hardware upgrade requires the installed Device's signed release.");
      const provider = await (options.cryptoFactory?.(release, record) ?? repairCrypto(release, record.deviceCryptoRoot, "device"));
      return { release, provider };
    })();
    cached.set(key, pending);
    pending.catch(() => { if (cached?.get(key) === pending) cached.delete(key); });
  }
  return pending;
}

function requiresMachine(record: DeviceInstallationRecord): boolean {
  return record.endpoints.some((endpoint) => endpoint.role === "intake");
}

function progress(record: DeviceInstallationRecord, journal: HardwareUpgradeJournal): DeviceHardwareUpgradeProgress {
  const endpoints = record.endpoints.map((endpoint) => {
    const state = journal.receipt?.endpoints.find((candidate) => candidate.endpointId === endpoint.endpointId)?.state ?? "pending";
    return { endpointId: endpoint.endpointId, role: endpoint.role, state,
      message: state === "succeeded" ? "Hardware endpoint key verified." : state === "failed"
        ? "Endpoint hardware upgrade failed. Resume to retry." : state === "running" ? "Endpoint hardware upgrade is running." : "Waiting for the endpoint to connect." };
  });
  const complete = journal.recordsUpdated && endpoints.every((endpoint) => endpoint.state === "succeeded");
  const failed = endpoints.some((endpoint) => endpoint.state === "failed");
  return DeviceHardwareUpgradeProgressSchema.parse({ operationId: journal.operationId,
    phase: !journal.receipt ? "prepared" : !journal.recordsUpdated ? "hub-accepted" : failed ? "failed" : complete ? "complete" : "waiting-endpoints",
    binding: journal.recordsUpdated ? "hardware" : "pending", endpoints,
    needsElevation: requiresMachine(record) && !journal.recordsUpdated,
    detail: complete ? "Hardware protection is enabled for this Device and its installed endpoints."
      : failed ? "An endpoint still needs hardware protection. Resume to retry failed endpoint upgrades."
      : journal.recordsUpdated ? "Device binding is hardware-backed. Waiting for installed endpoints to finish."
      : journal.receipt ? "The Hub accepted the hardware key. Local installation records still need to be synchronized."
      : "Hardware key prepared. Waiting for the Hub to accept the Device binding.",
  });
}

async function acknowledged(path: string, journal: HardwareUpgradeJournal, owner = 0): Promise<boolean> {
  const exists = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (!exists) return false;
  await assertHardwareMachinePath(path, owner);
  const value = await readBoundedHardwareJson(path, owner, true) as { operationId?: string; installationSha256?: string; newKeyId?: string } | undefined;
  return Boolean(value && value.operationId === journal.operationId
    && value.installationSha256 === journal.installationSha256 && value.newKeyId === journal.newKeyId);
}
