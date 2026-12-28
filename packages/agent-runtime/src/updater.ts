import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import * as tar from "tar";
import {
  AgentReleaseManifestSchema,
  CONTRACT_VERSION,
  releaseManifestPayload,
  redactCredentials,
  type AgentPlatform,
  type AgentReleaseManifest,
  type AgentType,
} from "@faultline/contracts";

export type UpdateResult =
  | { state: "current"; detail: string }
  | { state: "draining"; detail: string }
  | { state: "staged"; detail: string; version: string; restartRequired: true }
  | { state: "rolled-back"; detail: string; version: string }
  | { state: "failed"; detail: string };

export interface AgentUpdaterOptions {
  agentType: AgentType;
  platform: AgentPlatform;
  currentVersion: string;
  releaseEndpoint: string;
  pinnedPublicKey: string | JsonWebKey;
  installRoot: string;
  stagingDirectory: string;
  fetch?: typeof fetch;
  selfCheck?: (installedEntrypoint: string) => Promise<boolean>;
}

export interface PendingAgentUpdate {
  schemaVersion: 1;
  agentType: AgentType;
  previousVersion: string;
  requestedVersion: string;
  candidateDirectory: string;
  healthTimeoutMs: number;
  requestedAt: string;
}

export interface SupervisorUpdateStatus {
  schemaVersion: 1;
  version: string;
  state: "installing" | "healthy" | "rolled-back" | "failed";
  detail: string;
  observedAt: string;
}

