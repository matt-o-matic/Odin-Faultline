import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  AzureSeenEvent,
  AzureSourceCursor,
} from "./azure-monitor-model.js";

interface PersistedAzureState {
  version: 2;
  sources: Record<string, AzureSourceCursor>;
  pausedSourceIds: string[];
}

export class AzureCursorStore {
  private state: PersistedAzureState = {
    version: 2,
    sources: {},
    pausedSourceIds: [],
  };
  private initialized = false;
  private persistence: Promise<unknown> = Promise.resolve();
  private persistenceFailure?: string;
  private pendingRetainedSourceIds?: Set<string>;
  private readonly pendingPauseChanges = new Map<string, boolean>();

  constructor(private readonly path?: string) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.path) {
      try {
        this.state = parseState(JSON.parse(await readFile(this.path, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await this.persist();
      }
    }
    this.applyPendingState();
    this.initialized = true;
    await this.persist();
  }

  snapshot(sourceId: string, fingerprint: string): AzureSourceCursor {
    const persisted = this.state.sources[sourceId];
    if (!persisted) return emptyCursor(fingerprint);
    if (persisted.fingerprint && persisted.fingerprint !== fingerprint) {
      return emptyCursor(fingerprint);
    }
    return {
      fingerprint,
      watermark: validTimestamp(persisted.watermark),
      events: persisted.events.map((event) => ({ ...event })),
    };
  }

  isPaused(sourceId: string): boolean {
    const pending = this.pendingPauseChanges.get(sourceId);
    if (pending !== undefined) return pending;
    return this.state.pausedSourceIds.includes(sourceId);
  }

  setPaused(sourceId: string, paused: boolean): void {
    if (!this.initialized) {
      this.pendingPauseChanges.set(sourceId, paused);
      return;
    }
    const ids = new Set(this.state.pausedSourceIds);
    if (paused) ids.add(sourceId);
    else ids.delete(sourceId);
    this.state.pausedSourceIds = [...ids].sort();
    void this.persist().catch(() => undefined);
  }

  retainSourceIds(sourceIds: Set<string>): void {
    if (!this.initialized) {
      this.pendingRetainedSourceIds = new Set(sourceIds);
      return;
    }
    this.retain(sourceIds);
    void this.persist().catch(() => undefined);
  }

  async replaceSource(
    sourceId: string,
    cursor: AzureSourceCursor,
  ): Promise<void> {
    this.state.sources[sourceId] = {
      fingerprint: cursor.fingerprint,
      watermark: cursor.watermark,
      events: cursor.events.map((event) => ({ ...event })),
    };
    await this.persist();
  }

  async flush(): Promise<void> {
    await this.persistence;
  }

  failure(): string | undefined {
    return this.persistenceFailure;
  }

  private applyPendingState(): void {
    if (this.pendingRetainedSourceIds) {
      this.retain(this.pendingRetainedSourceIds);
    }
    const paused = new Set(this.state.pausedSourceIds);
    for (const [sourceId, value] of this.pendingPauseChanges) {
      if (value) paused.add(sourceId);
      else paused.delete(sourceId);
    }
    this.state.pausedSourceIds = [...paused].sort();
    this.pendingRetainedSourceIds = undefined;
    this.pendingPauseChanges.clear();
  }

  private retain(sourceIds: Set<string>): void {
    for (const sourceId of Object.keys(this.state.sources)) {
      if (!sourceIds.has(sourceId)) delete this.state.sources[sourceId];
    }
    this.state.pausedSourceIds = this.state.pausedSourceIds.filter(
      (sourceId) => sourceIds.has(sourceId),
    );
  }

  private persist(): Promise<void> {
    if (!this.path) return Promise.resolve();
    const operation = this.persistence.then(async () => {
      const path = resolve(this.path!);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(this.state)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, path);
    });
    const tracked = operation.then(
      (value) => {
        this.persistenceFailure = undefined;
        return value;
      },
      (error) => {
        const code = (error as NodeJS.ErrnoException).code;
        this.persistenceFailure = code
          ? `Azure checkpoint persistence failed (${code}).`
          : "Azure checkpoint persistence failed.";
        throw error;
      },
    );
    this.persistence = tracked.catch(() => undefined);
    return tracked;
  }
}

function parseState(value: unknown): PersistedAzureState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Azure checkpoint document.");
  }
  const root = value as Record<string, unknown>;
  if (root.version === 1) return migrateVersionOne(root);
  if (root.version !== 2) {
    throw new Error("Unsupported Azure checkpoint schema.");
  }
  const sources = parseSources(root.sources);
  return {
    version: 2,
    sources,
    pausedSourceIds: stringArray(root.pausedSourceIds),
  };
}

function migrateVersionOne(root: Record<string, unknown>): PersistedAzureState {
  const sources: PersistedAzureState["sources"] = {};
  if (root.sources && typeof root.sources === "object") {
    for (const [sourceId, entries] of Object.entries(
      root.sources as Record<string, unknown>,
    )) {
      if (!Array.isArray(entries)) continue;
      const events = entries.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const candidate = entry as Record<string, unknown>;
        const key = typeof candidate.key === "string" ? candidate.key : "";
        const seenAt = validTimestamp(candidate.seenAt);
        return key && seenAt
          ? [{ key, occurredAt: seenAt, seenAt }]
          : [];
      });
      sources[sourceId] = { fingerprint: "", events };
    }
  }
  return {
    version: 2,
    sources,
    pausedSourceIds: stringArray(root.pausedSourceIds),
  };
}

function parseSources(value: unknown): Record<string, AzureSourceCursor> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).flatMap(
      ([sourceId, input]) => {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return [];
        }
        const candidate = input as Record<string, unknown>;
        if (typeof candidate.fingerprint !== "string") return [];
        const events = Array.isArray(candidate.events)
          ? candidate.events.flatMap(parseEvent)
          : [];
        return [[sourceId, {
          fingerprint: candidate.fingerprint,
          watermark: validTimestamp(candidate.watermark),
          events,
        } satisfies AzureSourceCursor]];
      },
    ),
  );
}

function parseEvent(value: unknown): AzureSeenEvent[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const candidate = value as Record<string, unknown>;
  const key = typeof candidate.key === "string" ? candidate.key : "";
  const occurredAt = validTimestamp(candidate.occurredAt);
  const seenAt = validTimestamp(candidate.seenAt);
  return key && occurredAt && seenAt ? [{ key, occurredAt, seenAt }] : [];
}

function validTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds)
    ? new Date(milliseconds).toISOString()
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function emptyCursor(fingerprint: string): AzureSourceCursor {
  return { fingerprint, events: [] };
}
