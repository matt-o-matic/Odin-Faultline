import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { redactCredentials } from "@faultline/contracts";
import { ProtectedStorage } from "@faultline/platform-crypto";

export type ProtectedDeviceSecret =
  | { kind: "windows-dpapi"; value: string; scope?: "CurrentUser" | "LocalMachine" }
  | { kind: "macos-keychain"; service: string; account: string }
  | { kind: "linux-secret-service"; service: string; account: string }
  | { kind: "restricted-file"; value: string };

export interface DeviceCredentialStore {
  protect(account: string, secret: string): Promise<ProtectedDeviceSecret>;
  reveal(secret: ProtectedDeviceSecret): Promise<string>;
}

export class PlatformCredentialStore implements DeviceCredentialStore {
  async protect(account: string, secret: string): Promise<ProtectedDeviceSecret> {
    if (process.platform === "win32") {
      const { Dpapi, isPlatformSupported } = await import("@primno/dpapi");
      if (!isPlatformSupported) throw new Error("Windows DPAPI is unavailable for this architecture.");
      const scope = process.env.FAULTLINE_WINDOWS_DPAPI_SCOPE === "LocalMachine" ? "LocalMachine" : "CurrentUser";
      const value = Buffer.from(Dpapi.protectData(Buffer.from(secret, "utf8"), null, scope)).toString("base64");
      return { kind: "windows-dpapi", value, scope };
    }
    if (process.platform === "darwin") {
      const protectedSecret = await macosStorage().protect(
        account,
        Buffer.from(secret, "utf8"),
        false,
      );
      if (protectedSecret.kind !== "macos-keychain") {
        throw new Error("macOS Keychain did not protect the agent credential.");
      }
      return protectedSecret;
    }
    try {
      await runWithInput("secret-tool", ["store", "--label=Faultline agent", "service", "faultline-agent", "account", account], secret);
      return { kind: "linux-secret-service", service: "faultline-agent", account };
    } catch {
      return { kind: "restricted-file", value: secret };
    }
  }

  async reveal(secret: ProtectedDeviceSecret): Promise<string> {
    if (secret.kind === "restricted-file") return secret.value;
    if (secret.kind === "windows-dpapi") {
      const { Dpapi, isPlatformSupported } = await import("@primno/dpapi");
      if (!isPlatformSupported) throw new Error("Windows DPAPI is unavailable for this architecture.");
      return Buffer.from(Dpapi.unprotectData(Buffer.from(secret.value, "base64"), null, secret.scope ?? "CurrentUser")).toString("utf8");
    }
    if (secret.kind === "macos-keychain") {
      return (await macosStorage().reveal(secret)).toString("utf8");
    }
    return (await runWithInput("secret-tool", ["lookup", "service", secret.service, "account", secret.account], "")).trim();
  }
}

function macosStorage(): ProtectedStorage {
  return new ProtectedStorage(".", undefined, {
    macosTrustedApplications: [resolve(process.execPath)],
  });
}

async function runWithInput(command: string, args: string[], input: string): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", rejectRun);
    child.once("close", (code) => code === 0
      ? resolveRun(Buffer.concat(stdout).toString("utf8"))
      : rejectRun(new Error(`Platform credential operation failed (${code}): ${redactCredentials(Buffer.concat(stderr).toString("utf8").trim()).slice(0, 300)}`)));
    child.stdin.end(input);
  });
}
