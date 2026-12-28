import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  RepositoryConfigurationSchema,
  type MonitorSourceAdapter,
  type MonitorSourceDefinition,
  type ObservedError,
  type RepositoryConfiguration,
  type RepositoryRef,
  type SourceHealth,
} from "@faultline/contracts";
import {
  LogTailer,
  type LogTailTarget,
} from "./log-tailer.js";
import { parseLogLine } from "./parser.js";

type Pm2Source = Extract<
  MonitorSourceDefinition,
  { adapterId: "pm2" }
>;

interface Pm2Process {
  name: string;
  status?: string;
}

export interface Pm2MonitorOptions {
  pm2Home?: string;
  pollIntervalMs?: number;
  discoveryIntervalMs?: number;
  maxReadBytes?: number;
  maxLineBytes?: number;
}

export class Pm2MonitorSource implements MonitorSourceAdapter {
  readonly adapterIds = new Set<MonitorSourceDefinition["adapterId"]>(["pm2"]);
  readonly shape = "push-tail" as const;
  private readonly pm2Home: string;
  private readonly logDirectory: string;
  private readonly defaultPollIntervalMs: number;
  private pollIntervalMs: number;
  private readonly discoveryIntervalMs: number;
  private readonly tailer: LogTailer;
  private readonly definitions = new Map<string, Pm2Source>();
  private readonly processRepositories = new Map<string, RepositoryRef>();
  private readonly logRepositories = new Map<string, RepositoryRef>();
  private readonly ambiguousLogPaths = new Set<string>();
  private readonly processMetadata = new Map<string, Pm2Process>();
  private readonly configurationFailures = new Map<string, string>();
  private readonly claimFailures = new Map<string, string>();
  private pollTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private refreshInFlight?: Promise<void>;
  private running = false;
  private pm2Available = true;
  private discoveryFailure?: string;
  private pollFailure?: string;

  constructor(
    delivery: (
      error: ObservedError,
      deliveryId?: string,
    ) => Promise<void>,
    cursorPath: string,
    options: Pm2MonitorOptions = {},
  ) {
    this.pm2Home = resolve(options.pm2Home ?? process.env.PM2_HOME?.trim() ?? join(homedir(), ".pm2"));
    this.logDirectory = join(this.pm2Home, "logs");
    this.defaultPollIntervalMs = boundedInterval(
      options.pollIntervalMs,
      Number(process.env.FAULTLINE_PM2_POLL_INTERVAL_MS),
      1_000,
      100,
    );
    this.pollIntervalMs = this.defaultPollIntervalMs;
    this.discoveryIntervalMs = boundedInterval(
      options.discoveryIntervalMs,
      Number(process.env.FAULTLINE_PM2_DISCOVERY_INTERVAL_MS),
      30_000,
      1_000,
    );
    this.tailer = new LogTailer(
      cursorPath,
      async (line, target, deliveryId) => {
        const parsed = parseLogLine(line, {
          source: "pm2",
          service: target.service,
          environment: target.environment,
          repository: target.repository,
        });
        if (parsed) await delivery(parsed, deliveryId);
      },
      {
        maxReadBytes: options.maxReadBytes,
        maxLineBytes: options.maxLineBytes,
      },
    );
  }

