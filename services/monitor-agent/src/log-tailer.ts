import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { type RepositoryRef } from "@faultline/contracts";

export interface LogTailTarget {
  path: string;
  sourceId: string;
  source: "pm2" | "flat-file";
  service: string;
  environment: string;
  repository?: RepositoryRef;
}

interface PersistedCursor {
  offset: number;
  remainderBase64?: string;
  remainderOffset?: number;
  fileId?: string;
  anchorBase64?: string;
  discardingOversize?: boolean;
  updatedAt: string;
  /** Version-one compatibility. */
  remainder?: string;
}

interface PersistedTailState {
  version: 2;
  logs: Record<string, PersistedCursor>;
  pausedSourceIds: string[];
}

interface WatchedLog extends LogTailTarget {
  key: string;
  normalizedPath: string;
  offset: number;
  remainder: Buffer;
  remainderOffset: number;
  fileId: string;
  anchor: Buffer;
  discardingOversize: boolean;
  lastActivityAt?: string;
  lastFailure?: string;
}

export interface LogTailerOptions {
  maxReadBytes?: number;
  maxLineBytes?: number;
}

export class LogTailer {
  private readonly watched = new Map<string, WatchedLog>();
  private readonly missingTargets = new Set<string>();
  private readonly targetFailures = new Map<string, string>();
  private readonly pausedSourceIds = new Set<string>();
  private state: PersistedTailState = {
    version: 2,
    logs: {},
    pausedSourceIds: [],
  };
  private initialized = false;
  private pendingRetainedSourceIds?: Set<string>;
  private readonly pendingPauseChanges = new Map<string, boolean>();
  private activePolls = 0;
  private persistence: Promise<unknown> = Promise.resolve();
  private readonly maxReadBytes: number;
  private readonly maxLineBytes: number;

