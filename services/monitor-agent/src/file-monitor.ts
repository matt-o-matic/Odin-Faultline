import { readFile } from "node:fs/promises";
import {
  basename,
  delimiter,
  isAbsolute,
  resolve,
} from "node:path";
import {
  RepositoryConfigurationSchema,
  type MonitorSourceAdapter,
  type MonitorSourceDefinition,
  type ObservedError,
  type RepositoryConfiguration,
  type RepositoryRef,
  type SourceHealth,
} from "@faultline/contracts";
import { LogTailer, type LogTailTarget } from "./log-tailer.js";
import { parseLogLine } from "./parser.js";

type FlatFileSource = Extract<
  MonitorSourceDefinition,
  { adapterId: "flat-file" }
>;

export class FileMonitor implements MonitorSourceAdapter {
  readonly adapterIds = new Set<MonitorSourceDefinition["adapterId"]>([
    "flat-file",
  ]);
  readonly shape = "push-tail" as const;
  private readonly configurationPath: string;
  private readonly legacyRepoMap: Record<string, RepositoryRef>;
  private readonly tailer: LogTailer;
  private readonly definitions = new Map<string, FlatFileSource>();
  private readonly serviceRepositories = new Map<string, RepositoryRef>();
  private readonly processRepositories = new Map<string, RepositoryRef>();
  private readonly logRepositories = new Map<string, RepositoryRef>();
  private readonly ambiguousLogPaths = new Set<string>();
  private readonly ambiguousServices = new Set<string>();
  private readonly configurationFailures = new Map<string, string>();
  private readonly claimFailures = new Map<string, string>();
  private configurationApplied = false;
  private running = false;
  private pollTimer?: NodeJS.Timeout;
  private discoveryTimer?: NodeJS.Timeout;
  private refreshInFlight?: Promise<void>;
  private discoveryFailure?: string;
  private pollFailure?: string;

  constructor(
    repoMap: Record<string, RepositoryRef>,
    configurationPath: string,
    onError: (error: ObservedError, deliveryId?: string) => Promise<void>,
    cursorPath = `${configurationPath}.cursors`,
    private readonly allowLegacyDiscovery = true,
  ) {
    this.legacyRepoMap = repoMap;
    this.configurationPath = resolve(configurationPath);
    this.tailer = new LogTailer(
      cursorPath,
      async (line, target, deliveryId) => {
        const parsed = parseLogLine(line, {
          source: "flat-file",
          service: target.service,
          environment: target.environment,
          repository: target.repository,
        });
        if (parsed) await onError(parsed, deliveryId);
      },
    );
  }

  configure(input: RepositoryConfiguration): void {
    this.replaceConfiguration(input);
  }

  replaceConfiguration(input: RepositoryConfiguration): {
    repositories: number;
    services: number;
    processes: number;
    logs: number;
  } {
    const configuration = RepositoryConfigurationSchema.parse(input);
    this.definitions.clear();
    for (const definition of configuration.monitorSources) {
      if (definition.adapterId === "flat-file") {
        this.definitions.set(definition.id, definition);
      }
    }
    this.buildRepositoryMappings(configuration);
    this.configurationApplied = true;
    this.tailer.retainSourceIds(new Set(this.definitions.keys()));
    if (this.running) void this.refresh();
    return {
      repositories: configuration.repositories.length,
      services: this.serviceRepositories.size,
      processes: this.processRepositories.size,
      logs: this.logRepositories.size,
    };
  }

