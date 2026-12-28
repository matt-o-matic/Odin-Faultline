import { resolve } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import { createPlatformCrypto, type PlatformCryptoProvider } from "@faultline/platform-crypto";
import type { VerifiedDeviceRelease } from "./release-verifier.js";

export async function repairCrypto(
  release: VerifiedDeviceRelease,
  dataRoot: string,
  role: "device" | DeviceRole,
): Promise<PlatformCryptoProvider> {
  const component = role === "intake"
    ? "native-platform-crypto-machine"
    : "native-platform-crypto-user";
  const nativeBindingPath = release.componentPaths.get(component);
  if (!nativeBindingPath) {
    throw new Error(`Signed repair release is missing ${component}.`);
  }
  return createPlatformCrypto({
    dataRoot,
    nativeBindingPath,
    machineScope: role === "intake",
    macosTrustedApplications: release.manifest.platform === "macos"
      ? [resolve(process.execPath)]
      : undefined,
  });
}
