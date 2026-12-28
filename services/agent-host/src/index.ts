import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { BoundedDiagnosticLog } from "./diagnostic-log.js";

type AgentType = "monitor" | "developer";
interface CurrentRelease { schemaVersion: 1; version: string; directory: string; promotedAt: string }
interface PendingUpdate { schemaVersion: 1; agentType: AgentType; previousVersion: string; requestedVersion: string; candidateDirectory: string; healthTimeoutMs?: number; requestedAt: string }

const agentType = requiredChoice("FAULTLINE_AGENT_TYPE", ["monitor", "developer"] as const);
const installRoot = resolve(required("FAULTLINE_AGENT_INSTALL_ROOT"));
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? installRoot);
const fallbackEntrypoint = process.env.FAULTLINE_AGENT_ENTRYPOINT ? resolve(process.env.FAULTLINE_AGENT_ENTRYPOINT) : undefined;
const healthUrl = process.env.FAULTLINE_AGENT_HEALTH_URL ?? `http://127.0.0.1:${agentType === "monitor" ? 9682 : 9683}/health`;
const healthTimeoutMs = boundedNumber(process.env.FAULTLINE_UPDATE_HEALTH_TIMEOUT_MS, 60_000, 5_000, 300_000);
const restartDelayMs = boundedNumber(process.env.FAULTLINE_AGENT_RESTART_DELAY_MS, 2_000, 250, 60_000);
const diagnosticLog = new BoundedDiagnosticLog(
  resolve(projectRoot, agentType === "monitor" ? "intake.log" : "developer.log"),
);
let stopping = false;
let activeChild: ChildProcess | undefined;

process.once("SIGINT", () => stop());
process.once("SIGTERM", () => stop());
await mkdir(installRoot, { recursive: true });
diagnosticLog.write(
  "supervisor",
  `Starting the ${agentType} endpoint supervisor.`,
);

let current = await readJson<CurrentRelease>(resolve(installRoot, "current.json"));
if (current && !validCurrentRelease(current)) throw new Error("The active release metadata contains an invalid version or path.");
if (!current && !fallbackEntrypoint) throw new Error("No current release or FAULTLINE_AGENT_ENTRYPOINT is configured.");

while (!stopping) {
  const pendingPath = resolve(installRoot, "pending-update.json");
  const pendingCandidate = await readJson<PendingUpdate>(pendingPath);
  const pending = pendingCandidate && validPendingUpdate(pendingCandidate, current) ? pendingCandidate : undefined;
  if (pendingCandidate && !pending) {
    await rm(pendingPath, { force: true });
    await writeStatus(current?.version ?? "unknown", "failed", "Rejected invalid or path-escaping pending update metadata.");
  }
  const candidate = pending?.agentType === agentType && pending.requestedVersion !== current?.version ? pending : undefined;
  const version = candidate?.requestedVersion ?? current?.version ?? process.env.FAULTLINE_AGENT_VERSION ?? "0.1.0";
  const entrypoint = candidate ? resolve(candidate.candidateDirectory, "agent.js") : current ? resolve(current.directory, "agent.js") : fallbackEntrypoint!;

  if (candidate) await writeStatus(version, "installing", `Starting ${version} for its supervised health check.`);
  const run = startAgent(entrypoint, version);
  activeChild = run.child;

  if (candidate) {
    const healthy = await waitForHealth(run.child, boundedNumber(candidate.healthTimeoutMs?.toString(), healthTimeoutMs, 5_000, 300_000));
    if (healthy) {
      const supervisorUpdated = await promoteSupervisor(candidate.candidateDirectory);
      current = { schemaVersion: 1, version, directory: candidate.candidateDirectory, promotedAt: new Date().toISOString() };
      await atomicJson(resolve(installRoot, "current.json"), current);
      await rm(resolve(installRoot, "pending-update.json"), { force: true });
      await writeStatus(version, "healthy", `Version ${version} passed its supervised health check and was promoted.`);
      if (supervisorUpdated) {
        await terminate(run.child);
        activeChild = undefined;
        await run.exit;
        process.exitCode = 75;
        break;
      }
    } else {
      await terminate(run.child);
      await writeStatus(candidate.previousVersion, "rolled-back", `Version ${version} failed its supervised health check; restored ${candidate.previousVersion}.`);
      await rm(resolve(installRoot, "pending-update.json"), { force: true });
      if (current?.version !== candidate.previousVersion) {
        const previousDirectory = resolve(installRoot, "versions", candidate.previousVersion);
        current = { schemaVersion: 1, version: candidate.previousVersion, directory: previousDirectory, promotedAt: new Date().toISOString() };
        await atomicJson(resolve(installRoot, "current.json"), current);
      }
      await run.exit;
      continue;
    }
  }

  const exitCode = await run.exit;
  activeChild = undefined;
  if (stopping) break;
  if (exitCode !== 75) {
    diagnosticLog.write(
      "supervisor",
      `Agent ${version} exited unexpectedly with code ${exitCode ?? "signal"}; restarting.`,
    );
    await writeStatus(version, "failed", `Agent exited unexpectedly with code ${exitCode ?? "signal"}; restarting the active release.`);
    await delay(restartDelayMs);
  }
}
await diagnosticLog.flush();

