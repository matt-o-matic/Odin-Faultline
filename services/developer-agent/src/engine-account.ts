import { createHash } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface, type Interface as ReadLineInterface } from "node:readline";
import {
  redactCredentials,
  EngineAccountReportSchema,
  EngineAccountSchema,
  type EngineAccount,
  type EngineAccountReport,
  type EngineLimitSnapshot,
  type EngineInputModality,
} from "@faultline/contracts";
import {
  collectLimitWindows,
  parseLimitSnapshot,
} from "./codex-limit-parser.js";
import { developerSubprocessEnvironment } from "./developer-environment.js";
import { resolveCommandInvocation } from "./process.js";

export { collectLimitWindows, parseLimitSnapshot };

const faultlineVersion =
  process.env.FAULTLINE_AGENT_VERSION
  ?? process.env.npm_package_version
  ?? "0.1.0";

interface RpcResponse {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export interface AppServerAccountResult {
  account?: Record<string, unknown> | null;
  requiresOpenaiAuth?: boolean;
}

export interface CodexAppServerSnapshot {
  accountResult: AppServerAccountResult;
  limitsResult?: unknown;
  limitsFailure?: string;
}

export interface CodexLocalAuth {
  accessToken: string;
  accountId?: string;
  email?: string;
  plan?: string;
}

export interface CodexModelCapability {
  id: string;
  displayName?: string;
  description?: string;
  reasoningEfforts: string[];
  inputModalities: EngineInputModality[];
  hidden: boolean;
  upgradeModelId?: string;
}

export interface CodexAccountProbeDependencies {
  readAppServer?: () => Promise<CodexAppServerSnapshot>;
  refreshAuthentication?: () => Promise<void>;
  readLocalAuth?: () => Promise<CodexLocalAuth>;
  request?: typeof fetch;
  now?: () => string;
}

export const CODEX_USAGE_ENDPOINT =
  "https://chatgpt.com/backend-api/wham/usage";
export const DEFAULT_ENGINE_LIMIT_REFRESH_INTERVAL_MS = 5 * 60_000;

export function engineLimitRefreshInterval(
  value = process.env.ENGINE_LIMIT_REFRESH_INTERVAL_MS,
): number {
  if (!value?.trim()) return DEFAULT_ENGINE_LIMIT_REFRESH_INTERVAL_MS;
  const milliseconds = Number(value);
  return Number.isSafeInteger(milliseconds)
    && milliseconds >= 60_000
    && milliseconds <= 60 * 60_000
    ? milliseconds
    : DEFAULT_ENGINE_LIMIT_REFRESH_INTERVAL_MS;
}

export class EngineAccountMonitor {
  private readonly accounts = new Map<string, EngineAccount>();
  private current = unavailableAccount("Limit data has not been collected yet.");
  private refreshing?: Promise<EngineAccountReport>;
  private loaded = false;

  constructor(
    private readonly registryPath?: string,
    private readonly accountProbe: () => Promise<EngineAccount> = probeCodexAccount,
  ) {}

  report(): EngineAccountReport {
    return EngineAccountReportSchema.parse({
      adapterId: "codex",
      adapterLabel: "Codex",
      supportsLimitReporting: true,
      supportsAccountLinking: true,
      accounts: [...this.accounts.values()],
      observedAt: this.current.limits.collectedAt,
    });
  }

  refresh(): Promise<EngineAccountReport> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refreshNow().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async refreshNow(): Promise<EngineAccountReport> {
    await this.loadRegistry();
    let account: EngineAccount;
    try {
      account = await this.accountProbe();
    } catch (error) {
      account = unavailableAccount(
        safeFailure(
          error,
          "The engine account and limit probe failed.",
        ),
      );
    }
    const now = new Date().toISOString();
    for (const [id, existing] of this.accounts) {
      this.accounts.set(id, {
        ...existing,
        active: false,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: now,
          windows: [],
          reason: "This account is not currently active on the developer station.",
        },
      });
    }
    this.accounts.set(account.id, account);
    this.current = account;
    await this.saveRegistry();
    return this.report();
  }

