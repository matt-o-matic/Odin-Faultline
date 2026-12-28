import type {
  DeviceAssuranceLevel,
  DeviceAssuranceProvider,
  SafeAssuranceEvidence,
} from "@faultline/contracts";

export type PlatformKeyScope = "developer" | "intake" | "device";

export interface AssuranceCapability {
  available: boolean;
  assuranceLevel: DeviceAssuranceLevel;
  provider: DeviceAssuranceProvider;
  hardwareBacked: boolean;
  detail: string;
}

export interface KeyDescriptor {
  keyId: string;
  scope: PlatformKeyScope;
  label: string;
  algorithm: "ES256";
  publicJwk: JsonWebKey & Record<string, unknown> & {
    kty: "EC";
    crv: "P-256";
    x: string;
    y: string;
  };
  assuranceLevel: DeviceAssuranceLevel;
  assuranceEvidence: SafeAssuranceEvidence;
  createdAt: string;
}

export interface PlatformSignature {
  keyId: string;
  algorithm: "ES256";
  signature: string;
}

export interface BindingCommitment {
  algorithm: "HMAC-SHA-256";
  commitment: string;
  challengeProof: string;
  attributeSetVersion: 1;
}

export interface PlatformCryptoProvider {
  probe(): Promise<AssuranceCapability>;
  createKey(scope: PlatformKeyScope, label: string): Promise<KeyDescriptor>;
  sign(keyId: string, challenge: string): Promise<PlatformSignature>;
  deleteKey(keyId: string): Promise<void>;
  bindingCommitment(challenge: string): Promise<BindingCommitment>;
}

export interface PlatformCryptoOptions {
  dataRoot: string;
  nativeBindingPath?: string;
  forceSoftware?: boolean;
  machineScope?: boolean;
  macosTrustedApplications?: readonly string[];
}

export interface NativePlatformCryptoBinding {
  probe(dataRoot: string): Promise<AssuranceCapability>;
  createKey(dataRoot: string, scope: PlatformKeyScope, label: string): Promise<KeyDescriptor>;
  sign(dataRoot: string, keyId: string, challenge: string): Promise<PlatformSignature>;
  deleteKey(dataRoot: string, keyId: string): Promise<void>;
}
