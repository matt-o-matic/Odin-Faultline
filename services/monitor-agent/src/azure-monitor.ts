import { createHash } from "node:crypto";
import {
  type MonitorSourceAdapter,
  type MonitorSourceDefinition,
  type ObservedError,
  type RepositoryConfiguration,
  type RepositoryRef,
  type SourceHealth,
} from "@faultline/contracts";
import {
  DEFAULT_APP_INSIGHTS_QUERY,
  queryAzureMonitor,
  resolveCredential,
  safeAzureFailure,
  SafeAzureMonitorError,
} from "./azure-monitor-client.js";
import { AzureCursorStore } from "./azure-monitor-cursor.js";
import type {
  AppInsightsSource,
  AzureMonitorQuery,
  AzureSourceCursor,
} from "./azure-monitor-model.js";
import { normalizeAzureResult } from "./azure-monitor-normalizer.js";

export {
  DEFAULT_APP_INSIGHTS_QUERY,
  resolveCredential,
  SafeAzureMonitorError,
};
export type { AzureMonitorQuery };

export interface AzureSourceDiagnostic {
  level: "error" | "info";
  sourceId: string;
  label: string;
  detail: string;
}

interface RuntimeSource {
  definition: AppInsightsSource;
  definitionIdentity: string;
  fingerprint: string;
  cursor: AzureSourceCursor;
  paused: boolean;
  generation: number;
  lastActivityAt?: string;
  lastSuccessfulPollAt?: string;
  lastFailure?: string;
  lastPolledAt?: number;
  lastPollResultCount?: number;
  lastPollNewEventCount?: number;
  controller?: AbortController;
  inFlight?: Promise<void>;
}

const MINIMUM_OVERLAP_MS = 5 * 60_000;
const MAXIMUM_OVERLAP_MS = 60 * 60_000;
const MAXIMUM_INITIAL_LOOKBACK_MS = 24 * 60 * 60_000;
const DEDUPE_RETENTION_MS = 24 * 60 * 60_000;
const MAXIMUM_DEDUPE_EVENTS = 50_000;

export class AzureMonitorSource implements MonitorSourceAdapter {
  readonly adapterIds = new Set<MonitorSourceDefinition["adapterId"]>([
    "app-insights",
  ]);
  readonly shape = "pull-poll" as const;
  private readonly sources = new Map<string, RuntimeSource>();
  private readonly serviceRepositories = new Map<string, RepositoryRef>();
  private readonly ambiguousServices = new Set<string>();
  private readonly cursorStore: AzureCursorStore;
  private timer?: NodeJS.Timeout;
  private running = false;
  private initialized = false;
  private initialization?: Promise<void>;
  private checkpointFailure?: string;

  constructor(
    private readonly onError: (
      error: ObservedError,
      deliveryId?: string,
    ) => Promise<void>,
    cursorPath?: string,
    private readonly query: AzureMonitorQuery = queryAzureMonitor,
    allowLegacyConfiguration = true,
    private readonly onDiagnostic?: (
      diagnostic: AzureSourceDiagnostic,
    ) => void,
  ) {
    this.cursorStore = new AzureCursorStore(cursorPath);
    if (!allowLegacyConfiguration) return;
    const workspaceId =
      process.env.AZURE_LOG_ANALYTICS_WORKSPACE_ID?.trim();
    if (workspaceId) {
      this.configureDefinitions([{
        id: "app-insights",
        label: "Application Insights",
        adapterId: "app-insights",
        environment: process.env.FAULTLINE_ENVIRONMENT ?? "production",
        enabled: true,
        workspaceId,
        query: process.env.AZURE_LOG_QUERY || DEFAULT_APP_INSIGHTS_QUERY,
        pollIntervalSeconds: boundedPollSeconds(
          Number(process.env.AZURE_LOG_QUERY_INTERVAL_MS ?? 60_000) / 1_000,
        ),
        monitorAgentIds: ["mon_legacy"],
      }]);
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initialization) return this.initialization;
    const operation = this.initializeCursor();
    this.initialization = operation;
    try {
      await operation;
    } finally {
      if (this.initialization === operation) this.initialization = undefined;
    }
  }

  configure(configuration: RepositoryConfiguration): void {
    this.buildRepositoryMappings(configuration);
    this.configureDefinitions(configuration.monitorSources);
  }

