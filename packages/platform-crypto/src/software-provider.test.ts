import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SoftwarePlatformCryptoProvider } from "./software-provider.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("SoftwarePlatformCryptoProvider", () => {
  it("creates a non-exporting P-256 handle and signs through the provider", async () => {
    const { provider, directory } = await temporaryProvider();
    const key = await provider.createKey("device", "Enrollment binding");
    const challenge = "broker-issued-challenge";
    const signature = await provider.sign(key.keyId, challenge);

    expect(key.assuranceLevel).toBe("reduced");
    expect(key.publicJwk.d).toBeUndefined();
    expect(verify(
      "sha256",
      Buffer.from(challenge, "utf8"),
      createPublicKey({ key: key.publicJwk, format: "jwk" }),
      Buffer.from(signature.signature, "base64url"),
    )).toBe(true);
    const persisted = await readFile(join(directory, "platform-keys.json"), "utf8");
    expect(persisted).not.toContain('"d"');
  });

  it("derives a stable challenge-scoped commitment without returning machine attributes", async () => {
    const { provider } = await temporaryProvider();
    const first = await provider.bindingCommitment("pairing-one");
    const repeated = await provider.bindingCommitment("pairing-one");
    const other = await provider.bindingCommitment("pairing-two");

    expect(first.commitment).toBe(repeated.commitment);
    expect(first.commitment).toBe(other.commitment);
    expect(first.challengeProof).toBe(repeated.challengeProof);
    expect(first.challengeProof).not.toBe(other.challengeProof);
    expect(first.commitment).toMatch(/^[a-f0-9]{64}$/);
  });

  it("reports why hardware-bound identity was unavailable in bounded reduced-assurance detail", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-platform-crypto-"));
    temporaryDirectories.push(directory);
    const provider = new SoftwarePlatformCryptoProvider(directory, undefined, {
      hardwareUnavailableDetail: `No TPM 2.0 device is available at\n  /dev/tpmrm0 or /dev/tpm0.${" padding".repeat(64)}`,
      storagePlatform: "linux",
    });
    const capability = await provider.probe();
    const key = await provider.createKey("device", "Enrollment binding");

    expect(capability.hardwareBacked).toBe(false);
    expect(capability.detail).toContain(
      "No TPM 2.0 device is available at /dev/tpmrm0 or /dev/tpm0.",
    );
    expect(capability.detail).not.toContain("\n");
    expect(capability.detail.length).toBeLessThanOrEqual(500);
    expect(key.assuranceEvidence.platformDetail).toBe(capability.detail);
  });
});

async function temporaryProvider() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-platform-crypto-"));
  temporaryDirectories.push(directory);
  return {
    directory,
    provider: new SoftwarePlatformCryptoProvider(
      directory,
      undefined,
      { storagePlatform: "linux" },
    ),
  };
}
