import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { createPublicKey, verify } from "node:crypto";
import { join, resolve } from "node:path";
import {
  createPlatformCrypto,
  type KeyDescriptor,
} from "@faultline/platform-crypto";

const operation = process.argv[2];
const dataRoot = requiredPath(3, "data root");
const statePath = requiredPath(4, "state path");

if (operation === "create") {
  const provider = await createPlatformCrypto({ dataRoot });
  await requireLinuxTpm(provider);
  const key = await provider.createKey("device", "Faultline clone-resistance test");
  await writeFile(statePath, `${JSON.stringify({
    keyId: key.keyId,
    publicJwk: key.publicJwk,
  })}\n`, { encoding: "utf8", mode: 0o600 });
  report("created", false);
} else if (operation === "copy") {
  const state = await readState();
  const source = blobPath(dataRoot, state.keyId);
  const cloneRoot = requiredPath(5, "clone data root");
  const destinationRoot = join(cloneRoot, "tpm-keys");
  await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  await chmod(destinationRoot, 0o700);
  const destination = blobPath(cloneRoot, state.keyId);
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
  report("copied", false);
} else if (operation === "sign") {
  const expectation = process.argv[5];
  if (expectation !== "accept" && expectation !== "reject") {
    throw new Error("Sign expectation must be accept or reject.");
  }
  const state = await readState();
  const provider = await createPlatformCrypto({ dataRoot });
  await requireLinuxTpm(provider);
  const challenge = "faultline-linux-tpm-clone-resistance";
  let signature: Awaited<ReturnType<typeof provider.sign>> | undefined;
  let failure: unknown;
  try {
    signature = await provider.sign(state.keyId, challenge);
  } catch (error) {
    failure = error;
  }
  if (expectation === "reject") {
    if (signature) {
      await provider.deleteKey(state.keyId);
      throw new Error("A different TPM accepted the copied sealed key.");
    }
    report("clone-rejected", true);
  } else {
    if (failure || !signature) throw failure ?? new Error("Original TPM rejected its key.");
    const valid = verify(
      "sha256",
      Buffer.from(challenge),
      createPublicKey({ key: state.publicJwk, format: "jwk" }),
      Buffer.from(signature.signature, "base64url"),
    );
    if (!valid) throw new Error("Original TPM signature did not verify.");
    await provider.deleteKey(state.keyId);
    report("original-accepted", true);
  }
} else {
  throw new Error(
    "Usage: verify-linux-tpm-clone-resistance.ts <create|copy|sign> "
      + "<data-root> <state-path> [clone-root|accept|reject]",
  );
}

async function readState(): Promise<Pick<KeyDescriptor, "keyId" | "publicJwk">> {
  const value = JSON.parse(await readFile(statePath, "utf8")) as {
    keyId?: unknown;
    publicJwk?: unknown;
  };
  if (typeof value.keyId !== "string"
    || !/^faultline-device-[a-f0-9]{32}$/.test(value.keyId)
    || !value.publicJwk || typeof value.publicJwk !== "object") {
    throw new Error("Clone-resistance test state is invalid.");
  }
  const jwk = value.publicJwk as JsonWebKey;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256"
    || typeof jwk.x !== "string" || typeof jwk.y !== "string" || jwk.d) {
    throw new Error("Clone-resistance public key is invalid.");
  }
  return {
    keyId: value.keyId,
    publicJwk: jwk as KeyDescriptor["publicJwk"],
  };
}

async function requireLinuxTpm(
  provider: Awaited<ReturnType<typeof createPlatformCrypto>>,
): Promise<void> {
  const capability = await provider.probe();
  if (capability.provider !== "linux_tpm" || !capability.hardwareBacked) {
    throw new Error(`Linux TPM is unavailable: ${capability.detail}`);
  }
}

function blobPath(root: string, keyId: string): string {
  return resolve(root, "tpm-keys", `${keyId}.blob`);
}

function requiredPath(index: number, label: string): string {
  const value = process.argv[index];
  if (!value) throw new Error(`Missing ${label}.`);
  return resolve(value);
}

function report(phase: string, cloneResistant: boolean): void {
  process.stdout.write(`${JSON.stringify({ phase, cloneResistant })}\n`);
}
