import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  chown,
  lstat,
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  posix,
  resolve,
  win32,
} from "node:path";
import type { DeviceRole } from "@faultline/contracts";

export interface DeviceRepairPlan {
  schemaVersion: 1;
  kind: "device-repair";
  operationId: string;
  installationRecordPath: string;
  stagedRoot: string;
  statePath: string;
  roles: DeviceRole[];
  manifestSha256: string;
  createdAt: string;
  userIdentityAttestation?: DeviceRepairUserIdentityAttestation;
}

export interface DeviceRepairUserEndpointProof {
  role: "developer";
  endpointId: string;
  identitySha256?: string;
  identityBindingSha256?: string;
  keyId: string;
  signature: string;
}

export interface DeviceRepairUserIdentityAttestation {
  schemaVersion: 1;
  bindingKeyId: string;
  algorithm: "ES256";
  endpointProofs: DeviceRepairUserEndpointProof[];
  signature: string;
}

export type DeviceRepairStateName =
  | "verifying-identity"
  | "restoring-components"
  | "verifying-health"
  | "healthy"
  | "failed";

export interface DeviceRepairState {
  schemaVersion: 1;
  operationId: string;
  deviceId: string;
  releaseVersion: string;
  roles: DeviceRole[];
  state: DeviceRepairStateName;
  attempt: number;
  startedAt: string;
  updatedAt: string;
  detail?: string;
}

export function validateDeviceRepairPlan(input: unknown): DeviceRepairPlan {
  if (!input || typeof input !== "object") {
    throw new Error("Device repair plan is invalid.");
  }
  const plan = input as Partial<DeviceRepairPlan>;
  if (
    plan.schemaVersion !== 1
    || plan.kind !== "device-repair"
    || typeof plan.operationId !== "string"
    || !/^rep_[A-Za-z0-9._-]{8,200}$/.test(plan.operationId)
    || !absolute(plan.installationRecordPath)
    || !absolute(plan.stagedRoot)
    || !absolute(plan.statePath)
    || !Array.isArray(plan.roles)
    || plan.roles.length < 1
    || plan.roles.length > 2
    || plan.roles.some((role) => role !== "developer" && role !== "intake")
    || new Set(plan.roles).size !== plan.roles.length
    || typeof plan.manifestSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(plan.manifestSha256)
    || typeof plan.createdAt !== "string"
    || Number.isNaN(Date.parse(plan.createdAt))
    || (plan.userIdentityAttestation !== undefined
      && !validUserIdentityAttestation(plan.userIdentityAttestation))
  ) {
    throw new Error("Device repair plan is invalid.");
  }
  return plan as DeviceRepairPlan;
}

export function deviceRepairUserIdentityAttestationChallenge(
  plan: Pick<
    DeviceRepairPlan,
    "operationId" | "installationRecordPath" | "stagedRoot" | "statePath"
      | "roles" | "manifestSha256" | "createdAt"
  >,
  attestation: Omit<DeviceRepairUserIdentityAttestation, "signature">,
): string {
  return JSON.stringify({
    schemaVersion: 1,
    purpose: "faultline-device-repair-user-identity",
    operationId: plan.operationId,
    installationRecordPath: plan.installationRecordPath,
    stagedRoot: plan.stagedRoot,
    statePath: plan.statePath,
    roles: plan.roles,
    manifestSha256: plan.manifestSha256,
    createdAt: plan.createdAt,
    attestation,
  });
}

export function deviceRepairEndpointIdentityBindingSha256(input: {
  version: 4;
  endpointId: string;
  deviceId?: string;
  role: DeviceRole;
  keyId: string;
  algorithm: "ES256";
}): string {
  return createHash("sha256").update(JSON.stringify({
    schemaVersion: 1,
    purpose: "faultline-endpoint-identity-binding",
    version: input.version,
    endpointId: input.endpointId,
    deviceId: input.deviceId ?? null,
    role: input.role,
    keyId: input.keyId,
    algorithm: input.algorithm,
  })).digest("hex");
}

export class DeviceRepairStateRepository {
  readonly path: string;

  constructor(path: string) {
    this.path = resolve(path);
  }

