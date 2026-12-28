import {
  chown,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentCapability,
  AgentPlatform,
  DeviceAssuranceLevel,
  DeviceAssuranceProvider,
  DeviceRole,
  SafeAssuranceEvidence,
} from "@faultline/contracts";
import type { KeyDescriptor } from "@faultline/platform-crypto";

export type InstallerPhase =
  | "new"
  | "reserved"
  | "installing"
  | "verifying"
  | "activating"
  | "active"
  | "failed"
  | "cancelled";

export interface InstallerStepState {
  state: "pending" | "applying" | "succeeded" | "failed" | "rolling_back" | "rolled_back";
  updatedAt: string;
  failureCode?: string;
}

export interface InstallerEndpointState {
  keyId: string;
  publicJwk: KeyDescriptor["publicJwk"];
  assuranceLevel: KeyDescriptor["assuranceLevel"];
  assuranceEvidence: KeyDescriptor["assuranceEvidence"];
  keyCreatedAt: string;
  capabilities: AgentCapability[];
  installedVersion: string;
  owningUserLabel?: string;
  healthy?: boolean;
  agent?: import("@faultline/contracts").AgentInventory;
}

export interface MachineScopeAuthorization {
  operationId: string;
  enrollmentTransactionId: string;
  authorizedAt: string;
  expiresAt: string;
}

export interface InstallerJournal {
  schemaVersion: 1;
  operationId: string;
  installationOwnershipId?: string;
  phase: InstallerPhase;
  brokerUrl: string;
  installerVersion: string;
  platform: AgentPlatform;
  hostname: string;
  friendlyName: string;
  bindingKeyId?: string;
  bindingPublicJwk?: KeyDescriptor["publicJwk"];
  machineCommitment?: string;
  machineCommitmentProof?: string;
  assuranceLevel?: DeviceAssuranceLevel;
  assuranceProvider?: DeviceAssuranceProvider;
  assuranceEvidence?: SafeAssuranceEvidence;
  reducedAssuranceAcknowledged: boolean;
  enrollmentTransactionId?: string;
  authorizedRoles: DeviceRole[];
  existingDeviceId?: string;
  proofNonce?: string;
  proofNonceExpiresAt?: string;
  setupTokenExpiresAt?: string;
  leaseExpiresAt?: string;
  finalizeNonce?: string;
  finalizeNonceExpiresAt?: string;
  machineScopeAuthorization?: MachineScopeAuthorization;
  endpoints: Partial<Record<DeviceRole, InstallerEndpointState>>;
  steps: Record<string, InstallerStepState>;
  deviceId?: string;
  endpointIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type InstallerJournalCreateInput = Omit<
  InstallerJournal,
  "schemaVersion" | "operationId" | "createdAt" | "updatedAt"
>;

export class InstallerJournalStore {
  readonly path: string;
  readonly priorPath: string;
  private mutation: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = resolve(path);
    this.priorPath = `${this.path}.prior`;
  }

  async load(): Promise<InstallerJournal | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      assertJournal(parsed);
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async create(input: InstallerJournalCreateInput): Promise<InstallerJournal> {
    if (await this.load()) throw new Error("An installer journal already exists; resume or cancel it.");
    const journal = newJournal(input);
    await this.write(journal);
    return journal;
  }