  async reloadConfiguration(): Promise<{
    repositories: number;
    services: number;
    processes: number;
    logs: number;
  }> {
    try {
      const value = JSON.parse(
        await readFile(this.configurationPath, "utf8"),
      );
      return this.replaceConfiguration(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.discoveryFailure = safeConfigurationFailure(error);
      }
      this.definitions.clear();
      this.serviceRepositories.clear();
      this.processRepositories.clear();
      this.logRepositories.clear();
      return { repositories: 0, services: 0, processes: 0, logs: 0 };
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    try {
      await this.tailer.initialize();
    } catch (error) {
      this.pollFailure = safeCursorFailure(error);
    }
    if (!this.configurationApplied && this.allowLegacyDiscovery) {
      await this.reloadConfiguration();
    }
    this.running = true;
    await this.refresh();
    this.pollTimer = setInterval(
      () => void this.poll(),
      boundedInterval(
        Number(process.env.FAULTLINE_FILE_POLL_INTERVAL_MS),
        1_000,
        100,
      ),
    );
    this.discoveryTimer = setInterval(
      () => void this.refresh(),
      boundedInterval(
        Number(
          process.env.FAULTLINE_FILE_DISCOVERY_INTERVAL_MS
            ?? process.env.PM2_DISCOVERY_INTERVAL_MS,
        ),
        30_000,
        1_000,
      ),
    );
    this.pollTimer.unref();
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
    const operation = this.reconcileSafely();
    this.refreshInFlight = operation;
    try {
      await operation;
    } finally {
      if (this.refreshInFlight === operation) this.refreshInFlight = undefined;
    }
  }

  async pollOnce(): Promise<void> {
    await this.poll();
  }

  setPaused(paused: boolean, sourceId = "flat-files"): boolean {
    const installed = sourceId === "flat-files"
      ? this.allowLegacyDiscovery && !this.definitions.size
      : this.definitions.has(sourceId);
    if (!installed) return false;
    this.tailer.setPaused(sourceId, paused);
    return true;
  }

  healthList(): SourceHealth[] {
    if (!this.definitions.size) {
      if (!this.allowLegacyDiscovery) return [];
      return [this.legacyHealth()];
    }
    return [...this.definitions.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((definition) => {
        const stats = this.tailer.stats(definition.id);
        const failure = this.configurationFailures.get(definition.id)
          ?? this.claimFailures.get(definition.id)
          ?? this.pollFailure
          ?? this.discoveryFailure
          ?? stats.failure;
        const paused = this.tailer.isPaused(definition.id);
        const status = !definition.enabled
          ? "disabled"
          : paused
            ? "paused"
            : failure
              ? "offline"
              : stats.watched
                ? "online"
                : "idle";
        return {
          id: definition.id,
          label: definition.label,
          status,
          detail: !definition.enabled
            ? "Disabled by desired state"
            : paused
              ? "Paused by broker command"
              : failure
                ?? fileCountDetail(stats.watched, stats.missing),
          lastActivityAt: stats.lastActivityAt,
        };
      });
  }

  health(): SourceHealth {
    const health = this.healthList();
    const failure = health.find((source) => source.status === "offline");
    const online = health.find((source) => source.status === "online");
    return failure ?? online ?? health[0] ?? {
      id: "flat-files",
      label: "Flat files",
      status: "idle",
      detail: "No flat-file source is configured.",
    };
  }

  activeOperations(): number {
    return this.tailer.activeOperations() + (this.refreshInFlight ? 1 : 0);
  }

  resolveRepository(service: string, path?: string): RepositoryRef | undefined {
    if (path) {
      const byPath = this.logRepositories.get(normalizePath(path));
      if (byPath) return byPath;
    }
    return this.processRepositories.get(service)
      ?? this.serviceRepositories.get(service)
      ?? this.legacyRepoMap[service];
  }

  private async reconcileSafely(): Promise<void> {
    try {
      this.claimFailures.clear();
      await this.tailer.reconcile(this.desiredTargets());
      this.discoveryFailure = undefined;
    } catch (error) {
      this.discoveryFailure = safeDiscoveryFailure(error);
    }
  }

  private desiredTargets(): LogTailTarget[] {
    if (!this.definitions.size && this.allowLegacyDiscovery) {
      return legacyPaths().map((path) => ({
        path,
        sourceId: "flat-files",
        source: "flat-file",
        service: basename(path).slice(0, 160) || "flat-file",
        environment: process.env.FAULTLINE_ENVIRONMENT ?? "local",
        repository: this.resolveRepository(basename(path), path),
      }));
    }

    const targets = new Map<string, LogTailTarget>();
    const claims = new Map<string, string>();
    for (const definition of [...this.definitions.values()]
      .filter((source) => source.enabled)
      .sort((a, b) => a.id.localeCompare(b.id))) {
      for (const path of definition.paths) {
        if (!safeAbsolutePath(path)) {
          this.configurationFailures.set(
            definition.id,
            "Flat-file source contains a non-absolute or non-normalized path.",
          );
          continue;
        }
        const normalized = normalizePath(path);
        if (
          !definition.repositorySlug
          && this.ambiguousLogPaths.has(normalized)
        ) {
          this.configurationFailures.set(
            definition.id,
            "A configured log path is associated with more than one repository.",
          );
          continue;
        }
        const exactRepository = this.logRepositories.get(normalized);
        if (
          !definition.repositorySlug
          && !exactRepository
          && this.ambiguousServices.has(definition.label)
        ) {
          this.configurationFailures.set(
            definition.id,
            "The flat-file source label is associated with more than one repository.",
          );
          continue;
        }
        const prior = claims.get(normalized);
        if (prior && prior !== definition.id) {
          this.claimFailures.set(
            prior,
            "The same log path is claimed by more than one enabled source.",
          );
          this.claimFailures.set(
            definition.id,
            "The same log path is claimed by more than one enabled source.",
          );
          targets.delete(normalized);
          continue;
        }
        claims.set(normalized, definition.id);
        targets.set(normalized, {
          path,
          sourceId: definition.id,
          source: "flat-file",
          service: definition.label,
          environment: definition.environment,
          repository: definition.repositorySlug
            ? { slug: definition.repositorySlug }
            : exactRepository
              ?? this.serviceRepositories.get(definition.label),
        });
      }
    }
    return [...targets.values()].filter(
      (target) => !this.configurationFailures.has(target.sourceId)
        && !this.claimFailures.has(target.sourceId),
    );
  }

  private buildRepositoryMappings(
    configuration: RepositoryConfiguration,
  ): void {
    this.serviceRepositories.clear();
    this.processRepositories.clear();
    this.logRepositories.clear();
    this.ambiguousLogPaths.clear();
    this.ambiguousServices.clear();
    this.configurationFailures.clear();
    for (const policy of [...configuration.repositories].sort((a, b) =>
      a.slug.localeCompare(b.slug))) {
      const repository = {
        slug: policy.slug,
        defaultBranch: policy.defaultBranch,
      };
      for (const service of policy.associations.services) {
        const existing = this.serviceRepositories.get(service);
        if (existing && existing.slug !== repository.slug) {
          this.serviceRepositories.delete(service);
          this.ambiguousServices.add(service);
        } else if (!this.ambiguousServices.has(service)) {
          this.serviceRepositories.set(service, repository);
        }
      }
      for (const processName of policy.associations.processes) {
        if (!this.processRepositories.has(processName)) {
          this.processRepositories.set(processName, repository);
        }
      }
      for (const path of policy.associations.logPaths) {
        if (!safeAbsolutePath(path)) continue;
        const normalized = normalizePath(path);
        const existing = this.logRepositories.get(normalized);
        if (existing && existing.slug !== repository.slug) {
          this.logRepositories.delete(normalized);
          this.ambiguousLogPaths.add(normalized);
        } else if (!this.ambiguousLogPaths.has(normalized)) {
          this.logRepositories.set(normalized, repository);
        }
      }
    }
  }

  private async poll(): Promise<void> {
    try {
      await this.tailer.pollOnce();
      this.pollFailure = undefined;
    } catch (error) {
      this.pollFailure = safeCursorFailure(error);
    }
  }

  private legacyHealth(): SourceHealth {
    const stats = this.tailer.stats("flat-files");
    const paused = this.tailer.isPaused("flat-files");
    const failure = this.discoveryFailure ?? this.pollFailure ?? stats.failure;
    return {
      id: "flat-files",
      label: "Flat files",
      status: paused
        ? "paused"
        : failure
          ? "offline"
          : stats.watched
            ? "online"
            : "idle",
      detail: paused
        ? "Paused by local compatibility control"
        : failure ?? fileCountDetail(stats.watched, stats.missing),
      lastActivityAt: stats.lastActivityAt,
    };
  }
}

function legacyPaths(): string[] {
  return (process.env.FLAT_LOG_PATHS ?? "")
    .split(process.platform === "win32" ? ";" : delimiter)
    .map((value) => value.trim())
    .filter((value) => safeAbsolutePath(value));
}

function safeAbsolutePath(path: string): boolean {
  return isAbsolute(path)
    && !path.replace(/\\/g, "/").split("/").includes("..")
    && !path.includes("\0");
}

function normalizePath(value: string): string {
  const normalized = resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function fileCountDetail(watched: number, missing: number): string {
  const watchedText = `${watched} log file${watched === 1 ? "" : "s"} watched`;
  return missing
    ? `${watchedText} · ${missing} configured file${missing === 1 ? "" : "s"} not currently present`
    : watchedText;
}

function safeConfigurationFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code
    ? `Flat-file compatibility configuration could not be loaded (${code}).`
    : "Flat-file compatibility configuration is invalid.";
}

function safeDiscoveryFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code
    ? `Flat-file discovery failed (${code}).`
    : "Flat-file discovery failed.";
}

function safeCursorFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code
    ? `Flat-file cursor persistence failed (${code}).`
    : "Flat-file cursor persistence failed.";
}

function boundedInterval(
  environment: number,
  fallback: number,
  minimum: number,
): number {
  const value = Number.isFinite(environment) ? environment : fallback;
  return Math.max(minimum, Math.min(60 * 60_000, Math.round(value)));
}