  async read(): Promise<DeviceRepairState | undefined> {
    try {
      return validateDeviceRepairState(
        JSON.parse(await readFile(this.path, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async write(state: DeviceRepairState): Promise<DeviceRepairState> {
    const validated = validateDeviceRepairState(state);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(
      temporary,
      `${JSON.stringify(validated, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await inheritFilesystemOwner(this.path, temporary);
    await rename(temporary, this.path);
    return validated;
  }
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

export function validateDeviceRepairState(
  input: unknown,
): DeviceRepairState {
  if (!input || typeof input !== "object") {
    throw new Error("Device repair state is invalid.");
  }
  const state = input as Partial<DeviceRepairState>;
  const planShape = {
    schemaVersion: 1,
    kind: "device-repair",
    operationId: state.operationId,
    installationRecordPath: posix.resolve("/installation.json"),
    stagedRoot: posix.resolve("/payload"),
    statePath: posix.resolve("/state.json"),
    roles: state.roles,
    manifestSha256: "0".repeat(64),
    createdAt: state.startedAt,
  };
  if (
    state.schemaVersion !== 1
    || !validRepairStateName(state.state)
    || typeof state.deviceId !== "string"
    || !/^dvc_[A-Za-z0-9._-]+$/.test(state.deviceId)
    || state.deviceId.length > 160
    || typeof state.releaseVersion !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(state.releaseVersion)
    || typeof state.attempt !== "number"
    || !Number.isInteger(state.attempt)
    || state.attempt < 1
    || typeof state.updatedAt !== "string"
    || Number.isNaN(Date.parse(state.updatedAt))
    || (state.detail !== undefined
      && (typeof state.detail !== "string" || state.detail.length > 2_000))
  ) {
    throw new Error("Device repair state is invalid.");
  }
  validateDeviceRepairPlan(planShape);
  return state as DeviceRepairState;
}

function validRepairStateName(value: unknown): value is DeviceRepairStateName {
  return [
    "verifying-identity",
    "restoring-components",
    "verifying-health",
    "healthy",
    "failed",
  ].includes(String(value));
}

function validUserIdentityAttestation(
  value: unknown,
): value is DeviceRepairUserIdentityAttestation {
  if (!value || typeof value !== "object") return false;
  const attestation = value as Partial<DeviceRepairUserIdentityAttestation>;
  if (
    attestation.schemaVersion !== 1
    || typeof attestation.bindingKeyId !== "string"
    || !validPlatformKeyHandle(attestation.bindingKeyId)
    || attestation.algorithm !== "ES256"
    || !Array.isArray(attestation.endpointProofs)
    || attestation.endpointProofs.length > 1
    || !validSignature(attestation.signature)
  ) {
    return false;
  }
  const endpointIds = new Set<string>();
  return attestation.endpointProofs.every((proof) => {
    if (
      !proof
      || proof.role !== "developer"
      || typeof proof.endpointId !== "string"
      || !/^dev_[A-Za-z0-9._-]+$/.test(proof.endpointId)
      || endpointIds.has(proof.endpointId)
      || !validIdentityProofDigest(proof)
      || typeof proof.keyId !== "string"
      || !validPlatformKeyHandle(proof.keyId)
      || !validSignature(proof.signature)
    ) {
      return false;
    }
    endpointIds.add(proof.endpointId);
    return true;
  });
}

function validIdentityProofDigest(
  proof: DeviceRepairUserEndpointProof,
): boolean {
  const legacy = proof.identitySha256;
  const binding = proof.identityBindingSha256;
  return (legacy === undefined) !== (binding === undefined)
    && /^[a-f0-9]{64}$/.test(legacy ?? binding ?? "");
}

function validPlatformKeyHandle(value: string): boolean {
  return /^pkey_[A-Za-z0-9._-]{8,200}$/.test(value)
    || /^faultline-(?:se-)?(?:device|developer|intake)-[a-f0-9]{32}$/.test(value);
}

function validSignature(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 8
    && value.length <= 2_000
    && /^[A-Za-z0-9_-]+$/.test(value);
}

function absolute(value: unknown): value is string {
  return typeof value === "string"
    && (posix.isAbsolute(value) || win32.isAbsolute(value));
}
