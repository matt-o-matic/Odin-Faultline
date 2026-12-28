import { createPrivateKey, type KeyObject } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export interface ReleaseSigningKeyEnvironment {
  FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY?: string;
  FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE?: string;
}

export async function loadReleaseSigningKey(
  environment: ReleaseSigningKeyEnvironment,
): Promise<KeyObject> {
  const inline = environment.FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY?.trim();
  const configuredFile =
    environment.FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE?.trim();
  if (inline && configuredFile) {
    throw new Error(
      "Configure only one Device release signing private-key source.",
    );
  }
  if (inline) return privateKey(inline);
  if (!configuredFile) {
    throw new Error(
      "FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY_FILE is required "
      + "in the protected release build environment.",
    );
  }
  if (!isAbsolute(configuredFile)) {
    throw new Error("The Device release signing private-key file must be absolute.");
  }
  const path = resolve(configuredFile);
  const metadata = await lstat(path).catch(() => undefined);
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    throw new Error(
      "The Device release signing private-key path must be a regular, non-symbolic file.",
    );
  }
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    throw new Error(
      "The Device release signing private-key file must not be accessible by group or others.",
    );
  }
  return privateKey(await readFile(path, "utf8"));
}

function privateKey(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("The Device release signing key must be Ed25519.");
  }
  return key;
}