  private async loadRegistry(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.registryPath) return;
    try {
      const values = JSON.parse(await readFile(this.registryPath, "utf8")) as unknown;
      if (!Array.isArray(values)) return;
      const now = new Date().toISOString();
      for (const value of values) {
        const parsed = EngineAccountSchema.safeParse(value);
        if (!parsed.success) continue;
        this.accounts.set(parsed.data.id, {
          ...parsed.data,
          active: false,
          limits: { availability: "unavailable", source: "unavailable", collectedAt: now, windows: [], reason: "This account is not currently active on the developer station." },
        });
      }
    } catch { /* A missing or damaged safe identity registry is rebuilt by the next auth probe. */ }
  }

  private async saveRegistry(): Promise<void> {
    if (!this.registryPath) return;
    const target = resolve(this.registryPath);
    const temporary = `${target}.${process.pid}.tmp`;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(temporary, `${JSON.stringify([...this.accounts.values()], null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
  }
}

export async function probeCodexAccount(
  dependencies: CodexAccountProbeDependencies = {},
): Promise<EngineAccount> {
  const now = dependencies.now ?? (() => new Date().toISOString());
  const appServerRead = dependencies.readAppServer ?? readFromAppServer;
  const authRefresh = dependencies.refreshAuthentication
    ?? refreshCodexAuthentication;
  const localAuthRead = dependencies.readLocalAuth ?? readCodexLocalAuth;
  const request = dependencies.request ?? fetch;
  let appServerFailure = "Codex app-server is unavailable.";
  let appServerAccount: Record<string, unknown> | undefined;
  let localAuth: CodexLocalAuth | undefined;
  try {
    const result = await appServerRead();
    appServerAccount = asRecord(result.accountResult.account);
    if (
      !appServerAccount
      && result.accountResult.requiresOpenaiAuth !== false
    ) {
      throw new Error("Codex has no active account.");
    }
    if (
      appServerAccount
      && stringField(appServerAccount, "type") !== "chatgpt"
    ) {
      throw new Error("The active Codex login is not a ChatGPT account.");
    }
    localAuth = await localAuthRead().catch(() => undefined);
    if (result.limitsResult !== undefined) {
      const limits = parseLimitSnapshot(
        result.limitsResult,
        "app-server",
        now(),
      );
      if (limits.availability === "available") {
        return engineAccount(appServerAccount, localAuth, limits, true);
      }
      appServerFailure = limits.reason
        ?? "Codex app-server returned no recognizable limit windows.";
    } else {
      appServerFailure = result.limitsFailure
        ?? "Codex app-server returned no limit snapshot.";
    }
  } catch (error) {
    appServerFailure = safeFailure(error, "Codex app-server is unavailable.");
  }

  // Codex, not Faultline, owns token refresh. An older app-server may support
  // account/read while lacking the rate-limit method, so ask it to refresh
  // before inspecting its persisted current credential for the fallback.
  try {
    await authRefresh();
  } catch {
    // A completely unavailable app-server does not prevent use of a still
    // valid persisted login. The backend response remains authoritative.
  }
  try {
    localAuth ??= await localAuthRead();
  } catch (error) {
    const fallbackFailure = safeFailure(error, "The local Codex authentication probe is unavailable.");
    if (appServerAccount) {
      return engineAccount(
        appServerAccount,
        undefined,
        unavailableLimits(
          now(),
          `${appServerFailure} ${fallbackFailure}`,
        ),
        true,
      );
    }
    return unavailableAccount(
      `${appServerFailure} ${fallbackFailure}`,
      now(),
    );
  }

  try {
    const response = await request(CODEX_USAGE_ENDPOINT, {
      headers: {
        authorization: `Bearer ${localAuth.accessToken}`,
        ...(localAuth.accountId
          ? { "chatgpt-account-id": localAuth.accountId }
          : {}),
        accept: "application/json",
        "user-agent": `faultline/${faultlineVersion}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Vendor usage endpoint returned HTTP ${response.status}.`);
    const payload = parseBoundedJson(
      await response.text(),
      "Codex usage response",
    );
    const limits = parseLimitSnapshot(payload, "vendor-endpoint", now());
    return engineAccount(
      appServerAccount,
      {
        ...localAuth,
        plan: localAuth.plan
          ?? stringField(asRecord(payload), "plan_type", "planType"),
      },
      limits,
      true,
    );
  } catch (error) {
    const fallbackFailure = safeFailure(error, "The local Codex usage fallback is unavailable.");
    return engineAccount(
      appServerAccount,
      localAuth,
      unavailableLimits(
        now(),
        `${appServerFailure} ${fallbackFailure}`,
      ),
      true,
    );
  }
}

export async function listCodexModels(): Promise<CodexModelCapability[]> {
  const invocation = resolveCommandInvocation("codex", ["app-server", "--stdio"]);
  const process = spawn(invocation.executable, invocation.args, {
    env: codexSubprocessEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const client = new JsonLineClient(process);
  try {
    await client.request(1, "initialize", {
      clientInfo: { name: "faultline", title: "Faultline developer station", version: faultlineVersion },
    });
    client.notify("initialized", {});
    return parseCodexModels(
      await client.request(2, "model/list", { limit: 100 }),
    );
  } finally {
    client.close();
  }
}

export async function refreshCodexAuthentication(): Promise<void> {
  const invocation = resolveCommandInvocation("codex", ["app-server", "--stdio"]);
  const process = spawn(invocation.executable, invocation.args, {
    env: codexSubprocessEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const client = new JsonLineClient(process);
  try {
    await client.request(1, "initialize", {
      clientInfo: { name: "faultline", title: "Faultline developer station", version: faultlineVersion },
    });
    client.notify("initialized", {});
    await client.request(2, "account/read", { refreshToken: true });
  } finally {
    client.close();
  }
}

/**
 * Keeps a lightweight app-server session open so current Codex versions can
 * push account and rate-limit changes. Periodic polling remains the fallback
 * for older versions and for a watcher that becomes unavailable.
 */
export async function watchCodexAccountUpdates(onChange: () => void): Promise<() => void> {
  const invocation = resolveCommandInvocation("codex", ["app-server", "--stdio"]);
  const process = spawn(invocation.executable, invocation.args, {
    env: codexSubprocessEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const client = new JsonLineClient(process);
  client.onNotification((method) => {
    if (isCodexAccountNotification(method)) onChange();
  });
  try {
    await client.request(1, "initialize", {
      clientInfo: { name: "faultline", title: "Faultline developer station", version: faultlineVersion },
    });
    client.notify("initialized", {});
    // These reads both validate that this installed version exposes the
    // required surface and establish an initial subscription context.
    await client.request(2, "account/read", { refreshToken: false });
    await client.request(3, "account/rateLimits/read");
    return () => client.close();
  } catch (error) {
    client.close();
    throw error;
  }
}

export function isCodexAccountNotification(method: unknown): boolean {
  return method === "account/rateLimits/updated"
    || method === "account/updated"
    || method === "account/login/completed";
}

let activeLogin: ChildProcessWithoutNullStreams | undefined;

export async function startCodexAccountLink(): Promise<{ started: boolean; instructions: string }> {
  if (activeLogin && activeLogin.exitCode === null) return { started: false, instructions: "A Codex device-login flow is already active on this station." };
  const invocation = resolveCommandInvocation("codex", ["login", "--device-auth"]);
  const process = spawn(invocation.executable, invocation.args, {
    env: codexSubprocessEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  activeLogin = process;
  process.stdin.end();
  let output = "";
  const append = (chunk: Buffer) => { output = `${output}${chunk.toString("utf8")}`.slice(-8_000); };
  process.stdout.on("data", append);
  process.stderr.on("data", append);
  process.once("error", () => { if (activeLogin === process) activeLogin = undefined; });
  process.once("exit", () => { if (activeLogin === process) activeLogin = undefined; });
  const timeout = setTimeout(() => { if (process.exitCode === null) process.kill(); }, 10 * 60_000);
  timeout.unref();
  await Promise.race([
    new Promise<void>((resolveOutput) => {
      const check = setInterval(() => {
        if (/https:\/\//i.test(output) || process.exitCode !== null) { clearInterval(check); resolveOutput(); }
      }, 100);
      setTimeout(() => { clearInterval(check); resolveOutput(); }, 3_000).unref();
    }),
    new Promise<void>((resolveOutput) => setTimeout(resolveOutput, 3_000)),
  ]);
  return { started: process.exitCode === null, instructions: loginInstructions(output) };
}

export function loginInstructions(output: string): string {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, " ").replace(/\s+/g, " ").trim();
  const url = plain.match(/https:\/\/[^\s]+/i)?.[0]?.replace(/[),.;]+$/, "");
  const code = plain.match(/(?:code|enter)\s*[: ]\s*([A-Z0-9-]{6,16})/i)?.[1];
  if (url && code) return `Open ${url} and enter code ${code}. Faultline never receives the resulting credential.`;
  if (url) return `Open ${url} to complete Codex login. Faultline never receives the resulting credential.`;
  return process.platform === "win32"
    ? "Codex device login started in the background. Complete the browser prompt opened by Codex on this station."
    : "Codex device login started on this station; complete its local browser or device-code prompt.";
}

export async function readFromAppServer(): Promise<CodexAppServerSnapshot> {
  const invocation = resolveCommandInvocation("codex", ["app-server", "--stdio"]);
  const process = spawn(invocation.executable, invocation.args, {
    env: codexSubprocessEnvironment(),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const client = new JsonLineClient(process);
  try {
    await client.request(1, "initialize", {
      clientInfo: { name: "faultline", title: "Faultline developer station", version: faultlineVersion },
    });
    client.notify("initialized", {});
    const accountResult = asRecord(await client.request(2, "account/read", { refreshToken: false })) as AppServerAccountResult;
    if (!accountResult.account && accountResult.requiresOpenaiAuth !== false) throw new Error("Codex has no active account.");
    try {
      const limitsResult = await client.request(3, "account/rateLimits/read");
      return { accountResult, limitsResult };
    } catch (error) {
      return {
        accountResult,
        limitsFailure: safeFailure(
          error,
          "This Codex app-server version did not expose rate limits.",
        ),
      };
    }
  } finally {
    client.close();
  }
}

export class JsonLineClient {
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  private readonly notificationListeners = new Set<(method: string, params: unknown) => void>();
  private readonly failureListeners = new Set<(error: Error) => void>();
  private readonly lines: ReadLineInterface;
  private failure?: Error;

  constructor(private readonly process: ChildProcessWithoutNullStreams) {
    this.lines = createInterface({ input: process.stdout });
    process.stderr.resume();
    this.lines.on("line", (line) => this.onLine(line));
    process.once("error", (error) => this.fail(error));
    process.once("exit", (code) => {
      if (code !== null && code !== 0) this.fail(new Error(`Codex app-server exited with code ${code}.`));
    });
  }

  request(id: number, method: string, params?: unknown): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server ${method} timed out.`));
      }, 12_000);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.write({ id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onFailure(listener: (error: Error) => void): () => void {
    if (this.failure) {
      listener(this.failure);
      return () => undefined;
    }
    this.failureListeners.add(listener);
    return () => this.failureListeners.delete(listener);
  }

  close(): void {
    this.lines.close();
    this.process.stdin.end();
    this.process.kill();
    this.fail(new Error("Codex app-server connection closed."));
  }

  private write(message: unknown): void {
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    if (Buffer.byteLength(line, "utf8") > 1024 * 1024) {
      this.fail(new Error("Codex app-server returned an oversized response."));
      return;
    }
    let message: RpcResponse;
    try {
      message = JSON.parse(line) as RpcResponse;
    } catch {
      this.fail(new Error("Codex app-server returned malformed JSON."));
      return;
    }
    if (typeof message.id !== "number") {
      if (typeof message.method === "string") {
        for (const listener of this.notificationListeners) listener(message.method, message.params);
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const detail = typeof message.error.message === "string"
        ? redactCredentials(message.error.message)
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 2_000)
        : "";
      pending.reject(new Error(
        `Codex app-server rejected the request (${
          message.error.code ?? "unknown"
        })${detail ? `: ${detail}` : "."}`,
      ));
    } else pending.resolve(message.result);
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const listener of this.failureListeners) listener(error);
    this.failureListeners.clear();
  }
}

