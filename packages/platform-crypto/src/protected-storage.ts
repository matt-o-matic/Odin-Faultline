import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, posix, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export type ProtectedValue =
  | { kind: "windows-dpapi"; value: string; scope: "CurrentUser" | "LocalMachine" }
  | {
      kind: "macos-keychain";
      service: string;
      account: string;
      machineScope?: boolean;
    }
  | { kind: "restricted-file"; value: string };

export interface MacosProtectedSecretBinding {
  storeProtectedSecret(
    service: string,
    account: string,
    value: string,
    machineScope: boolean,
    trustedApplications: readonly string[],
  ): void;
  readProtectedSecret(
    service: string,
    account: string,
    machineScope: boolean,
  ): string;
  deleteProtectedSecret(
    service: string,
    account: string,
    machineScope: boolean,
  ): void;
}

export interface ProtectedStorageOptions {
  platform?: NodeJS.Platform;
  macosBinding?: MacosProtectedSecretBinding;
  macosTrustedApplications?: readonly string[];
}

export class ProtectedStorage {
  private readonly platform: NodeJS.Platform;
  private readonly macosTrustedApplications: readonly string[];

  constructor(
    private readonly root: string,
    private readonly nativeBindingPath?: string,
    private readonly options: ProtectedStorageOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.macosTrustedApplications = validateTrustedApplications(
      options.macosTrustedApplications ?? [],
    );
  }

  async protect(account: string, value: Buffer, machineScope: boolean): Promise<ProtectedValue> {
    if (this.platform === "win32") {
      const { Dpapi, isPlatformSupported } = await import("@primno/dpapi");
      if (!isPlatformSupported) throw new Error("Windows DPAPI is unavailable.");
      const scope = machineScope ? "LocalMachine" : "CurrentUser";
      return {
        kind: "windows-dpapi",
        value: Buffer.from(Dpapi.protectData(value, null, scope)).toString("base64"),
        scope,
      };
    }
    if (this.platform === "darwin") {
      if (machineScope && this.macosTrustedApplications.length === 0) {
        throw new Error(
          "Machine-scoped macOS protection requires exact trusted applications.",
        );
      }
      const service = "Faultline device identity";
      this.macosKeychain().storeProtectedSecret(
        service,
        account,
        value.toString("base64"),
        machineScope,
        this.macosTrustedApplications,
      );
      return { kind: "macos-keychain", service, account, machineScope };
    }
    return { kind: "restricted-file", value: value.toString("base64") };
  }

  async reveal(value: ProtectedValue): Promise<Buffer> {
    if (value.kind === "restricted-file") return Buffer.from(value.value, "base64");
    if (value.kind === "windows-dpapi") {
      const { Dpapi, isPlatformSupported } = await import("@primno/dpapi");
      if (!isPlatformSupported) throw new Error("Windows DPAPI is unavailable.");
      return Buffer.from(Dpapi.unprotectData(Buffer.from(value.value, "base64"), null, value.scope));
    }
    return Buffer.from(
      this.macosKeychain().readProtectedSecret(
        value.service,
        value.account,
        value.machineScope === true,
      ),
      "base64",
    );
  }

  async delete(value: ProtectedValue): Promise<void> {
    if (value.kind !== "macos-keychain") return;
    this.macosKeychain().deleteProtectedSecret(
      value.service,
      value.account,
      value.machineScope === true,
    );
  }

  async readRegistry<T>(name: string, fallback: T): Promise<T> {
    const path = this.path(name);
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      return fallback;
    }
  }

  async writeRegistry(name: string, value: unknown): Promise<void> {
    const path = this.path(name);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  }

  async removeRegistry(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }

  private path(name: string): string {
    if (!/^[a-z0-9-]+\.json$/.test(name)) throw new Error("Invalid protected-storage registry name.");
    return resolve(this.root, name);
  }

  private macosKeychain(): MacosProtectedSecretBinding {
    return this.options.macosBinding
      ?? loadMacosKeychain(this.nativeBindingPath);
  }
}

function loadMacosKeychain(explicitPath?: string): MacosProtectedSecretBinding {
  const require = createRequire(import.meta.url);
  const candidates = explicitPath
    ? [resolve(explicitPath)]
    : [
        `../native/faultline-platform-crypto.darwin-${process.arch}.node`,
        "@faultline/platform-crypto-native",
      ];
  for (const candidate of candidates) {
    try {
      const loaded = require(candidate) as Partial<MacosProtectedSecretBinding> & {
        default?: Partial<MacosProtectedSecretBinding>;
      };
      const binding = loaded.default ?? loaded;
      if (typeof binding.storeProtectedSecret === "function"
        && typeof binding.readProtectedSecret === "function"
        && typeof binding.deleteProtectedSecret === "function") {
        return binding as MacosProtectedSecretBinding;
      }
    } catch {
      continue;
    }
  }
  throw new Error("Native macOS Keychain storage is unavailable.");
}

function validateTrustedApplications(
  applications: readonly string[],
): readonly string[] {
  if (applications.length > 8) {
    throw new Error("Too many trusted macOS applications were configured.");
  }
  const normalized = applications.map((application) => {
    if (!application || application.includes("\0")
      || application.length > 4_096 || !posix.isAbsolute(application)) {
      throw new Error("A trusted macOS application path is invalid.");
    }
    return posix.normalize(application);
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new Error("Trusted macOS application paths must be unique.");
  }
  return Object.freeze(normalized);
}