  configure(input: RepositoryConfiguration): void {
    const configuration = RepositoryConfigurationSchema.parse(input);
    this.definitions.clear();
    for (const definition of configuration.monitorSources) {
      if (definition.adapterId === "pm2") {
        this.definitions.set(definition.id, definition);
      }
    }
    this.pollIntervalMs = [...this.definitions.values()]
      .filter((definition) => definition.enabled && definition.pollIntervalSeconds)
      .map((definition) => definition.pollIntervalSeconds! * 1_000)
      .sort((a, b) => a - b)[0] ?? this.defaultPollIntervalMs;
    this.processRepositories.clear();
    this.logRepositories.clear();
    this.ambiguousLogPaths.clear();
    this.configurationFailures.clear();
    this.claimFailures.clear();
    for (const policy of [...configuration.repositories].sort((a, b) =>
      a.slug.localeCompare(b.slug))) {
      for (const processName of policy.associations.processes) {
        const existing = this.processRepositories.get(processName);
        if (existing && existing.slug !== policy.slug) {
          for (const source of this.definitions.values()) {
            if (
              !source.repositorySlug
              && (
                !source.processNames.length
                || source.processNames.includes(processName)
              )
            ) {
              this.configurationFailures.set(
                source.id,
                `PM2 process ${processName} is associated with more than one repository.`,
              );
            }
          }
          continue;
        }
        this.processRepositories.set(processName, {
          slug: policy.slug,
          defaultBranch: policy.defaultBranch,
        });
      }
      for (const path of policy.associations.logPaths) {
        const normalized = normalizePath(path);
        const existing = this.logRepositories.get(normalized);
        if (existing && existing.slug !== policy.slug) {
          this.logRepositories.delete(normalized);
          this.ambiguousLogPaths.add(normalized);
          continue;
        }
        if (!this.ambiguousLogPaths.has(normalized)) {
          this.logRepositories.set(normalized, {
            slug: policy.slug,
            defaultBranch: policy.defaultBranch,
          });
        }
      }
    }
    this.tailer.retainSourceIds(new Set(this.definitions.keys()));
    if (this.running) {
      this.schedulePollTimer();
      void this.refresh();
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    try {
      await this.tailer.initialize();
    } catch (error) {
      this.pollFailure = safeRuntimeFailure(error);
    }
    this.running = true;
    await this.refresh();
    this.schedulePollTimer();
    this.discoveryTimer = setInterval(
      () => void this.refresh(),
      this.discoveryIntervalMs,
    );
    this.discoveryTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.pollTimer = undefined;
    this.discoveryTimer = undefined;
    this.running = false;
    await this.tailer.flush();
  }

  async refresh(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const operation = this.discoverSafely();
    this.refreshInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.refreshInFlight === operation) this.refreshInFlight = undefined;
    }
  }

  setPaused(paused: boolean, sourceId: string): boolean {
    if (!this.definitions.has(sourceId)) return false;
    this.tailer.setPaused(sourceId, paused);
    return true;
  }

  healthList(): SourceHealth[] {
    return [...this.definitions.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((definition) => {
        const stats = this.tailer.stats(definition.id);
        const failure = this.configurationFailures.get(definition.id)
          ?? this.claimFailures.get(definition.id)
          ?? this.discoveryFailure
          ?? this.pollFailure
          ?? stats.failure;
        const processes = [...this.processMetadata.values()].filter((process) =>
          matchesProcess(definition, process.name));
        const onlineProcesses = processes.filter((process) =>
          process.status === "online");
        const status = !definition.enabled
          ? "disabled"
          : this.tailer.isPaused(definition.id)
            ? "paused"
            : failure
              ? "offline"
              : stats.watched
                ? "online"
                : "idle";
        const detail = !definition.enabled
          ? "Disabled by desired state"
          : this.tailer.isPaused(definition.id)
            ? "Paused by broker command"
            : failure
              ?? (!this.pm2Available
                ? "PM2 log directory was not found on this endpoint."
                : `${stats.watched} PM2 log file${stats.watched === 1 ? "" : "s"} watched · ${processes.length} matching process${processes.length === 1 ? "" : "es"}${processes.length ? ` · ${onlineProcesses.length} online` : ""}`);
        return {
          id: definition.id,
          label: definition.label,
          status,
          detail,
          lastActivityAt: stats.lastActivityAt,
        };
      });
  }

  activeOperations(): number {
    return this.tailer.activeOperations() + (this.refreshInFlight ? 1 : 0);
  }

  async pollOnce(): Promise<void> {
    await this.poll();
  }

  private async discover(): Promise<void> {
    this.claimFailures.clear();
    const enabled = [...this.definitions.values()].filter(
      (definition) => definition.enabled
        && !this.configurationFailures.has(definition.id),
    );
    if (!enabled.length) {
      this.pm2Available = true;
      this.discoveryFailure = undefined;
      this.processMetadata.clear();
      await this.tailer.reconcile([]);
      return;
    }

    try {
      const [entries, processes] = await Promise.all([
        readdir(this.logDirectory, { withFileTypes: true }),
        readProcessMetadata(this.pm2Home),
      ]);
      this.pm2Available = true;
      this.discoveryFailure = undefined;
      this.processMetadata.clear();
      for (const process of processes) {
        this.processMetadata.set(process.name, process);
      }
      const logs = entries
        .filter((entry) => entry.isFile())
        .map((entry) => ({
          name: entry.name,
          processName: processNameFromLog(entry.name),
        }))
        .filter((entry): entry is { name: string; processName: string } =>
          Boolean(entry.processName));
      await this.tailer.reconcile(resolveTargets(
        enabled,
        logs,
        this.logDirectory,
        this.processRepositories,
        this.logRepositories,
        this.ambiguousLogPaths,
        this.claimFailures,
      ));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.pm2Available = false;
        this.discoveryFailure = undefined;
        this.processMetadata.clear();
        await this.tailer.reconcile([]);
        return;
      }
      this.discoveryFailure = safeDiscoveryFailure(error);
      await this.tailer.reconcile([]);
    }
  }

  private async discoverSafely(): Promise<void> {
    try {
      await this.discover();
    } catch (error) {
      this.discoveryFailure = safeDiscoveryFailure(error);
    }
  }

  private async poll(): Promise<void> {
    try {
      await this.tailer.pollOnce();
      this.pollFailure = undefined;
    } catch (error) {
      this.pollFailure = safeRuntimeFailure(error);
    }
  }

  private schedulePollTimer(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(
      () => void this.poll(),
      this.pollIntervalMs,
    );
    this.pollTimer.unref();
  }
}