export async function readCodexLocalAuth(): Promise<CodexLocalAuth> {
  const codexHome = codexHomePath();
  const handle = await open(join(codexHome, "auth.json"), "r");
  let serialized: string;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 1024 * 1024) {
      throw new Error("Codex local authentication file is not a bounded regular file.");
    }
    serialized = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const raw = asRecord(parseBoundedJson(
    serialized,
    "Codex local authentication",
  ));
  if (!raw) throw new Error("Codex local authentication is malformed.");
  const tokens = asRecord(raw.tokens) ?? raw;
  const accessToken = boundedStringField(
    tokens,
    128 * 1024,
    "access_token",
    "accessToken",
  );
  if (!accessToken) throw new Error("Codex local authentication does not contain an access token.");
  const claims = decodeJwt(
    boundedStringField(tokens, 256 * 1024, "id_token", "idToken"),
  ) ?? decodeJwt(accessToken);
  return {
    accessToken,
    accountId: boundedStringField(
      tokens,
      240,
      "account_id",
      "accountId",
    ) ?? boundedStringField(claims, 240, "account_id", "accountId"),
    email: boundedStringField(claims, 320, "email"),
    plan: boundedStringField(claims, 120, "plan_type", "planType"),
  };
}

export function parseCodexModels(value: unknown): CodexModelCapability[] {
  const result = asRecord(value);
  const values = Array.isArray(result?.data)
    ? result.data
    : Array.isArray(result?.models)
      ? result.models
      : [];
  return values.slice(0, 500).flatMap((value) => {
    const model = asRecord(value);
    const id = stringField(model, "id", "model", "slug");
    if (!id || id.length > 160) return [];
    const efforts = field(
      model,
      "supportedReasoningEfforts",
      "supported_reasoning_efforts",
    );
    const modalities = field(
      model,
      "inputModalities",
      "input_modalities",
    );
    const inputModalities = Array.isArray(modalities)
      ? [...new Set(modalities.filter(
          (entry): entry is EngineInputModality =>
            entry === "text" || entry === "image",
        ))]
      : ["text" as const];
    const upgradeModelId = boundedStringField(model, 160, "upgrade");
    return [{
      id,
      displayName: boundedStringField(
        model,
        240,
        "displayName",
        "display_name",
      ),
      description: boundedStringField(model, 1_000, "description"),
      reasoningEfforts: Array.isArray(efforts)
        ? efforts.slice(0, 20).flatMap((entry) => {
          const effort = typeof entry === "string"
            ? entry.trim()
            : stringField(
                asRecord(entry),
                "reasoningEffort",
                "reasoning_effort",
              );
          return effort && effort.length <= 80 ? [effort] : [];
        })
        : [],
      inputModalities: inputModalities.length
        ? inputModalities
        : ["text"],
      hidden: booleanField(model, "hidden") ?? false,
      ...(upgradeModelId ? { upgradeModelId } : {}),
    }];
  });
}

