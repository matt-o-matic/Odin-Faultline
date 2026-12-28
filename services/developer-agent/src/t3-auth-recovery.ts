import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  constants, createDecipheriv, generateKeyPair, privateDecrypt, randomUUID,
  type KeyObject,
} from "node:crypto";
import { lstat, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { T3_AUTH_RECOVERY_FAILURE_MESSAGES, type T3AuthRecoveryFailureCode } from "@faultline/contracts";
import { developerSubprocessEnvironment } from "./developer-environment.js";
import { HttpT3Transport } from "./t3-client.js";

const sessionLifetimeMs = 5 * 60_000;
const maximumTokenBytes = 4096;
const generateKeys = promisify(generateKeyPair);

export class T3RecoveryError extends Error {
  constructor(readonly reasonCode: T3AuthRecoveryFailureCode) {
    super(T3_AUTH_RECOVERY_FAILURE_MESSAGES[reasonCode]);
    this.name = "T3RecoveryError";
  }
}

export async function resolveT3AuthRecoveryBaseDir(
  endpoint: string,
  configured?: string,
  defaultBaseDir = join(homedir(), ".t3"),
): Promise<string | undefined> {
  if (configured) return isAbsolute(configured) ? configured : undefined;
  const runtimePath = join(defaultBaseDir, "userdata", "server-runtime.json");
  try {
    const file = await open(runtimePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const metadata = await file.stat();
      if (!metadata.isFile() || metadata.size > 4096) return undefined;
      const contents = Buffer.alloc(4097);
      const { bytesRead } = await file.read(contents, 0, contents.length, 0);
      if (bytesRead > 4096) return undefined;
      const value = JSON.parse(contents.subarray(0, bytesRead).toString("utf8")) as Record<string, unknown>;
      const expected = new URL(endpoint);
      if (!value || value.version !== 1 || typeof value.origin !== "string"
        || !Number.isInteger(value.pid) || Number(value.pid) <= 0
        || expected.href !== `${expected.origin}/`
        || value.origin !== expected.origin
        || !["127.0.0.1", "localhost", "[::1]"].includes(expected.hostname)) return undefined;
      process.kill(Number(value.pid), 0);
      return defaultBaseDir;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export interface T3ManualAuthSession {
  sessionId: string;
  expiresAt: string;
  publicKeyJwk: { kty: "RSA"; n: string; e: string; alg: "RSA-OAEP-256"; ext: true; key_ops: ["wrapKey"] };
}

export interface T3EncryptedAuthToken {
  sessionId: string;
  wrappedKey: string;
  iv: string;
  ciphertext: string;
}

export interface T3AuthRecoveryOptions {
  endpoint: string;
  accessTokenFile: string;
  baseDir?: string;
  verifyToken?: (token: string) => Promise<void>;
  runCommand?: (argv: readonly string[]) => Promise<string>;
  now?: () => number;
}

export class T3AuthRecovery {
  private session?: {
    agentId: string;
    sessionId: string;
    expiresAt: number;
    privateKey: KeyObject;
    timer: NodeJS.Timeout;
  };
  private busy = false;
  private preparing = false;
  private generation = 0;
  private readonly verifyToken: (token: string) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: T3AuthRecoveryOptions) {
    const transport = new HttpT3Transport({ endpoint: options.endpoint });
    this.verifyToken = options.verifyToken ?? ((token) => transport.verifyAccessToken(token));
    this.now = options.now ?? Date.now;
  }

  get automaticUnavailableReason(): string | undefined {
    const reasonCode = this.automaticUnavailableCode;
    return reasonCode ? T3_AUTH_RECOVERY_FAILURE_MESSAGES[reasonCode] : undefined;
  }

  private get automaticUnavailableCode(): T3AuthRecoveryFailureCode | undefined {
    const endpoint = new URL(this.options.endpoint);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
      || !["http:", "https:"].includes(endpoint.protocol)
      || endpoint.username || endpoint.password) {
      return "automatic_requires_local";
    }
    if (!this.options.baseDir || !isAbsolute(this.options.baseDir)) {
      return "automatic_requires_base_dir";
    }
    if (process.platform === "win32" && !this.options.runCommand) {
      return "automatic_unsupported";
    }
    return undefined;
  }

  async beginManualSession(agentId: string): Promise<T3ManualAuthSession> {
    if (this.preparing || this.busy) throw new T3RecoveryError("busy");
    if (!agentId || agentId.length > 256) throw new T3RecoveryError("device_not_ready");
    this.preparing = true;
    this.clearSession();
    const generation = this.generation;
    try {
      const { publicKey, privateKey } = await generateKeys("rsa", { modulusLength: 2048 });
      if (this.generation !== generation) throw new T3RecoveryError("cancelled");
      const sessionId = randomUUID();
      const expiresAt = this.now() + sessionLifetimeMs;
      const timer = setTimeout(() => this.clearSession(), sessionLifetimeMs);
      timer.unref();
      this.session = { agentId, sessionId, expiresAt, privateKey, timer };
      const jwk = publicKey.export({ format: "jwk" });
      return {
        sessionId, expiresAt: new Date(expiresAt).toISOString(),
        publicKeyJwk: { kty: "RSA", n: jwk.n!, e: jwk.e!, alg: "RSA-OAEP-256", ext: true, key_ops: ["wrapKey"] },
      };
    } finally {
      this.preparing = false;
    }
  }

  async submitManualToken(agentId: string, payload: T3EncryptedAuthToken): Promise<void> {
    if (this.busy || this.preparing) throw new T3RecoveryError("busy");
    const session = this.session;
    if (!session || session.agentId !== agentId || session.sessionId !== payload.sessionId) {
      throw new T3RecoveryError("session_invalid");
    }
    this.clearSession();
    if (session.expiresAt <= this.now()) {
      throw new T3RecoveryError("session_expired");
    }
    this.busy = true;
    let key: Buffer | undefined;
    let plaintext: Buffer | undefined;
    try {
      try {
        const wrappedKey = decode(payload.wrappedKey, 256, 256);
        const iv = decode(payload.iv, 12, 12);
        const ciphertext = decode(payload.ciphertext, 17, maximumTokenBytes + 16);
        key = privateDecrypt({
          key: session.privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        }, wrappedKey);
        if (key.length !== 32) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(`faultline:t3-auth:${agentId}:${session.sessionId}`, "utf8"));
        decipher.setAuthTag(ciphertext.subarray(-16));
        plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
      } catch {
        throw new T3RecoveryError("encrypted_token_invalid");
      }
      await this.verifyAndSave(plaintext.toString("utf8"));
    } finally {
      key?.fill(0);
      plaintext?.fill(0);
      this.busy = false;
    }
  }

  async reconnectAutomatically(): Promise<void> {
    if (this.busy || this.preparing) throw new T3RecoveryError("busy");
    const unavailable = this.automaticUnavailableCode;
    if (unavailable) throw new T3RecoveryError(unavailable);
    this.busy = true;
    this.clearSession();
    try {
      let token: string;
      try {
        token = await (this.options.runCommand ?? runT3AuthCommand)([
          "--offline", "--yes", "--package=t3@0.0.38", "t3",
          "auth", "session", "issue", "--base-dir", this.options.baseDir!, "--token-only",
        ]);
      } catch {
        throw new T3RecoveryError("issuance_failed");
      }
      await this.verifyAndSave(token);
    } finally {
      this.busy = false;
    }
  }

  dispose(): void {
    this.generation += 1;
    this.clearSession();
  }

  private clearSession(): void {
    if (this.session) clearTimeout(this.session.timer);
    this.session = undefined;
  }

  private async verifyAndSave(value: string): Promise<void> {
    const token = value.trim();
    if (!token || Buffer.byteLength(value) > maximumTokenBytes || /[^\x21-\x7e]/u.test(token)) {
      throw new T3RecoveryError("token_invalid");
    }
    try {
      await this.verifyToken(token);
    } catch {
      throw new T3RecoveryError("token_rejected");
    }
    const target = this.options.accessTokenFile;
    const temporary = join(dirname(target), `.faultline-t3-auth-${randomUUID()}`);
    try {
      if (!isAbsolute(target)) throw new Error();
      const metadata = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (metadata && !metadata.isFile()) throw new Error();
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(`${token}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, target);
    } catch {
      throw new T3RecoveryError("credential_save_failed");
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
}

function decode(value: string, minimum: number, maximum: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(maximum * 4 / 3)
    || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error();
  const result = Buffer.from(value, "base64url");
  if (result.length < minimum || result.length > maximum
    || result.toString("base64url") !== value) throw new Error();
  return result;
}

export async function runT3AuthCommand(
  argv: readonly string[],
  options: {
    launch?: (command: string, argv: string[], options: SpawnOptions) => ChildProcess;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = (options.launch ?? spawn)("npx", [...argv], {
      cwd: homedir(),
      env: {
        ...developerSubprocessEnvironment(), HOME: homedir(),
        npm_config_offline: "true", npm_config_yes: "true", NO_COLOR: "1",
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let bytes = 0;
    let failed = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
    };
    const stop = () => {
      failed = true;
      terminate("SIGTERM");
      forceTimer ??= setTimeout(() => terminate("SIGKILL"), 500);
    };
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(stop, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maximumTokenBytes) stop();
      else output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maximumTokenBytes) stop();
    });
    child.once("error", () => { failed = true; });
    child.once("exit", () => {
      terminate("SIGTERM");
      forceTimer ??= setTimeout(() => terminate("SIGKILL"), 500);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      terminate("SIGKILL");
      if (failed || code !== 0) reject(new Error("T3 credential issuance failed."));
      else resolve(output);
    });
  });
}