  async beginAddRole(
    input: InstallerJournalCreateInput,
    expectedDeviceId: string,
  ): Promise<InstallerJournal> {
    const pending = this.mutation.then(async () => {
      const current = await this.load();
      if (!current || current.phase !== "active" || current.deviceId !== expectedDeviceId) {
        throw new Error("Add-role setup requires the active installed Device journal.");
      }
      const prior = await this.loadPriorActive();
      if (prior && prior.deviceId !== current.deviceId) {
        throw new Error("A different installed Device operation is already staged.");
      }
      if (!prior) await this.writeAt(this.priorPath, current);
      const next = newJournal(input);
      await this.write(next);
      return next;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }

  async loadPriorActive(): Promise<InstallerJournal | undefined> {
    const prior = await this.loadAt(this.priorPath);
    if (prior && (prior.phase !== "active" || !prior.deviceId)) {
      throw new Error("Prior installed Device journal is invalid.");
    }
    return prior;
  }

  async installedJournal(): Promise<InstallerJournal | undefined> {
    const current = await this.load();
    if (current?.phase === "active" && current.deviceId) return current;
    return this.loadPriorActive();
  }

  async completeAddRole(): Promise<InstallerJournal> {
    const pending = this.mutation.then(async () => {
      const [current, prior] = await Promise.all([
        this.load(),
        this.loadPriorActive(),
      ]);
      if (!current || current.phase !== "active" || !current.deviceId
        || !current.existingDeviceId || !prior
        || prior.deviceId !== current.deviceId
        || prior.deviceId !== current.existingDeviceId) {
        throw new Error("Add-role completion state is inconsistent.");
      }
      const priorRoles = new Set(prior.authorizedRoles);
      if (current.authorizedRoles.some((role) => priorRoles.has(role))) {
        throw new Error("Add-role completion overlaps an installed role.");
      }
      const merged: InstallerJournal = {
        ...current,
        hostname: prior.hostname,
        friendlyName: prior.friendlyName,
        platform: prior.platform,
        bindingKeyId: prior.bindingKeyId,
        bindingPublicJwk: prior.bindingPublicJwk,
        machineCommitment: prior.machineCommitment,
        assuranceLevel: prior.assuranceLevel,
        assuranceProvider: prior.assuranceProvider,
        assuranceEvidence: prior.assuranceEvidence,
        reducedAssuranceAcknowledged: prior.reducedAssuranceAcknowledged,
        installationOwnershipId:
          prior.installationOwnershipId ?? prior.operationId,
        authorizedRoles: [...prior.authorizedRoles, ...current.authorizedRoles],
        endpoints: { ...prior.endpoints, ...current.endpoints },
        steps: { ...prior.steps, ...current.steps },
        endpointIds: [...new Set([...prior.endpointIds, ...current.endpointIds])],
        existingDeviceId: undefined,
        createdAt: prior.createdAt,
        updatedAt: new Date().toISOString(),
      };
      await this.write(merged);
      await unlink(this.priorPath);
      return merged;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }

  async restorePriorActive(): Promise<InstallerJournal> {
    const pending = this.mutation.then(async () => {
      const prior = await this.loadPriorActive();
      if (!prior) throw new Error("No installed Device journal is available to restore.");
      await this.write(prior);
      await unlink(this.priorPath);
      return prior;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }

  async update(operation: (journal: InstallerJournal) => void): Promise<InstallerJournal> {
    const pending = this.mutation.then(async () => {
      const journal = await this.load();
      if (!journal) throw new Error("Installer journal does not exist.");
      operation(journal);
      journal.updatedAt = new Date().toISOString();
      await this.write(journal);
      return journal;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }

  async resetCancelled(): Promise<boolean> {
    const pending = this.mutation.then(async () => {
      const journal = await this.load();
      if (!journal) return false;
      if (journal.phase !== "cancelled") {
        throw new Error("Only a cancelled enrollment journal can be reset.");
      }
      const prior = await this.loadPriorActive();
      if (prior) {
        await this.write(prior);
        await unlink(this.priorPath);
        return true;
      }
      await unlink(this.path);
      return true;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }

  private async write(journal: InstallerJournal): Promise<void> {
    await this.writeAt(this.path, journal);
  }

  private async loadAt(path: string): Promise<InstallerJournal | undefined> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
      assertJournal(parsed);
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeAt(path: string, journal: InstallerJournal): Promise<void> {
    assertNoSecrets(journal);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(journal, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await preserveExistingOwner(path, temporary);
    await rename(temporary, path);
  }
}

async function preserveExistingOwner(
  target: string,
  temporary: string,
): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const existing = await lstat(target);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error("Installer journal target is not a regular file.");
    }
    await chown(temporary, existing.uid, existing.gid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function newJournal(input: InstallerJournalCreateInput): InstallerJournal {
  const now = new Date().toISOString();
  return {
    ...input,
    schemaVersion: 1,
    operationId: `install_${randomUUID()}`,
    createdAt: now,
    updatedAt: now,
  };
}

function assertJournal(value: unknown): asserts value is InstallerJournal {
  if (!value || typeof value !== "object") throw new Error("Invalid installer journal.");
  const journal = value as Partial<InstallerJournal>;
  if (journal.schemaVersion !== 1 || typeof journal.operationId !== "string"
    || typeof journal.phase !== "string" || !Array.isArray(journal.authorizedRoles)
    || !journal.steps || !journal.endpoints) {
    throw new Error("Invalid installer journal.");
  }
  assertNoSecrets(value);
}

function assertNoSecrets(value: unknown, path = ""): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const field = key.toLowerCase();
    if (new Set(["pairingkey", "setuptoken", "accesstoken", "privatekey", "secret"]).has(field)) {
      throw new Error(`Installer journal cannot contain secret field ${path ? `${path}.` : ""}${key}.`);
    }
    assertNoSecrets(child, path ? `${path}.${key}` : key);
  }
}