function engineAccount(
  appServerAccount: Record<string, unknown> | undefined,
  auth: CodexLocalAuth | undefined,
  limits: EngineLimitSnapshot,
  authenticated: boolean,
): EngineAccount {
  const email = safeEmail(auth?.email)
    ?? safeEmail(stringField(appServerAccount, "email"));
  const identity = accountIdentity({
    accountId: auth?.accountId,
    email,
    type: stringField(appServerAccount, "type"),
  });
  return EngineAccountSchema.parse({
    id: identity.id,
    provider: "codex",
    label: identity.email ?? "Codex ChatGPT account",
    email: identity.email,
    plan: boundedValue(auth?.plan, 120)
      ?? boundedStringField(
        appServerAccount,
        120,
        "planType",
        "plan_type",
      ),
    active: true,
    authenticated,
    limits,
  });
}

function unavailableLimits(
  collectedAt: string,
  reason: string,
): EngineLimitSnapshot {
  return {
    availability: "unavailable",
    source: "unavailable",
    collectedAt,
    windows: [],
    reason: redactCredentials(reason).replace(/\s+/g, " ").trim().slice(0, 1_000),
  };
}

function unavailableAccount(
  reason: string,
  collectedAt = new Date().toISOString(),
): EngineAccount {
  return {
    id: "codex_unavailable",
    provider: "codex",
    label: "Codex account",
    active: true,
    authenticated: false,
    limits: unavailableLimits(collectedAt, reason),
  };
}

