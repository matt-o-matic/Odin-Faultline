import { createRequire } from "node:module";
import { extname, resolve } from "node:path";
import { NativePlatformCryptoProvider } from "./native-provider.js";
import { SoftwarePlatformCryptoProvider } from "./software-provider.js";
import { WindowsHelperCryptoBinding } from "./windows-helper-binding.js";
import type {
  NativePlatformCryptoBinding,
  PlatformCryptoOptions,
  PlatformCryptoProvider,
} from "./types.js";

export * from "./types.js";
export { ProtectedStorage, type ProtectedValue } from "./protected-storage.js";
export { NativePlatformCryptoProvider } from "./native-provider.js";
export { SoftwarePlatformCryptoProvider } from "./software-provider.js";
export { WindowsHelperCryptoBinding } from "./windows-helper-binding.js";

export async function createPlatformCrypto(
  options: PlatformCryptoOptions,
): Promise<PlatformCryptoProvider> {
  const dataRoot = resolve(options.dataRoot);
  const native = options.forceSoftware
    ? undefined
    : loadNativeBinding(options.nativeBindingPath);
  const capability = native ? await native.probe(dataRoot) : undefined;
  const software = new SoftwarePlatformCryptoProvider(
    dataRoot,
    options.nativeBindingPath,
    {
      machineScope: options.machineScope,
      macosTrustedApplications: options.macosTrustedApplications,
      hardwareUnavailableDetail: capability?.hardwareBacked
        ? undefined
        : capability?.detail ?? (options.forceSoftware
          ? undefined
          : "The native hardware provider could not be loaded. Check the Device installation and native dependencies."),
    },
  );
  if (native && capability?.available && capability.hardwareBacked) {
    return new NativePlatformCryptoProvider(native, dataRoot, software);
  }
  return software;
}

function loadNativeBinding(explicitPath?: string): NativePlatformCryptoBinding | undefined {
  if (explicitPath && process.platform === "win32" && extname(explicitPath).toLowerCase() === ".exe") {
    return new WindowsHelperCryptoBinding(explicitPath);
  }
  const require = createRequire(import.meta.url);
  const candidates = explicitPath
    ? [resolve(explicitPath)]
    : [
        `../native/faultline-platform-crypto.${process.platform}-${process.arch}.node`,
        "@faultline/platform-crypto-native",
      ];
  for (const candidate of candidates) {
    try {
      const loaded = require(candidate) as NativePlatformCryptoBinding | { default?: NativePlatformCryptoBinding };
      const binding = "default" in loaded && loaded.default ? loaded.default : loaded as NativePlatformCryptoBinding;
      if (hasProviderShape(binding)) return binding;
    } catch {
      continue;
    }
  }
  return undefined;
}

function hasProviderShape(value: unknown): value is NativePlatformCryptoBinding {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return ["probe", "createKey", "sign", "deleteKey"]
    .every((name) => typeof candidate[name] === "function");
}
