import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativePlatformCryptoBinding } from "@faultline/platform-crypto";

const expectedProviders: Partial<Record<NodeJS.Platform, string>> = {
  win32: "windows_tpm",
  linux: "linux_tpm",
  darwin: "macos_secure_enclave",
};
const expectedProvider = expectedProviders[process.platform];
if (!expectedProvider) {
  throw new Error(`Native provider probe does not support ${process.platform}.`);
}

const require = createRequire(import.meta.url);
const binding = require("@faultline/platform-crypto-native") as
  NativePlatformCryptoBinding;
for (const operation of ["probe", "createKey", "sign", "deleteKey"] as const) {
  if (typeof binding[operation] !== "function") {
    throw new Error(`Native binding is missing ${operation}.`);
  }
}

const root = await mkdtemp(join(tmpdir(), "faultline-native-probe-"));
try {
  const capability = await binding.probe(root);
  if (capability.provider !== expectedProvider) {
    throw new Error(
      `Expected ${expectedProvider}, received ${capability.provider}.`,
    );
  }
  if (capability.hardwareBacked !== capability.available) {
    throw new Error("Native provider returned inconsistent availability.");
  }
  process.stdout.write(`${JSON.stringify({
    platform: process.platform,
    architecture: process.arch,
    provider: capability.provider,
    available: capability.available,
    assuranceLevel: capability.assuranceLevel,
    probeCompleted: true,
  })}\n`);
} finally {
  await rm(root, { recursive: true, force: true });
}