function accountIdentity(account: Record<string, unknown> | undefined): { id: string; email?: string } {
  const email = stringField(account, "email");
  const accountId = stringField(account, "accountId", "account_id", "id");
  // Preserve the original email-derived opaque identifier so an upgrade
  // cannot invalidate a broker-selected account reference. The provider
  // account id is the fallback for identities that do not expose an email.
  const raw = email?.toLowerCase()
    ?? accountId
    ?? stringField(account, "type")
    ?? "unknown";
  return { id: `codex_${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`, email };
}

function decodeJwt(value: string | undefined): Record<string, unknown> | undefined {
  if (!value || value.length > 256 * 1024) return undefined;
  try {
    const payload = value.split(".")[1];
    if (!payload || payload.length > 128 * 1024) return undefined;
    return asRecord(parseBoundedJson(
      Buffer.from(payload, "base64url").toString("utf8"),
      "Codex identity claims",
    ));
  } catch {
    return undefined;
  }
}

export function codexSubprocessEnvironment(): Record<string, string> {
  const inherited = process.platform === "win32"
    ? Object.fromEntries([
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "WINDIR",
        "TEMP",
        "TMP",
        "PROGRAMDATA",
        "COMSPEC",
      ].flatMap((name) =>
        process.env[name] ? [[name, process.env[name]!]] : []))
    : developerSubprocessEnvironment();
  for (const name of ["CODEX_CA_CERTIFICATE", "SSL_CERT_FILE"]) {
    if (process.env[name]) inherited[name] = process.env[name]!;
  }
  return {
    ...inherited,
    CODEX_HOME: codexHomePath(),
  };
}

