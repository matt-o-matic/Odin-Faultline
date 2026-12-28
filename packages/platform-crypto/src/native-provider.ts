import type {
  AssuranceCapability,
  BindingCommitment,
  KeyDescriptor,
  NativePlatformCryptoBinding,
  PlatformCryptoProvider,
  PlatformKeyScope,
  PlatformSignature,
} from "./types.js";

export class NativePlatformCryptoProvider implements PlatformCryptoProvider {
  constructor(
    private readonly binding: NativePlatformCryptoBinding,
    private readonly dataRoot: string,
    private readonly software: Pick<PlatformCryptoProvider, "bindingCommitment" | "sign" | "deleteKey">,
  ) {}

  probe(): Promise<AssuranceCapability> {
    return this.binding.probe(this.dataRoot);
  }

  createKey(scope: PlatformKeyScope, label: string): Promise<KeyDescriptor> {
    return this.binding.createKey(this.dataRoot, scope, label);
  }

  sign(keyId: string, challenge: string): Promise<PlatformSignature> {
    if (keyId.startsWith("pkey_")) return this.software.sign(keyId, challenge);
    return this.binding.sign(this.dataRoot, keyId, challenge);
  }

  deleteKey(keyId: string): Promise<void> {
    if (keyId.startsWith("pkey_")) return this.software.deleteKey(keyId);
    return this.binding.deleteKey(this.dataRoot, keyId);
  }

  bindingCommitment(challenge: string): Promise<BindingCommitment> {
    return this.software.bindingCommitment(challenge);
  }
}