function startAgent(entrypoint: string, version: string): { child: ChildProcess; exit: Promise<number | null> } {
  const child = spawn(process.execPath, [entrypoint], {
    cwd: projectRoot,
    env: {
      ...process.env,
      FAULTLINE_AGENT_INSTALL_ROOT: installRoot,
      FAULTLINE_AGENT_VERSION: version,
      FAULTLINE_PROJECT_ROOT: projectRoot,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", (chunk) => diagnosticLog.stream("stdout", chunk));
  child.stdout?.once("end", () => diagnosticLog.endStream("stdout"));
  child.stderr?.on("data", (chunk) => diagnosticLog.stream("stderr", chunk));
  child.stderr?.once("end", () => diagnosticLog.endStream("stderr"));
  const exit = new Promise<number | null>((resolvePromise) => {
    child.once("exit", (code) => resolvePromise(code));
    child.once("error", (error) => {
      diagnosticLog.write("supervisor", `Agent process error: ${error.message}`);
      resolvePromise(1);
    });
  });
  return { child, exit };
}

async function waitForHealth(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const internalToken = await readFile(resolve(projectRoot, "data/internal-token"), "utf8").then((value) => value.trim()).catch(() => undefined);
  while (!stopping && Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    try {
      const response = await fetch(healthUrl, {
        headers: internalToken ? { authorization: `Bearer ${internalToken}` } : undefined,
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const body = await response.json() as { service?: string };
        if (body.service === `${agentType}-agent`) return true;
      }
    } catch { /* The new process is still starting. */ }
    await delay(500);
  }
  return false;
}

async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise())),
    delay(5_000).then(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }),
  ]);
}

function stop(): void {
  if (stopping) return;
  stopping = true;
  if (activeChild) void terminate(activeChild);
}

async function writeStatus(version: string, state: "installing" | "healthy" | "rolled-back" | "failed", detail: string): Promise<void> {
  await atomicJson(resolve(installRoot, "update-status.json"), { schemaVersion: 1, version, state, detail, observedAt: new Date().toISOString() });
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; } catch { return undefined; }
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, path);
}

async function promoteSupervisor(candidateDirectory: string): Promise<boolean> {
  const candidate = resolve(candidateDirectory, "agent-host.js");
  assertContained(candidateDirectory, candidate);
  let content: Buffer;
  try { content = await readFile(candidate); } catch { return false; }
  const target = resolve(installRoot, "agent-host.js");
  const current = await readFile(target).catch(() => undefined);
  if (current?.equals(content)) return false;
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, target);
  return true;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function requiredChoice<const T extends readonly string[]>(name: string, values: T): T[number] {
  const value = required(name);
  if (!values.includes(value)) throw new Error(`${name} must be one of ${values.join(", ")}.`);
  return value as T[number];
}

function boundedNumber(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed) ? Math.max(minimum, Math.min(maximum, parsed)) : fallback;
}

function validCurrentRelease(value: CurrentRelease): boolean {
  return value.schemaVersion === 1
    && validVersion(value.version)
    && value.directory === resolve(installRoot, "versions", value.version)
    && contained(resolve(installRoot, "versions"), value.directory);
}

function validPendingUpdate(value: PendingUpdate, active: CurrentRelease | undefined): boolean {
  return value.schemaVersion === 1
    && value.agentType === agentType
    && validVersion(value.previousVersion)
    && validVersion(value.requestedVersion)
    && Boolean(active && active.version === value.previousVersion)
    && value.candidateDirectory === resolve(installRoot, "versions", value.requestedVersion)
    && contained(resolve(installRoot, "versions"), value.candidateDirectory)
    && (!value.healthTimeoutMs || Number.isInteger(value.healthTimeoutMs));
}

function validVersion(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value) && value !== "." && value !== "..";
}

function contained(root: string, target: string): boolean {
  const pathFromRoot = relative(resolve(root), resolve(target));
  return pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot);
}

function assertContained(root: string, target: string): void {
  if (!contained(root, target)) throw new Error("Agent supervisor update escaped the candidate release directory.");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}
