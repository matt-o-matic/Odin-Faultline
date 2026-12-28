import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPlatformCrypto } from "./index.js";
import { NativePlatformCryptoProvider } from "./native-provider.js";
import { SoftwarePlatformCryptoProvider } from "./software-provider.js";
import type { NativePlatformCryptoBinding } from "./types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("NativePlatformCryptoProvider", () => {
  it("keeps pre-existing software identities usable when hardware becomes available", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
    temporaryDirectories.push(directory);
    const software = new SoftwarePlatformCryptoProvider(directory, undefined, { storagePlatform: "linux" });
    const key = await software.createKey("developer", "Existing endpoint");
    const native = {
      sign: async () => { throw new Error("Software handle reached native signing"); },
      deleteKey: async () => { throw new Error("Software handle reached native deletion"); },
    } as unknown as NativePlatformCryptoBinding;
    const provider = new NativePlatformCryptoProvider(native, directory, software);

    const signature = await provider.sign(key.keyId, "same identity after upgrade");
    expect(verify("sha256", Buffer.from("same identity after upgrade"),
      createPublicKey({ key: key.publicJwk, format: "jwk" }),
      Buffer.from(signature.signature, "base64url"))).toBe(true);
    await provider.deleteKey(key.keyId);
    await expect(software.sign(key.keyId, "deleted")).rejects.toThrow("Platform key not found");
  });

  it("keeps identity operations native while deriving commitments from protected local state", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
    temporaryDirectories.push(directory);
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicJwk = pair.publicKey.export({ format: "jwk" }) as {
      kty: "EC";
      crv: "P-256";
      x: string;
      y: string;
    };
    const binding: NativePlatformCryptoBinding = {
      probe: async (_dataRoot) => ({
        available: true,
        assuranceLevel: "hardware_bound",
        provider: "windows_tpm",
        hardwareBacked: true,
        detail: "test TPM",
      }),
      createKey: async (_dataRoot, scope, label) => ({
        keyId: "native-test-key",
        scope,
        label,
        algorithm: "ES256",
        publicJwk,
        assuranceLevel: "hardware_bound",
        assuranceEvidence: {
          provider: "windows_tpm",
          hardwareBacked: true,
          platformDetail: "test TPM",
        },
        createdAt: new Date().toISOString(),
      }),
      sign: async (_dataRoot, keyId, challenge) => ({
        keyId,
        algorithm: "ES256",
        signature: sign("sha256", Buffer.from(challenge), pair.privateKey).toString("base64url"),
      }),
      deleteKey: async () => undefined,
    };
    const provider = new NativePlatformCryptoProvider(
      binding,
      directory,
      new SoftwarePlatformCryptoProvider(
        directory,
        undefined,
        { storagePlatform: "linux" },
      ),
    );
    const key = await provider.createKey("device", "Device binding");
    const signature = await provider.sign(key.keyId, "challenge");
    const commitment = await provider.bindingCommitment("pairing-key");

    expect(key.assuranceLevel).toBe("hardware_bound");
    expect(key.publicJwk.d).toBeUndefined();
    expect(verify(
      "sha256",
      Buffer.from("challenge"),
      createPublicKey({ key: key.publicJwk, format: "jwk" }),
      Buffer.from(signature.signature, "base64url"),
    )).toBe(true);
    expect(commitment.commitment).toMatch(/^[a-f0-9]{64}$/);
  });

  it("falls back to software with the native reason when hardware binding is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
    temporaryDirectories.push(directory);
    const binding = join(directory, "unavailable-binding.cjs");
    await writeFile(binding, [
      "module.exports = {",
      "  probe: async () => ({",
      "    available: false,",
      "    assuranceLevel: 'reduced',",
      "    provider: 'linux_tpm',",
      "    hardwareBacked: false,",
      "    detail: 'No TPM 2.0 device is available at /dev/tpmrm0 or /dev/tpm0.',",
      "  }),",
      "  createKey: async () => { throw new Error('unreachable'); },",
      "  sign: async () => { throw new Error('unreachable'); },",
      "  deleteKey: async () => undefined,",
      "  storeProtectedSecret: () => undefined,",
      "};",
      "",
    ].join("\n"), "utf8");
    const provider = await createPlatformCrypto({
      dataRoot: directory,
      nativeBindingPath: binding,
    });
    const capability = await provider.probe();

    expect(capability.hardwareBacked).toBe(false);
    expect(capability.detail).toContain(
      "No TPM 2.0 device is available at /dev/tpmrm0 or /dev/tpm0.",
    );
    expect(provider).toBeInstanceOf(SoftwarePlatformCryptoProvider);
  });

  it("does not load or probe a native binding when software storage is required", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
    temporaryDirectories.push(directory);
    const binding = join(directory, "must-not-load.cjs");
    await writeFile(binding, [
      "throw new Error('native binding must not load');",
      "",
    ].join("\n"), "utf8");

    const provider = await createPlatformCrypto({
      dataRoot: directory,
      nativeBindingPath: binding,
      forceSoftware: true,
    });

    await expect(provider.probe()).resolves.toMatchObject({
      available: true,
      assuranceLevel: "reduced",
      hardwareBacked: false,
    });
  });

  it("explains when native loading fails without exposing loader errors", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
    temporaryDirectories.push(directory);
    const binding = join(directory, "broken.cjs");
    await writeFile(binding, "throw new Error('private loader details');\n");
    const provider = await createPlatformCrypto({ dataRoot: directory, nativeBindingPath: binding });
    const capability = await provider.probe();
    expect(capability.detail).toContain("native hardware provider could not be loaded");
    expect(capability.detail).not.toContain("private loader details");
  });
});
