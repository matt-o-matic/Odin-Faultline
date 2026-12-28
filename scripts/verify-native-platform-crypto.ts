import { createPublicKey, randomUUID, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlatformCrypto,
  ProtectedStorage,
  type PlatformKeyScope,
  type ProtectedValue,
} from "@faultline/platform-crypto";

const scope = parseScope(process.argv[2]);
const dataRoot = await mkdtemp(join(tmpdir(), "faultline-native-crypto-"));
const provider = await createPlatformCrypto({ dataRoot });
let keyId: string | undefined;
let keychainSecret: ProtectedValue | undefined;

try {
  const capability = await provider.probe();
  if (!capability.available || !capability.hardwareBacked) {
    throw new Error(`Native hardware provider is unavailable: ${capability.detail}`);
  }
  const key = await provider.createKey(scope, "Faultline native conformance");
  keyId = key.keyId;
  const challenge = `faultline-native-conformance:${scope}`;
  const signature = await provider.sign(key.keyId, challenge);
  const valid = verify(
    "sha256",
    Buffer.from(challenge, "utf8"),
    createPublicKey({ key: key.publicJwk, format: "jwk" }),
    Buffer.from(signature.signature, "base64url"),
  );
  if (!valid) throw new Error("Native provider signature did not verify.");
  const commitment = await provider.bindingCommitment("conformance-pairing-key");
  if (!/^[a-f0-9]{64}$/.test(commitment.commitment)) {
    throw new Error("Native provider returned an invalid machine commitment.");
  }
  let foreignHandleRejected = false;
  try {
    await provider.sign("foreign-platform-key", challenge);
  } catch {
    foreignHandleRejected = true;
  }
  if (!foreignHandleRejected) {
    throw new Error("Native provider accepted a non-Faultline platform key handle.");
  }
  let protectedSecretVerified: boolean | undefined;
  if (process.platform === "darwin") {
    const storage = new ProtectedStorage(dataRoot);
    const expected = Buffer.from(`faultline-keychain-conformance:${randomUUID()}`);
    keychainSecret = await storage.protect(
      `conformance-${randomUUID()}`,
      expected,
      false,
    );
    protectedSecretVerified = (await storage.reveal(keychainSecret)).equals(expected);
    if (!protectedSecretVerified) {
      throw new Error("macOS Keychain did not return the protected conformance secret.");
    }
  }
  process.stdout.write(`${JSON.stringify({
    platform: process.platform,
    architecture: process.arch,
    scope,
    provider: capability.provider,
    assuranceLevel: capability.assuranceLevel,
    privateMaterialExported: Boolean(key.publicJwk.d),
    signatureVerified: valid,
    commitmentVerified: true,
    foreignHandleRejected,
    ...(protectedSecretVerified === undefined ? {} : { protectedSecretVerified }),
  })}\n`);
} finally {
  if (keychainSecret) await new ProtectedStorage(dataRoot).delete(keychainSecret);
  if (keyId) await provider.deleteKey(keyId);
  await rm(dataRoot, { recursive: true, force: true });
}

function parseScope(value: string | undefined): PlatformKeyScope {
  const scope = value ?? "device";
  if (!["device", "developer", "intake"].includes(scope)) {
    throw new Error("Usage: tsx scripts/verify-native-platform-crypto.ts [device|developer|intake]");
  }
  return scope as PlatformKeyScope;
}