function resolveTargets(
  definitions: Pm2Source[],
  logs: Array<{ name: string; processName: string }>,
  logDirectory: string,
  processRepositories: Map<string, RepositoryRef>,
  logRepositories: Map<string, RepositoryRef>,
  ambiguousLogPaths: Set<string>,
  failures: Map<string, string>,
): LogTailTarget[] {
  const targets = new Map<string, LogTailTarget>();
  const claims = new Map<string, string>();
  for (const definition of [...definitions].sort((a, b) =>
    a.id.localeCompare(b.id))) {
    for (const log of logs) {
      if (!matchesProcess(definition, log.processName)) continue;
      if (
        isFaultlineProcess(log.processName)
        && !definition.processNames.includes(log.processName)
      ) {
        continue;
      }
      const path = join(logDirectory, log.name);
      const normalized = normalizePath(path);
      if (!definition.repositorySlug && ambiguousLogPaths.has(normalized)) {
        failures.set(
          definition.id,
          "A PM2 log is associated with more than one repository.",
        );
        continue;
      }
      const prior = claims.get(normalized);
      if (prior && prior !== definition.id) {
        failures.set(
          prior,
          "The same PM2 log is claimed by more than one enabled source.",
        );
        failures.set(
          definition.id,
          "The same PM2 log is claimed by more than one enabled source.",
        );
        targets.delete(normalized);
        continue;
      }
      claims.set(normalized, definition.id);
      targets.set(normalized, {
        path,
        sourceId: definition.id,
        source: "pm2",
        service: log.processName,
        environment: definition.environment,
        repository: definition.repositorySlug
          ? { slug: definition.repositorySlug }
          : logRepositories.get(normalized)
            ?? processRepositories.get(log.processName),
      });
    }
  }
  return [...targets.values()].filter(
    (target) => !failures.has(target.sourceId),
  );
}

function processNameFromLog(name: string): string | undefined {
  const match = /^(.+)-(?:out|error)(?:-\d+)?\.log$/i.exec(name);
  const processName = match?.[1]?.trim();
  return processName?.slice(0, 160) || undefined;
}

function matchesProcess(definition: Pm2Source, processName: string): boolean {
  return !definition.processNames.length
    || definition.processNames.includes(processName);
}

function isFaultlineProcess(processName: string): boolean {
  return /^faultline(?:-|$)/i.test(processName);
}

async function readProcessMetadata(pm2Home: string): Promise<Pm2Process[]> {
  const path = join(pm2Home, "dump.pm2");
  try {
    const metadata = await stat(path);
    if (!metadata.isFile() || metadata.size > 16 * 1024 * 1024) return [];
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!Array.isArray(value)) return [];
    return value.flatMap((candidate) => {
      if (!candidate || typeof candidate !== "object") return [];
      const record = candidate as Record<string, unknown>;
      const environment = record.pm2_env && typeof record.pm2_env === "object"
        ? record.pm2_env as Record<string, unknown>
        : undefined;
      const name = stringValue(record.name) ?? stringValue(environment?.name);
      if (!name) return [];
      return [{
        name: name.slice(0, 160),
        status: stringValue(environment?.status)?.slice(0, 80),
      }];
    });
  } catch (error) {
    return [];
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizePath(value: string): string {
  const normalized = resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function safeDiscoveryFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code
    ? `PM2 log discovery failed (${code}).`
    : "PM2 log discovery failed.";
}

function safeRuntimeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code
    ? `PM2 cursor persistence failed (${code}).`
    : "PM2 cursor persistence failed.";
}

function boundedInterval(
  explicit: number | undefined,
  environment: number,
  fallback: number,
  minimum: number,
): number {
  const value = Number.isFinite(explicit)
    ? explicit
    : Number.isFinite(environment)
      ? environment
      : fallback;
  return Math.max(minimum, Math.min(60 * 60_000, Math.round(value!)));
}
