import {
  createHash,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, hostname, platform, release } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ProtectedStorage, type ProtectedValue } from "./protected-storage.js";
import type {
  AssuranceCapability,
  BindingCommitment,
  KeyDescriptor,
  PlatformCryptoProvider,
  PlatformKeyScope,
  PlatformSignature,
} from "./types.js";

interface StoredKey {
  descriptor: KeyDescriptor;
  privateKey: ProtectedValue;
}

interface KeyRegistry {
  schemaVersion: 1;
  keys: StoredKey[];
  bindingSecret?: ProtectedValue;
}

const execute = promisify(execFile);
const registryName = "platform-keys.json";

export interface SoftwarePlatformCryptoOptions {
  machineScope?: boolean;
  macosTrustedApplications?: readonly string[];
  hardwareUnavailableDetail?: string;
  storagePlatform?: NodeJS.Platform;
}

export class SoftwarePlatformCryptoProvider implements PlatformCryptoProvider {
  private readonly storage: ProtectedStorage;
  private readonly machineScope: boolean;
  private readonly hardwareUnavailableDetail: string;
  private mutation: Promise<unknown> = Promise.resolve();

  constructor(
    dataRoot: string,
    nativeBindingPath?: string,
    options: SoftwarePlatformCryptoOptions = {},
  ) {
    this.machineScope = options.machineScope ?? false;
    this.hardwareUnavailableDetail = (options.hardwareUnavailableDetail ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    this.storage = new ProtectedStorage(dataRoot, nativeBindingPath, {
      macosTrustedApplications: options.macosTrustedApplications,
      platform: options.storagePlatform,
    });
  }

  async probe(): Promise<AssuranceCapability> {
    return {
      available: true,
      assuranceLevel: "reduced",
      provider: softwareProviderName(),
      hardwareBacked: false,
      detail: [softwareProviderDetail(), this.hardwareUnavailableDetail]
        .filter(Boolean)
        .join(" "),
    };
  }

  async createKey(scope: PlatformKeyScope, label: string): Promise<KeyDescriptor> {
    const safeLabel = label.trim();
    if (!safeLabel || safeLabel.length > 160) throw new Error("Platform key label must contain 1–160 characters.");
    return this.mutate(async (registry) => {
      const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const keyId = `pkey_${randomUUID()}`;
      const privateKey = pair.privateKey.export({ format: "der", type: "pkcs8" });
      const protectedKey = await this.storage.protect(
        keyId,
        privateKey,
        this.machineScope,
      );
      privateKey.fill(0);
      const capability = await this.probe();
      const publicJwk = pair.publicKey.export({ format: "jwk" }) as KeyDescriptor["publicJwk"];
      const descriptor: KeyDescriptor = {
        keyId,
        scope,
        label: safeLabel,
        algorithm: "ES256",
        publicJwk,
        assuranceLevel: "reduced",
        assuranceEvidence: {
          provider: capability.provider,
          hardwareBacked: false,
          platformDetail: capability.detail,
        },
        createdAt: new Date().toISOString(),
      };
      registry.keys.push({ descriptor, privateKey: protectedKey });
      return descriptor;
    });
  }

  async sign(keyId: string, challenge: string): Promise<PlatformSignature> {
    if (!challenge || Buffer.byteLength(challenge, "utf8") > 16_384) throw new Error("Invalid platform signing challenge.");
    const registry = await this.read();
    const stored = registry.keys.find((key) => key.descriptor.keyId === keyId);
    if (!stored) throw new Error("Platform key not found.");
    const bytes = await this.storage.reveal(stored.privateKey);
    try {
      const privateKey = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
      return {
        keyId,
        algorithm: "ES256",
        signature: sign("sha256", Buffer.from(challenge, "utf8"), privateKey).toString("base64url"),
      };
    } finally {
      bytes.fill(0);
    }
  }

  async deleteKey(keyId: string): Promise<void> {
    await this.mutate(async (registry) => {
      const index = registry.keys.findIndex((key) => key.descriptor.keyId === keyId);
      if (index < 0) return;
      const [removed] = registry.keys.splice(index, 1);
      if (removed) await this.storage.delete(removed.privateKey);
    });
  }

  async bindingCommitment(challenge: string): Promise<BindingCommitment> {
    if (!challenge || Buffer.byteLength(challenge, "utf8") > 4_096) throw new Error("Invalid binding commitment challenge.");
    const registry = await this.ensureBindingSecret();
    const protectedSecret = registry.bindingSecret;
    if (!protectedSecret) throw new Error("Binding commitment secret was not created.");
    const secret = await this.storage.reveal(protectedSecret);
    try {
      const attributes = await machineAttributeDigest();
      const commitmentKey = createHmac("sha256", secret)
        .update(`faultline-machine-binding-v1\n${attributes}`, "utf8")
        .digest();
      return {
        algorithm: "HMAC-SHA-256",
        commitment: createHmac("sha256", commitmentKey)
          .update("faultline-stable-machine-commitment-v1", "utf8")
          .digest("hex"),
        challengeProof: createHmac("sha256", commitmentKey)
          .update(`faultline-machine-challenge-v1\n${challenge}`, "utf8")
          .digest("hex"),
        attributeSetVersion: 1,
      };
    } finally {
      secret.fill(0);
    }
  }

  private async ensureBindingSecret(): Promise<KeyRegistry> {
    return this.mutate(async (registry) => {
      if (!registry.bindingSecret) {
        const secret = randomBytes(32);
        registry.bindingSecret = await this.storage.protect(
          "faultline-machine-binding",
          secret,
          this.machineScope,
        );
        secret.fill(0);
      }
      return registry;
    });
  }

  private async read(): Promise<KeyRegistry> {
    const registry = await this.storage.readRegistry<KeyRegistry>(registryName, { schemaVersion: 1, keys: [] });
    if (registry.schemaVersion !== 1 || !Array.isArray(registry.keys)) throw new Error("Invalid platform key registry.");
    return registry;
  }

  private async mutate<T>(operation: (registry: KeyRegistry) => Promise<T>): Promise<T> {
    const pending = this.mutation.then(async () => {
      const registry = await this.read();
      const result = await operation(registry);
      await this.storage.writeRegistry(registryName, registry);
      return result;
    });
    this.mutation = pending.catch(() => undefined);
    return pending;
  }
}

function softwareProviderName(): "windows_dpapi" | "macos_keychain" | "linux_restricted_file" {
  if (process.platform === "win32") return "windows_dpapi";
  if (process.platform === "darwin") return "macos_keychain";
  return "linux_restricted_file";
}

function softwareProviderDetail(): string {
  if (process.platform === "win32") return "P-256 key protected by Windows DPAPI, without TPM-backed non-migration guarantees.";
  if (process.platform === "darwin") return "P-256 key stored as a non-synchronizing macOS Keychain secret, without Secure Enclave guarantees.";
  return "P-256 key stored in an owner-restricted local registry, without TPM-backed non-migration guarantees.";
}

async function machineAttributeDigest(): Promise<string> {
  const values = [platform(), arch(), release(), await stableMachineId()];
  return createHash("sha256").update(values.join("\n"), "utf8").digest("hex");
}

async function stableMachineId(): Promise<string> {
  if (process.platform === "win32") {
    const output = await execute("reg.exe", [
      "query",
      "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
      "/v",
      "MachineGuid",
    ], { windowsHide: true, timeout: 5_000 }).catch(() => undefined);
    return output?.stdout.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i)?.[1]?.trim() ?? hostname();
  }
  if (process.platform === "darwin") {
    const output = await execute("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
      windowsHide: true,
      timeout: 5_000,
    }).catch(() => undefined);
    return output?.stdout.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1] ?? hostname();
  }
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    const value = (await readFile(path, "utf8").catch(() => "")).trim();
    if (value) return value;
  }
  return hostname();
}