function codexHomePath(): string {
  return resolve(
    process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
  );
}

function parseBoundedJson(value: string, label: string): unknown {
  if (Buffer.byteLength(value, "utf8") > 1024 * 1024) {
    throw new Error(`${label} exceeded the one-megabyte safety limit.`);
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`${label} was not valid JSON.`);
  }
}

function safeFailure(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  if (/HTTP \d{3}|timed out|exited with code|no active account|not a ChatGPT account|does not contain an access token/i.test(error.message)) return redactCredentials(error.message).slice(0, 1_000);
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `${fallback} (${code})` : fallback;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function field(record: Record<string, unknown> | undefined, ...keys: string[]): unknown {
  for (const key of keys) if (record && key in record) return record[key];
  return undefined;
}

function stringField(record: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  const value = field(record, ...keys);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanField(
  record: Record<string, unknown> | undefined,
  ...keys: string[]
): boolean | undefined {
  const value = field(record, ...keys);
  return typeof value === "boolean" ? value : undefined;
}

function boundedStringField(
  record: Record<string, unknown> | undefined,
  maximum: number,
  ...keys: string[]
): string | undefined {
  const value = stringField(record, ...keys);
  return value && value.length <= maximum ? value : undefined;
}

function boundedValue(
  value: string | undefined,
  maximum: number,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= maximum ? trimmed : undefined;
}

function safeEmail(value: string | undefined): string | undefined {
  const parsed = EngineAccountSchema.shape.email.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