  async start(): Promise<void> {
    if (this.running) return;
    await this.initialize();
    this.running = true;
    this.schedulePoll(0, true);
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.running = false;
    for (const source of this.sources.values()) {
      source.generation += 1;
      source.controller?.abort(
        new Error("Application Insights polling stopped."),
      );
    }
    await Promise.allSettled(
      [...this.sources.values()].flatMap(
        (source) => source.inFlight ? [source.inFlight] : [],
      ),
    );
    await this.cursorStore.flush();
  }

  activeOperations(): number {
    return [...this.sources.values()].filter(
      (source) => source.inFlight,
    ).length;
  }

  abortActiveOperations(): void {
    for (const source of this.sources.values()) {
      source.generation += 1;
      source.controller?.abort(
        new Error(
          "Application Insights polling cancelled for Device decommission.",
        ),
      );
    }
  }

  health(): SourceHealth {
    const list = this.healthList();
    if (!list.length) {
      return {
        id: "app-insights",
        label: "Application Insights",
        status: "disabled",
        detail: "No App Insights source is configured.",
      };
    }
    return list.find((source) => source.status === "offline")
      ?? list.find((source) => source.status === "online")
      ?? list[0]!;
  }

  healthList(): SourceHealth[] {
    const checkpointFailure =
      this.checkpointFailure ?? this.cursorStore.failure();
    return [...this.sources.values()]
      .sort((left, right) =>
        left.definition.id.localeCompare(right.definition.id))
      .map((source) => {
        const { definition } = source;
        const failure = checkpointFailure ?? source.lastFailure;
        const status = !definition.enabled
          ? "disabled"
          : source.paused
            ? "paused"
            : failure
              ? "offline"
              : source.lastSuccessfulPollAt
                ? "online"
                : "idle";
        return {
          id: definition.id,
          label: definition.label,
          status,
          detail: !definition.enabled
            ? "Disabled by desired state"
            : source.paused
              ? "Paused by broker command"
              : failure
                ? failure
                : source.lastSuccessfulPollAt
                  ? `Polling workspace ${safeWorkspace(definition.workspaceId)}; last query succeeded.`
                  : `Waiting to poll workspace ${safeWorkspace(definition.workspaceId)}.`,
          lastActivityAt: source.lastActivityAt,
          ...(source.lastPolledAt
            ? { lastPolledAt: new Date(source.lastPolledAt).toISOString() }
            : {}),
          ...(source.lastSuccessfulPollAt
            ? { lastSuccessfulPollAt: source.lastSuccessfulPollAt }
            : {}),
          ...(definition.enabled && !source.paused && !checkpointFailure
            ? {
                nextPollAt: new Date(
                  source.lastPolledAt
                    ? source.lastPolledAt + pollIntervalMs(definition)
                    : Date.now(),
                ).toISOString(),
              }
            : {}),
          ...(source.lastPollResultCount !== undefined
            ? { lastPollResultCount: source.lastPollResultCount }
            : {}),
          ...(source.lastPollNewEventCount !== undefined
            ? { lastPollNewEventCount: source.lastPollNewEventCount }
            : {}),
        };
      });
  }

  setPaused(paused: boolean, sourceId = "app-insights"): boolean {
    const source = this.sources.get(sourceId);
    if (!source) return false;
    source.paused = paused;
    source.generation += 1;
    source.controller?.abort(
      new Error(`Application Insights polling ${paused ? "paused" : "resumed"}.`),
    );
    this.cursorStore.setPaused(sourceId, paused);
    if (this.running) {
      if (paused) this.scheduleNextPoll();
      else void this.poll(source).finally(() => this.scheduleNextPoll());
    }
    return true;
  }

  async refresh(sourceId?: string): Promise<void> {
    await this.initialize();
    const sources = sourceId
      ? [this.sources.get(sourceId)].filter(
          (source): source is RuntimeSource => Boolean(source),
        )
      : [...this.sources.values()];
    await Promise.all(sources.map((source) => this.poll(source)));
    if (this.running) this.scheduleNextPoll();
  }

  private async initializeCursor(): Promise<void> {
    try {
      await this.cursorStore.initialize();
      this.initialized = true;
      this.checkpointFailure = undefined;
      for (const source of this.sources.values()) {
        source.cursor = this.cursorStore.snapshot(
          source.definition.id,
          source.fingerprint,
        );
        source.paused = this.cursorStore.isPaused(source.definition.id);
      }
    } catch {
      this.checkpointFailure =
        "Azure Monitor checkpoint state is unavailable or invalid.";
    }
  }

