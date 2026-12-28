import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type {
  AssuranceCapability,
  KeyDescriptor,
  NativePlatformCryptoBinding,
  PlatformKeyScope,
  PlatformSignature,
} from "./types.js";

type HelperRunner = (operation: string, request: Record<string, unknown>) => Promise<unknown>;

export class WindowsHelperCryptoBinding implements NativePlatformCryptoBinding {
  private readonly run: HelperRunner;

  constructor(helperPath: string, runner?: HelperRunner) {
    const executable = resolve(helperPath);
    if (!executable.toLowerCase().endsWith(".exe")) {
      throw new Error("The Windows hardware identity helper must be an executable.");
    }
    this.run = runner ?? ((operation, request) => runHelper(executable, operation, request));
  }

  async probe(_dataRoot: string): Promise<AssuranceCapability> {
    const value = record(await this.run("probe", {}));
    return {
      available: boolean(value.available),
      assuranceLevel: enumeration(value.assuranceLevel, ["hardware_bound", "reduced"]),
      provider: literal(value.provider, "windows_tpm"),
      hardwareBacked: boolean(value.hardwareBacked),
      detail: text(value.detail, 1_000),
    };
  }

  async createKey(
    _dataRoot: string,
    scope: PlatformKeyScope,
    label: string,
  ): Promise<KeyDescriptor> {
    const value = record(await this.run("create-key", { scope, label }));
    const jwk = record(value.publicJwk);
    const evidence = record(value.assuranceEvidence);
    return {
      keyId: ownedKeyId(value.keyId),
      scope: literal(value.scope, scope),
      label: literal(value.label, label),
      algorithm: literal(value.algorithm, "ES256"),
      publicJwk: {
        kty: literal(jwk.kty, "EC"),
        crv: literal(jwk.crv, "P-256"),
        x: base64Url(jwk.x),
        y: base64Url(jwk.y),
      },
      assuranceLevel: literal(value.assuranceLevel, "hardware_bound"),
      assuranceEvidence: {
        provider: literal(evidence.provider, "windows_tpm"),
        hardwareBacked: literal(evidence.hardwareBacked, true),
        platformDetail: text(evidence.platformDetail, 1_000),
      },
      createdAt: timestamp(value.createdAt),
    };
  }

  async sign(
    _dataRoot: string,
    keyId: string,
    challenge: string,
  ): Promise<PlatformSignature> {
    const value = record(await this.run("sign", { keyId, challenge }));
    return {
      keyId: literal(value.keyId, keyId),
      algorithm: literal(value.algorithm, "ES256"),
      signature: base64Url(value.signature, 2_000),
    };
  }

  async deleteKey(_dataRoot: string, keyId: string): Promise<void> {
    await this.run("delete-key", { keyId });
  }
}

async function runHelper(
  executable: string,
  operation: string,
  request: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(executable, [operation], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes <= 64 * 1024) stdout.push(chunk);
      else child.kill();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > 8 * 1024) child.kill();
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      rejectRun(new Error(`Windows hardware identity helper could not start (${error.code ?? "unknown"}).`));
    });
    child.once("close", (code) => {
      if (code !== 0 || stdoutBytes > 64 * 1024 || stderrBytes > 8 * 1024) {
        rejectRun(new Error(`Windows hardware identity helper failed (${code ?? "unknown"}).`));
        return;
      }
      try {
        resolveRun(JSON.parse(Buffer.concat(stdout).toString("utf8")));
      } catch {
        rejectRun(new Error("Windows hardware identity helper returned an invalid response."));
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Windows hardware identity helper returned an invalid object.");
  }
  return value as Record<string, unknown>;
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Windows hardware identity helper returned an invalid boolean.");
  return value;
}

function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.length || value.length > maximum) {
    throw new Error("Windows hardware identity helper returned invalid text.");
  }
  return value;
}

function literal<T extends string | boolean>(value: unknown, expected: T): T {
  if (value !== expected) throw new Error("Windows hardware identity helper returned an unexpected value.");
  return expected;
}

function enumeration<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new Error("Windows hardware identity helper returned an unexpected value.");
  }
  return value as T;
}

function ownedKeyId(value: unknown): string {
  const keyId = text(value, 100);
  if (!/^faultline-(device|developer|intake)-[a-f0-9]{32}$/.test(keyId)) {
    throw new Error("Windows hardware identity helper returned an invalid key handle.");
  }
  return keyId;
}

function base64Url(value: unknown, maximum = 100): string {
  const result = text(value, maximum);
  if (!/^[A-Za-z0-9_-]+$/.test(result)) {
    throw new Error("Windows hardware identity helper returned invalid base64url.");
  }
  return result;
}

function timestamp(value: unknown): string {
  const result = text(value, 100);
  if (!Number.isFinite(Date.parse(result))) {
    throw new Error("Windows hardware identity helper returned an invalid timestamp.");
  }
  return result;
}