export class AgentUpdater {
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: AgentUpdaterOptions) {
    this.fetcher = options.fetch ?? fetch;
  }

  async apply(requestedVersion: string, activeWork: number): Promise<UpdateResult> {
    if (requestedVersion === this.options.currentVersion) return { state: "current", detail: `Agent ${requestedVersion} is current.` };
    if (compareAgentVersions(requestedVersion, this.options.currentVersion) < 0) return { state: "failed", detail: "Downgrade policy rejected the requested older version." };
    if (activeWork > 0) return { state: "draining", detail: `Waiting for ${activeWork} active command(s) before updating.` };
    try {
      const manifest = await this.fetchManifest(requestedVersion);
      this.verifyManifest(manifest, requestedVersion);
      const artifact = await this.download(manifest.artifactUrl);
      if (digest(artifact) !== manifest.sha256) throw new Error("Downloaded artifact hash does not match the signed manifest.");

      const installRoot = resolve(this.options.installRoot);
      const versionsRoot = resolve(installRoot, "versions");
      const stage = resolve(this.options.stagingDirectory, `${manifest.agentType}-${manifest.version}-${randomUUID()}`);
      const archive = `${stage}.tgz`;
      await mkdir(dirname(stage), { recursive: true });
      await rm(stage, { recursive: true, force: true });
      await writeFile(archive, artifact, { mode: 0o600 });
      await mkdir(stage, { recursive: true });
      await tar.x({
        cwd: stage,
        file: archive,
        strict: true,
        preservePaths: false,
        filter: (entryPath, entry) => safeArchiveEntry(entryPath, "type" in entry ? String(entry.type) : "File"),
      });
      await rm(archive, { force: true });

      const entrypoint = resolve(stage, "agent.js");
      assertContained(stage, entrypoint);
      const entrypointStat = await stat(entrypoint);
      if (!entrypointStat.isFile()) throw new Error("Release archive does not contain an agent.js entrypoint.");
      if (process.platform !== "win32") await chmod(entrypoint, 0o755);
      const healthy = await (this.options.selfCheck ?? defaultSelfCheck)(entrypoint);
      if (!healthy) {
        await rm(stage, { recursive: true, force: true });
        return { state: "rolled-back", detail: `Version ${manifest.version} failed its pre-restart self-check; retained ${this.options.currentVersion}.`, version: this.options.currentVersion };
      }

      await mkdir(versionsRoot, { recursive: true });
      const targetDirectory = resolve(versionsRoot, manifest.version);
      assertContained(versionsRoot, targetDirectory);
      await rm(targetDirectory, { recursive: true, force: true });
      await rename(stage, targetDirectory);
      const pending: PendingAgentUpdate = {
        schemaVersion: 1,
        agentType: this.options.agentType,
        previousVersion: this.options.currentVersion,
        requestedVersion: manifest.version,
        candidateDirectory: targetDirectory,
        healthTimeoutMs: manifest.rollback.healthTimeoutSeconds * 1_000,
        requestedAt: new Date().toISOString(),
      };
      await atomicJsonWrite(resolve(installRoot, "pending-update.json"), pending);
      return {
        state: "staged",
        detail: `Version ${manifest.version} is signed, verified, and staged. The service supervisor will restart, health-check, and promote or roll it back.`,
        version: manifest.version,
        restartRequired: true,
      };
    } catch (error) {
      return { state: "failed", detail: safeUpdateError(error) };
    }
  }

  private async fetchManifest(version: string): Promise<AgentReleaseManifest> {
    const url = new URL(`${encodeURIComponent(version)}/manifest.json`, ensureTrailingSlash(this.options.releaseEndpoint));
    const response = await this.fetcher(url);
    if (!response.ok) throw new Error(`Release manifest request failed (${response.status}).`);
    return AgentReleaseManifestSchema.parse(await response.json());
  }

  private verifyManifest(manifest: AgentReleaseManifest, requestedVersion: string): void {
    if (manifest.version !== requestedVersion) throw new Error("Release manifest version does not match desired state.");
    if (manifest.agentType !== this.options.agentType) throw new Error("Release manifest targets a different agent type.");
    if (manifest.platform !== this.options.platform.os || manifest.architecture !== this.options.platform.architecture) throw new Error("Release manifest targets a different platform or architecture.");
    if (manifest.minimumBrokerContractVersion > CONTRACT_VERSION) throw new Error("Release requires a newer broker contract.");
    if (manifest.rollback.strategy !== "previous-installed") throw new Error("Release rollback policy is unsupported.");
    const key = typeof this.options.pinnedPublicKey === "string"
      ? createPublicKey(this.options.pinnedPublicKey)
      : createPublicKey({ key: this.options.pinnedPublicKey, format: "jwk" });
    if (!verify(null, Buffer.from(releaseManifestPayload(manifest)), key, Buffer.from(manifest.signature, "base64url"))) {
      throw new Error("Release manifest signature verification failed.");
    }
  }

  private async download(url: string): Promise<Uint8Array> {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(parsed.hostname)) throw new Error("Release artifacts require HTTPS.");
    const response = await this.fetcher(parsed, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Release artifact request failed (${response.status}).`);
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > 512 * 1024 * 1024) throw new Error("Release artifact exceeds the 512 MiB update limit.");
    const result = new Uint8Array(await response.arrayBuffer());
    if (result.byteLength > 512 * 1024 * 1024) throw new Error("Release artifact exceeds the 512 MiB update limit.");
    return result;
  }
}

export async function readSupervisorUpdateStatus(installRoot: string | undefined, currentVersion: string): Promise<SupervisorUpdateStatus | undefined> {
  if (!installRoot) return undefined;
  try {
    const parsed = JSON.parse(await readFile(resolve(installRoot, "update-status.json"), "utf8")) as Partial<SupervisorUpdateStatus>;
    if (parsed.schemaVersion !== 1 || parsed.version !== currentVersion || !parsed.observedAt || !parsed.detail
      || !["installing", "healthy", "rolled-back", "failed"].includes(String(parsed.state))) return undefined;
    return parsed as SupervisorUpdateStatus;
  } catch { return undefined; }
}

async function defaultSelfCheck(target: string): Promise<boolean> {
  try {
    const { execFile } = await import("node:child_process");
    await new Promise<void>((resolvePromise, reject) => {
      execFile(process.execPath, [target, "--self-check"], { windowsHide: true }, (error) => error ? reject(error) : resolvePromise());
    });
    return true;
  } catch { return false; }
}

function safeArchiveEntry(entryPath: string, type: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return false;
  if (normalized.split("/").some((part) => part === "..")) return false;
  return type === "File" || type === "Directory";
}

function assertContained(root: string, target: string): void {
  const pathFromRoot = relative(resolve(root), resolve(target));
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) throw new Error("Release path escaped the update root.");
}

async function atomicJsonWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

export function compareAgentVersions(left: string, right: string): number {
  const parse = (value: string) => {
    const normalized = value.trim().replace(/^v/i, "").split("+", 1)[0]!;
    const [core, prerelease] = normalized.split("-", 2);
    const numbers = core!.split(".").map((part) => /^\d+$/.test(part) ? Number(part) : undefined);
    if (numbers.some((part) => part === undefined)) return undefined;
    return { numbers: numbers as number[], prerelease: prerelease?.split(".") ?? [] };
  };
  const a = parse(left); const b = parse(right);
  if (!a || !b) return left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index]; const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x); const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x.localeCompare(y);
  }
  return 0;
}

function digest(content: Uint8Array): string { return createHash("sha256").update(content).digest("hex"); }
function ensureTrailingSlash(value: string): string { return value.endsWith("/") ? value : `${value}/`; }
function safeUpdateError(error: unknown): string { return error instanceof Error ? redactCredentials(error.message).slice(0, 2_000) : "Agent update failed."; }