  private configureDefinitions(definitions: MonitorSourceDefinition[]): void {
    const desired = definitions.filter(
      (source): source is AppInsightsSource =>
        source.adapterId === "app-insights",
    );
    const desiredIds = new Set(desired.map((source) => source.id));
    for (const [id, source] of this.sources) {
      if (desiredIds.has(id)) continue;
      source.generation += 1;
      source.controller?.abort(
        new Error("Application Insights source was removed."),
      );
      this.sources.delete(id);
    }
    for (const definition of desired) {
      const fingerprint = sourceFingerprint(definition);
      const identity = JSON.stringify(definition);
      const existing = this.sources.get(definition.id);
      if (existing) {
        if (existing.definitionIdentity !== identity) {
          existing.generation += 1;
          existing.controller?.abort(
            new Error("Application Insights source configuration changed."),
          );
          existing.lastPolledAt = undefined;
        }
        existing.definition = definition;
        existing.definitionIdentity = identity;
        if (existing.fingerprint !== fingerprint) {
          existing.fingerprint = fingerprint;
          existing.cursor = this.cursorStore.snapshot(
            definition.id,
            fingerprint,
          );
          existing.lastSuccessfulPollAt = undefined;
          existing.lastActivityAt = undefined;
        }
        if (!definition.enabled) {
          existing.controller?.abort(
            new Error("Application Insights source was disabled."),
          );
        }
        continue;
      }
      this.sources.set(definition.id, {
        definition,
        definitionIdentity: identity,
        fingerprint,
        cursor: this.cursorStore.snapshot(definition.id, fingerprint),
        paused: this.cursorStore.isPaused(definition.id),
        generation: 0,
      });
    }
    this.cursorStore.retainSourceIds(desiredIds);
    if (this.running) this.schedulePoll(0, true);
  }

  private buildRepositoryMappings(
    configuration: RepositoryConfiguration,
  ): void {
    this.serviceRepositories.clear();
    this.ambiguousServices.clear();
    for (const policy of [...configuration.repositories].sort((left, right) =>
      left.slug.localeCompare(right.slug))) {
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
    }
  }

  private async pollDue(force: boolean): Promise<void> {
    const now = Date.now();
    await Promise.all([...this.sources.values()]
      .filter((source) => {
        const interval = pollIntervalMs(source.definition);
        return force
          || !source.lastPolledAt
          || now - source.lastPolledAt >= interval;
      })
      .map((source) => this.poll(source)));
  }

  private schedulePoll(delayMs: number, force = false): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pollDue(force).finally(() => this.scheduleNextPoll());
    }, delayMs);
    this.timer.unref();
  }

  private scheduleNextPoll(): void {
    if (!this.running) return;
    const now = Date.now();
    const dueIn = [...this.sources.values()]
      .filter((source) =>
        source.definition.enabled
        && !source.paused
        && !this.checkpointFailure)
      .map((source) => source.lastPolledAt
        ? Math.max(0, source.lastPolledAt + pollIntervalMs(source.definition) - now)
        : 0);
    if (!dueIn.length) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    this.schedulePoll(Math.min(...dueIn));
  }

  private poll(source: RuntimeSource): Promise<void> {
    if (source.inFlight) return source.inFlight;
    const operation = this.executePoll(source);
    source.inFlight = operation;
    return operation.finally(() => {
      if (source.inFlight === operation) source.inFlight = undefined;
    });
  }

  private async executePoll(source: RuntimeSource): Promise<void> {
    if (
      !source.definition.enabled
      || source.paused
      || this.checkpointFailure
    ) {
      return;
    }
    source.lastPolledAt = Date.now();
    const generation = source.generation;
    const controller = new AbortController();
    source.controller = controller;
    const window = queryWindow(source);
    try {
      const result = await this.query(
        source.definition,
        window,
        controller.signal,
      );
      if (!current(source, generation, controller)) return;
      const events = normalizeAzureResult(
        source.definition,
        result,
        (service) => this.resolveRepository(source.definition, service),
      );
      const nextCursor = cloneCursor(source.cursor);
      const seen = new Set(nextCursor.events.map((event) => event.key));
      const seenAt = new Date().toISOString();
      let newEventCount = 0;
      for (const event of events) {
        if (!current(source, generation, controller)) return;
        const key = eventKey(event.identitySeed);
        if (seen.has(key)) continue;
        await this.onError(event.error, `evt_az_${key}`);
        newEventCount += 1;
        seen.add(key);
        nextCursor.events.push({
          key,
          occurredAt: event.error.occurredAt,
          seenAt,
        });
        source.lastActivityAt = seenAt;
      }
      nextCursor.watermark = window.endTime.toISOString();
      nextCursor.events = pruneEvents(nextCursor.events, source.definition);
      await this.cursorStore.replaceSource(
        source.definition.id,
        nextCursor,
      );
      if (!current(source, generation, controller)) return;
      source.cursor = nextCursor;
      source.lastSuccessfulPollAt = new Date().toISOString();
      source.lastPollResultCount = events.length;
      source.lastPollNewEventCount = newEventCount;
      if (source.lastFailure) {
        this.onDiagnostic?.({
          level: "info",
          sourceId: source.definition.id,
          label: source.definition.label,
          detail: "Azure Monitor polling recovered.",
        });
      }
      source.lastFailure = undefined;
    } catch (error) {
      if (!controller.signal.aborted && source.generation === generation) {
        const failure = safeAzureFailure(error);
        if (source.lastFailure !== failure) {
          this.onDiagnostic?.({
            level: "error",
            sourceId: source.definition.id,
            label: source.definition.label,
            detail: failure,
          });
        }
        source.lastFailure = failure;
      }
    } finally {
      if (source.controller === controller) source.controller = undefined;
    }
  }

  private resolveRepository(
    definition: AppInsightsSource,
    service: string,
  ): RepositoryRef | undefined {
    if (definition.repositorySlug) {
      return { slug: definition.repositorySlug };
    }
    if (this.ambiguousServices.has(service)) {
      throw new SafeAzureMonitorError(
        "The telemetry service is associated with more than one repository.",
      );
    }
    return this.serviceRepositories.get(service);
  }
}