  constructor(
    private readonly cursorPath: string,
    private readonly onLine: (
      line: string,
      target: LogTailTarget,
      deliveryId: string,
    ) => Promise<void>,
    options: LogTailerOptions = {},
  ) {
    this.maxReadBytes = boundedInteger(
      options.maxReadBytes,
      256 * 1024,
      4 * 1024,
      4 * 1024 * 1024,
    );
    this.maxLineBytes = boundedInteger(
      options.maxLineBytes,
      1024 * 1024,
      4 * 1024,
      8 * 1024 * 1024,
    );
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    try {
      const parsed = JSON.parse(await readFile(this.cursorPath, "utf8")) as {
        version?: unknown;
        logs?: unknown;
        pausedSourceIds?: unknown;
      };
      if (
        (parsed.version === 1 || parsed.version === 2)
        && parsed.logs
        && typeof parsed.logs === "object"
      ) {
        this.state = {
          version: 2,
          logs: parsed.logs as Record<string, PersistedCursor>,
          pausedSourceIds: Array.isArray(parsed.pausedSourceIds)
            ? parsed.pausedSourceIds.filter(
                (item): item is string => typeof item === "string",
              )
            : [],
        };
      } else {
        throw new Error("Unsupported cursor schema.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
    for (const sourceId of this.state.pausedSourceIds) {
      this.pausedSourceIds.add(sourceId);
    }
    if (this.pendingRetainedSourceIds) {
      for (const sourceId of this.pausedSourceIds) {
        if (!this.pendingRetainedSourceIds.has(sourceId)) {
          this.pausedSourceIds.delete(sourceId);
        }
      }
    }
    for (const [sourceId, paused] of this.pendingPauseChanges) {
      if (paused) this.pausedSourceIds.add(sourceId);
      else this.pausedSourceIds.delete(sourceId);
    }
    this.state.pausedSourceIds = [...this.pausedSourceIds];
    this.initialized = true;
    this.pendingPauseChanges.clear();
    this.pendingRetainedSourceIds = undefined;
    await this.persist();
  }

  async reconcile(targets: LogTailTarget[]): Promise<void> {
    await this.initialize();
    const desired = new Map(
      targets.map((target) => [targetKey(target), target]),
    );
    for (const key of this.watched.keys()) {
      if (!desired.has(key)) this.watched.delete(key);
    }
    for (const key of this.missingTargets) {
      if (!desired.has(key)) this.missingTargets.delete(key);
    }
    for (const key of this.targetFailures.keys()) {
      if (!desired.has(key)) this.targetFailures.delete(key);
    }
    for (const key of Object.keys(this.state.logs)) {
      if (!desired.has(key)) delete this.state.logs[key];
    }
    for (const [key, target] of desired) {
      await this.watch(key, target);
    }
  }

  async pollOnce(): Promise<void> {
    await this.initialize();
    if (this.activePolls) return;
    this.activePolls += 1;
    try {
      for (const watched of this.watched.values()) {
        if (this.pausedSourceIds.has(watched.sourceId)) continue;
        await this.readAppended(watched);
      }
      await this.persist();
    } finally {
      this.activePolls -= 1;
    }
  }

  setPaused(sourceId: string, paused: boolean): void {
    if (paused) this.pausedSourceIds.add(sourceId);
    else this.pausedSourceIds.delete(sourceId);
    if (!this.initialized) {
      this.pendingPauseChanges.set(sourceId, paused);
      return;
    }
    this.state.pausedSourceIds = [...this.pausedSourceIds];
    void this.persist().catch(() => undefined);
  }

  isPaused(sourceId: string): boolean {
    return this.pausedSourceIds.has(sourceId);
  }

  retainSourceIds(sourceIds: Set<string>): void {
    if (!this.initialized) {
      this.pendingRetainedSourceIds = new Set(sourceIds);
      return;
    }
    for (const sourceId of this.pausedSourceIds) {
      if (!sourceIds.has(sourceId)) this.pausedSourceIds.delete(sourceId);
    }
    this.state.pausedSourceIds = [...this.pausedSourceIds];
    void this.persist().catch(() => undefined);
  }

  activeOperations(): number {
    return this.activePolls;
  }

  async flush(): Promise<void> {
    await this.persistence;
  }

  stats(sourceId: string): {
    desired: number;
    watched: number;
    missing: number;
    lastActivityAt?: string;
    failure?: string;
  } {
    const matches = [...this.watched.values()].filter(
      (watched) => watched.sourceId === sourceId,
    );
    const latest = matches
      .map((watched) => watched.lastActivityAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1);
    return {
      desired: matches.length + [...this.missingTargets].filter(
        (key) => key.startsWith(`${sourceId}\n`),
      ).length + [...this.targetFailures.keys()].filter(
        (key) => key.startsWith(`${sourceId}\n`),
      ).length,
      watched: matches.length,
      missing: [...this.missingTargets].filter(
        (key) => key.startsWith(`${sourceId}\n`),
      ).length,
      lastActivityAt: latest,
      failure: [...this.targetFailures.entries()]
        .find(([key]) => key.startsWith(`${sourceId}\n`))?.[1]
        ?? matches.find((watched) => watched.lastFailure)?.lastFailure,
    };
  }

  private async watch(key: string, target: LogTailTarget): Promise<void> {
    try {
      const metadata = await stat(target.path);
      if (!metadata.isFile()) {
        this.watched.delete(key);
        this.missingTargets.delete(key);
        this.targetFailures.set(key, "Configured log target is not a regular file.");
        return;
      }
      this.missingTargets.delete(key);
      this.targetFailures.delete(key);
      const normalizedPath = normalizePath(target.path);
      const fileId = fileIdentity(metadata);
      const existing = this.watched.get(key);
      if (existing) {
        Object.assign(existing, target, { normalizedPath });
        if (existing.fileId !== fileId) resetForReplacement(existing, fileId);
        return;
      }
      const persisted = this.state.logs[key];
      const sameFile = persisted?.fileId === fileId;
      const legacyRemainder = persisted?.remainder
        ? Buffer.from(persisted.remainder, "utf8")
        : Buffer.alloc(0);
      const remainder = sameFile
        ? persisted?.remainderBase64
          ? Buffer.from(persisted.remainderBase64, "base64")
          : legacyRemainder
        : Buffer.alloc(0);
      const offset = sameFile
        ? Math.min(validOffset(persisted?.offset), metadata.size)
        : persisted
          ? 0
          : metadata.size;
      this.watched.set(key, {
        ...target,
        key,
        normalizedPath,
        fileId,
        anchor: sameFile && persisted?.anchorBase64
          ? Buffer.from(persisted.anchorBase64, "base64")
          : await readAnchor(target.path, offset),
        offset,
        remainder,
        remainderOffset: sameFile
          ? Math.min(
              validOffset(persisted?.remainderOffset)
                || Math.max(0, offset - remainder.length),
              offset,
            )
          : offset,
        discardingOversize:
          sameFile && persisted?.discardingOversize === true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.watched.delete(key);
        this.targetFailures.delete(key);
        this.missingTargets.add(key);
        return;
      }
      this.missingTargets.delete(key);
      this.targetFailures.set(key, safeFailure(error));
      this.watched.delete(key);
    }
  }

  private async readAppended(watched: WatchedLog): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    const snapshot = {
      offset: watched.offset,
      remainder: watched.remainder,
      remainderOffset: watched.remainderOffset,
      fileId: watched.fileId,
      anchor: watched.anchor,
      discardingOversize: watched.discardingOversize,
    };
    try {
      const metadata = await stat(watched.path);
      const fileId = fileIdentity(metadata);
      if (fileId !== watched.fileId) resetForReplacement(watched, fileId);
      handle = await open(watched.path, "r");
      if (
        watched.offset > 0
        && watched.anchor.length
        && !(await anchorMatches(handle, watched.offset, watched.anchor))
      ) {
        resetForReplacement(watched, fileId);
      }
      if (metadata.size < watched.offset) {
        watched.offset = 0;
        watched.remainder = Buffer.alloc(0);
        watched.remainderOffset = 0;
        watched.discardingOversize = false;
      }
      if (metadata.size === watched.offset) {
        watched.lastFailure = undefined;
        return;
      }

      const readStart = watched.offset;
      const requested = Math.min(
        metadata.size - watched.offset,
        this.maxReadBytes,
      );
      const chunk = Buffer.allocUnsafe(requested);
      const { bytesRead } = await handle.read(
        chunk,
        0,
        requested,
        watched.offset,
      );
      if (!bytesRead) return;
      watched.offset += bytesRead;
      const bytes = chunk.subarray(0, bytesRead);
      await this.consume(watched, bytes, readStart);
      watched.anchor = await readHandleAnchor(handle, watched.offset);
      watched.lastFailure = undefined;
    } catch (error) {
      watched.offset = snapshot.offset;
      watched.remainder = snapshot.remainder;
      watched.remainderOffset = snapshot.remainderOffset;
      watched.fileId = snapshot.fileId;
      watched.anchor = snapshot.anchor;
      watched.discardingOversize = snapshot.discardingOversize;
      watched.lastFailure = safeFailure(error);
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async consume(
    watched: WatchedLog,
    chunk: Buffer,
    readStart: number,
  ): Promise<void> {
    const combinedStart = watched.remainder.length
      ? watched.remainderOffset
      : readStart;
    const combined = watched.remainder.length
      ? Buffer.concat([watched.remainder, chunk])
      : chunk;
    let position = 0;

    if (watched.discardingOversize) {
      const newline = combined.indexOf(0x0a);
      if (newline === -1) {
        watched.remainder = Buffer.alloc(0);
        watched.remainderOffset = watched.offset;
        return;
      }
      watched.discardingOversize = false;
      position = newline + 1;
    }

    for (;;) {
      const newline = combined.indexOf(0x0a, position);
      if (newline === -1) break;
      const raw = stripCarriageReturn(combined.subarray(position, newline));
      await this.deliverLine(watched, raw, combinedStart + position);
      position = newline + 1;
    }

    const remainder = combined.subarray(position);
    if (remainder.length > this.maxLineBytes) {
      watched.remainder = Buffer.alloc(0);
      watched.remainderOffset = watched.offset;
      watched.discardingOversize = true;
    } else {
      watched.remainder = Buffer.from(remainder);
      watched.remainderOffset = combinedStart + position;
    }
  }

  private async deliverLine(
    watched: WatchedLog,
    raw: Buffer,
    lineOffset: number,
  ): Promise<void> {
    if (!raw.length) return;
    const bounded = raw.length > this.maxLineBytes
      ? Buffer.concat([
          raw.subarray(0, this.maxLineBytes),
          Buffer.from(" … [truncated]"),
        ])
      : raw;
    const deliveryId = `evt_file_${createHash("sha256")
      .update(watched.sourceId)
      .update("\n")
      .update(watched.normalizedPath)
      .update("\n")
      .update(watched.fileId)
      .update("\n")
      .update(String(lineOffset))
      .update("\n")
      .update(raw)
      .digest("base64url")}`;
    await this.onLine(
      bounded.toString("utf8"),
      {
        path: watched.path,
        sourceId: watched.sourceId,
        source: watched.source,
        service: watched.service,
        environment: watched.environment,
        repository: watched.repository,
      },
      deliveryId,
    );
    watched.lastActivityAt = new Date().toISOString();
  }

  private persist(): Promise<void> {
    const operation = this.persistence.then(async () => {
      for (const watched of this.watched.values()) {
        this.state.logs[watched.key] = {
          offset: watched.offset,
          remainderBase64: watched.remainder.length
            ? watched.remainder.toString("base64")
            : undefined,
          remainderOffset: watched.remainderOffset,
          fileId: watched.fileId,
          anchorBase64: watched.anchor.length
            ? watched.anchor.toString("base64")
            : undefined,
          discardingOversize: watched.discardingOversize || undefined,
          updatedAt: new Date().toISOString(),
        };
      }
      this.state.pausedSourceIds = [...this.pausedSourceIds];
      const path = resolve(this.cursorPath);
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(this.state)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, path);
    });
    this.persistence = operation.catch(() => undefined);
    return operation;
  }
}

function targetKey(target: LogTailTarget): string {
  return `${target.sourceId}\n${normalizePath(target.path)}`;
}

function normalizePath(value: string): string {
  const normalized = resolve(value).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function fileIdentity(metadata: {
  dev: number;
  ino: number;
  birthtimeMs: number;
}): string {
  return `${metadata.dev}:${metadata.ino}:${Math.trunc(metadata.birthtimeMs)}`;
}

function resetForReplacement(watched: WatchedLog, fileId: string): void {
  watched.fileId = fileId;
  watched.offset = 0;
  watched.remainder = Buffer.alloc(0);
  watched.remainderOffset = 0;
  watched.discardingOversize = false;
  watched.anchor = Buffer.alloc(0);
}

function stripCarriageReturn(value: Buffer): Buffer {
  return value.at(-1) === 0x0d ? value.subarray(0, -1) : value;
}

function validOffset(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function safeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `Log tail failed (${code}).` : "Log tail failed.";
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, value!));
}

async function readAnchor(path: string, offset: number): Promise<Buffer> {
  if (!offset) return Buffer.alloc(0);
  const handle = await open(path, "r");
  try {
    return readHandleAnchor(handle, offset);
  } finally {
    await handle.close();
  }
}

async function readHandleAnchor(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
): Promise<Buffer> {
  const length = Math.min(64, offset);
  if (!length) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(
    buffer,
    0,
    length,
    offset - length,
  );
  return Buffer.from(buffer.subarray(0, bytesRead));
}

async function anchorMatches(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  expected: Buffer,
): Promise<boolean> {
  if (offset < expected.length) return false;
  const current = Buffer.allocUnsafe(expected.length);
  const { bytesRead } = await handle.read(
    current,
    0,
    expected.length,
    offset - expected.length,
  );
  return bytesRead === expected.length && current.equals(expected);
}
