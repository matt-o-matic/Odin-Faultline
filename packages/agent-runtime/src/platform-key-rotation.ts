import { randomBytes } from "node:crypto";
import {
  CONTRACT_VERSION, DeviceAssuranceProviderSchema, agentDeviceKeyRotationProof,
  type AgentInventory, type DeviceAssuranceProvider,
} from "@faultline/contracts";
import type { KeyDescriptor, PlatformCryptoProvider } from "@faultline/platform-crypto";

export interface PlatformSigningKey {
  keyId: string;
  algorithm: "ES256";
  assuranceProvider: DeviceAssuranceProvider;
  hardwareBacked: boolean;
}

export interface PendingPlatformSigningKey {
  signingKey: PlatformSigningKey;
  publicJwk: KeyDescriptor["publicJwk"];
  createdAt: string;
}

interface PlatformSigningIdentity {
  agent: AgentInventory;
  signingKey: PlatformSigningKey;
  keyCreatedAt: string;
  pendingSigningKey?: PendingPlatformSigningKey;
}

export class PendingPlatformKeyRejected extends Error {}

export function signingKeyReference(key: KeyDescriptor): PlatformSigningKey {
  return {
    keyId: key.keyId, algorithm: "ES256",
    assuranceProvider: key.assuranceEvidence.provider,
    hardwareBacked: key.assuranceEvidence.hardwareBacked,
  };
}

export function validatePendingSigningKey(pending: PendingPlatformSigningKey | undefined): void {
  if (!pending) return;
  if (!pending.signingKey?.keyId || pending.signingKey.algorithm !== "ES256"
    || !DeviceAssuranceProviderSchema.safeParse(pending.signingKey.assuranceProvider).success
    || typeof pending.signingKey.hardwareBacked !== "boolean"
    || !Number.isFinite(Date.parse(pending.createdAt))
    || pending.publicJwk?.kty !== "EC" || pending.publicJwk.crv !== "P-256"
    || !/^[A-Za-z0-9_-]{43}$/u.test(pending.publicJwk.x)
    || !/^[A-Za-z0-9_-]{43}$/u.test(pending.publicJwk.y)
    || pending.publicJwk.d !== undefined) throw new Error("Invalid pending endpoint signing key.");
}

export async function acceptPendingPlatformKey(
  identity: PlatformSigningIdentity,
  provider: PlatformCryptoProvider,
  save: () => Promise<void>,
): Promise<void> {
  const pending = identity.pendingSigningKey;
  if (!pending) return;
  const previous = identity.signingKey;
  const previousCreatedAt = identity.keyCreatedAt;
  identity.signingKey = pending.signingKey;
  identity.keyCreatedAt = pending.createdAt;
  delete identity.pendingSigningKey;
  try {
    await save();
  } catch (error) {
    identity.signingKey = previous;
    identity.keyCreatedAt = previousCreatedAt;
    identity.pendingSigningKey = pending;
    throw error;
  }
  if (previous.keyId !== pending.signingKey.keyId) {
    await provider.deleteKey(previous.keyId).catch(() => undefined);
  }
}

export async function rotatePlatformKey(options: {
  identity: PlatformSigningIdentity;
  provider: PlatformCryptoProvider;
  save: () => Promise<void>;
  authenticate: (force: boolean) => Promise<string>;
  request: (path: string, init: RequestInit) => Promise<Response>;
  requireHardware?: boolean;
}): Promise<boolean> {
  const { identity, provider, save } = options;
  const resuming = Boolean(identity.pendingSigningKey);
  await options.authenticate(resuming);
  if (resuming && !identity.pendingSigningKey) return true;
  if (!identity.pendingSigningKey) {
    const next = await provider.createKey(
      identity.agent.type === "monitor" ? "intake" : "developer",
      `Faultline ${identity.agent.type} endpoint rotation`,
    );
    if (options.requireHardware && !next.assuranceEvidence.hardwareBacked) {
      await provider.deleteKey(next.keyId).catch(() => undefined);
      throw new Error("The platform did not create a hardware-backed endpoint key.");
    }
    identity.pendingSigningKey = {
      signingKey: signingKeyReference(next), createdAt: next.createdAt,
      publicJwk: { kty: "EC", crv: "P-256", x: next.publicJwk.x, y: next.publicJwk.y },
    };
  }
  validatePendingSigningKey(identity.pendingSigningKey);
  await save();
  const pending = identity.pendingSigningKey;
  const timestamp = new Date().toISOString();
  const nonce = randomBytes(24).toString("base64url");
  const contractVersion = identity.agent.negotiatedContractVersion ?? CONTRACT_VERSION;
  const signed = await provider.sign(pending.signingKey.keyId, agentDeviceKeyRotationProof(
    identity.agent.id, timestamp, nonce, pending.publicJwk, contractVersion,
  ));
  const response = await options.request("/api/agent/device-key", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: identity.agent.id, contractVersion, timestamp, nonce,
      newPublicKeyJwk: pending.publicJwk, newKeySignature: signed.signature,
      newKeyAlgorithm: pending.signingKey.algorithm, newKeyId: pending.signingKey.keyId,
    }),
  });
  if (!response.ok) throw new Error(`Agent device-key rotation failed (${response.status}).`);
  await acceptPendingPlatformKey(identity, provider, save);
  return true;
}