function current(
  source: RuntimeSource,
  generation: number,
  controller: AbortController,
): boolean {
  return source.generation === generation
    && source.controller === controller
    && !controller.signal.aborted
    && source.definition.enabled
    && !source.paused;
}

function queryWindow(source: RuntimeSource): {
  startTime: Date;
  endTime: Date;
} {
  const endTime = new Date();
  const interval = pollIntervalMs(source.definition);
  const overlap = Math.min(
    MAXIMUM_OVERLAP_MS,
    Math.max(MINIMUM_OVERLAP_MS, interval * 2),
  );
  const initialLookback = Math.min(
    MAXIMUM_INITIAL_LOOKBACK_MS,
    Math.max(MINIMUM_OVERLAP_MS * 3, interval * 3),
  );
  const watermark = source.cursor.watermark
    ? Date.parse(source.cursor.watermark)
    : Number.NaN;
  const start = Number.isFinite(watermark) && watermark <= endTime.getTime()
    ? watermark - overlap
    : endTime.getTime() - initialLookback;
  return { startTime: new Date(start), endTime };
}

function pruneEvents(
  events: AzureSourceCursor["events"],
  definition: AppInsightsSource,
): AzureSourceCursor["events"] {
  const overlap = Math.min(
    MAXIMUM_OVERLAP_MS,
    Math.max(MINIMUM_OVERLAP_MS, pollIntervalMs(definition) * 2),
  );
  const cutoff = Date.now() - Math.max(DEDUPE_RETENTION_MS, overlap * 4);
  return events
    .filter((event) => Date.parse(event.seenAt) >= cutoff)
    .slice(-MAXIMUM_DEDUPE_EVENTS);
}

function sourceFingerprint(definition: AppInsightsSource): string {
  return createHash("sha256")
    .update(definition.workspaceId)
    .update("\n")
    .update(definition.query)
    .digest("base64url");
}

function eventKey(identitySeed: string): string {
  return createHash("sha256").update(identitySeed).digest("base64url");
}

function cloneCursor(cursor: AzureSourceCursor): AzureSourceCursor {
  return {
    fingerprint: cursor.fingerprint,
    watermark: cursor.watermark,
    events: cursor.events.map((event) => ({ ...event })),
  };
}

function pollIntervalMs(definition: AppInsightsSource): number {
  return (definition.pollIntervalSeconds ?? 60) * 1_000;
}

function boundedPollSeconds(value: number): number {
  const seconds = Number.isFinite(value) ? Math.round(value) : 60;
  return Math.max(5, Math.min(86_400, seconds));
}

function safeWorkspace(value: string): string {
  return value.length <= 10
    ? value
    : `${value.slice(0, 4)}…${value.slice(-4)}`;
}
