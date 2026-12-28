import {
  EngineFailureStatusSchema,
  redactCredentials,
  type EngineSessionProgress,
  type ArtifactCategory,
  type EngineRunResult,
  type T3ArchivePending,
  type InvestigationJob,
  type JobUpdate,
  type VerificationResult,
  type VerificationAttempt,
  type WorktreeManifest,
} from "@faultline/contracts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  retainedEngineWorkspace,
  sha256Hex,
  type ClaimedJob,
} from "./worker-support.js";

export const T3_ARCHIVE_CHUNK_BYTES = 9_500_000;

interface T3ArchiveChunk {
  pending: T3ArchivePending;
  content: string;
}

export function t3LineageUpdate(
  result: EngineRunResult,
  archiveComplete = result.t3Session?.archiveComplete ?? true,
): Pick<
  JobUpdate,
  "t3Environment" | "t3Project" | "t3ThreadId" | "t3EventCursor" | "t3Sessions"
> {
  if (!result.t3Session || !result.t3Environment || !result.t3Project) return {};
  return {
    t3Environment: result.t3Environment,
    t3Project: result.t3Project,
    t3ThreadId: result.t3Session.threadId,
    t3EventCursor: result.t3Session.cursor,
    t3Sessions: [{ ...result.t3Session, archiveComplete }],
  };
}

export function t3ProgressLineageUpdate(
  progress: EngineSessionProgress,
  archiveComplete = progress.t3Session?.archiveComplete ?? true,
): Pick<
  JobUpdate,
  "t3Environment" | "t3Project" | "t3ThreadId" | "t3EventCursor" | "t3Sessions"
> {
  if (!progress.t3Session || !progress.t3Environment || !progress.t3Project) return {};
  return {
    t3Environment: progress.t3Environment,
    t3Project: progress.t3Project,
    t3ThreadId: progress.t3Session.threadId,
    t3EventCursor: progress.cursor ?? progress.t3Session.cursor,
    t3Sessions: [{ ...progress.t3Session, archiveComplete }],
  };
}

export function t3ProgressArtifactUploads(
  progress: EngineSessionProgress,
  upload: (
    category: ArtifactCategory,
    content: string,
    contentType: string,
    operationKeySuffix: string,
  ) => Promise<void>,
): Promise<void>[] {
  const sessionId = progress.sessionId ?? progress.t3Session?.sessionId ?? "unknown";
  const threadId = progress.t3Session?.threadId ?? sessionId;
  const captureGeneration = progress.t3Session?.captureGeneration ?? `legacy_${sessionId}`;
  const cursor = progress.cursor ?? progress.t3Session?.cursor ?? 0;
  return archiveProgressChunks(progress, sessionId, threadId, captureGeneration, cursor).flatMap((chunk) => [
    upload(
      chunk.pending.category,
      chunk.content,
      chunk.pending.contentType,
      archiveOperationSuffix(chunk.pending),
    ),
  ]);
}

export async function t3ProgressArchivePending(
  progress: EngineSessionProgress,
  error: unknown,
  spoolRoot: string,
): Promise<T3ArchivePending[]> {
  const sessionId = progress.sessionId ?? progress.t3Session?.sessionId ?? "unknown";
  const threadId = progress.t3Session?.threadId ?? sessionId;
  const captureGeneration = progress.t3Session?.captureGeneration ?? `legacy_${sessionId}`;
  const cursor = progress.cursor ?? progress.t3Session?.cursor ?? 0;
  const chunks = archiveProgressChunks(progress, sessionId, threadId, captureGeneration, cursor);
  return materializePendingChunks(chunks, spoolRoot, error);
}

export async function t3ResultArchivePending(
  result: EngineRunResult,
  error: unknown,
  spoolRoot: string,
): Promise<T3ArchivePending[]> {
  const sessionId = result.sessionId ?? result.t3Session?.sessionId ?? "unknown";
  const threadId = result.t3Session?.threadId ?? sessionId;
  const captureGeneration = result.t3Session?.captureGeneration ?? `legacy_${sessionId}`;
  const cursor = result.t3Session?.cursor ?? 0;
  return materializePendingChunks(
    archiveResultChunks(result, sessionId, threadId, captureGeneration, cursor),
    spoolRoot,
    error,
  );
}

function archiveProgressChunks(
  progress: EngineSessionProgress,
  sessionId: string,
  threadId: string,
  captureGeneration: string,
  cursor: number,
): T3ArchiveChunk[] {
  const rollup = progress.t3Session && progress.t3Environment && progress.t3Project
    ? JSON.stringify({
        environment: progress.t3Environment,
        project: progress.t3Project,
        session: progress.t3Session,
        status: progress.status,
        phase: progress.phase,
        cursor: progress.cursor,
        detail: progress.detail ? redactCredentials(progress.detail) : undefined,
      })
    : undefined;
  return [
    ...(progress.t3Transcript
      ? archiveNdjsonChunks("t3-transcript", sessionId, threadId, captureGeneration, cursor, redactCredentials(progress.t3Transcript))
      : []),
    ...(progress.t3OrchestrationEvents
      ? archiveNdjsonChunks("t3-orchestration-events", sessionId, threadId, captureGeneration, cursor, redactCredentials(progress.t3OrchestrationEvents))
      : []),
    ...(rollup
      ? archiveNdjsonChunks("t3-session-rollup", sessionId, threadId, captureGeneration, cursor, rollup, "application/json")
      : []),
  ];
}

function archiveResultChunks(
  result: EngineRunResult,
  sessionId: string,
  threadId: string,
  captureGeneration: string,
  cursor: number,
): T3ArchiveChunk[] {
  const rollup = t3SessionRollup(result);
  return [
    ...(result.t3Transcript
      ? archiveNdjsonChunks("t3-transcript", sessionId, threadId, captureGeneration, cursor, redactCredentials(result.t3Transcript))
      : []),
    ...(result.t3OrchestrationEvents
      ? archiveNdjsonChunks("t3-orchestration-events", sessionId, threadId, captureGeneration, cursor, redactCredentials(result.t3OrchestrationEvents))
      : []),
    ...(rollup
      ? archiveNdjsonChunks("t3-session-rollup", sessionId, threadId, captureGeneration, cursor, rollup, "application/json")
      : []),
  ];
}

function archiveNdjsonChunks(
  category: T3ArchivePending["category"],
  sessionId: string,
  threadId: string,
  captureGeneration: string,
  cursor: number,
  content: string,
  contentType = "application/x-ndjson",
): T3ArchiveChunk[] {
  const lines = content.split("\n").filter(Boolean);
  if (!lines.length) return [];
  const groups: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  let currentStart: number | undefined;
  let currentEnd: number | undefined;
  for (const line of lines) {
    const lineSequence = sequenceForLine(line);
    const candidateCount = current.length + 1;
    const candidateStart = currentStart === undefined
      ? lineSequence ?? cursor
      : Math.min(currentStart, lineSequence ?? currentStart);
    const candidateEnd = currentEnd === undefined
      ? lineSequence ?? cursor
      : Math.max(currentEnd, lineSequence ?? currentEnd);
    const header = chunkHeader({
      category,
      sessionId,
      threadId,
      captureGeneration,
      cursor,
      chunkIndex: groups.length,
      startSequence: candidateStart,
      endSequence: candidateEnd,
      recordCount: candidateCount,
    });
    const candidateBytes = Buffer.byteLength(header) + 1 + currentBytes
      + Buffer.byteLength(line) + 1;
    if (candidateBytes > T3_ARCHIVE_CHUNK_BYTES && current.length) {
      groups.push(current);
      current = [line];
      const single = `${chunkHeader({
        category,
        sessionId,
        threadId,
        captureGeneration,
        cursor,
        chunkIndex: groups.length,
        startSequence: lineSequence ?? cursor,
        endSequence: lineSequence ?? cursor,
        recordCount: 1,
      })}\n${line}\n`;
      if (Buffer.byteLength(single) > T3_ARCHIVE_CHUNK_BYTES) {
        throw new Error(`T3 ${category} record exceeds the ${T3_ARCHIVE_CHUNK_BYTES}-byte archive chunk limit.`);
      }
      currentBytes = Buffer.byteLength(line) + 1;
      currentStart = lineSequence ?? cursor;
      currentEnd = lineSequence ?? cursor;
      continue;
    }
    if (candidateBytes > T3_ARCHIVE_CHUNK_BYTES) {
      throw new Error(`T3 ${category} record exceeds the ${T3_ARCHIVE_CHUNK_BYTES}-byte archive chunk limit.`);
    }
    current.push(line);
    currentBytes = currentBytes + Buffer.byteLength(line) + 1;
    currentStart = candidateStart;
    currentEnd = candidateEnd;
  }
  if (current.length) groups.push(current);
  const chunkCount = groups.length;
  return groups.map((records, chunkIndex) => {
    const range = sequenceRange(records, cursor);
    const contentValue = `${chunkHeader({
      category,
      sessionId,
      threadId,
      captureGeneration,
      cursor,
      chunkIndex,
      startSequence: range.start,
      endSequence: range.end,
      recordCount: records.length,
    })}\n${records.join("\n")}\n`;
    const sha256 = sha256Hex(contentValue);
    const operationKey = `t3:${archiveIdentityHash({
      threadId,
      sessionId,
      captureGeneration,
      category,
      chunkIndex,
      startSequence: range.start,
      endSequence: range.end,
    })}:${category}:${chunkIndex}:${range.start}-${range.end}`;
    return {
      content: contentValue,
      pending: {
        chunkId: `t3chunk_${sha256.slice(0, 32)}`,
        operationKey,
        category,
        contentType,
        sessionId,
        threadId,
        captureGeneration,
        cursor,
        startSequence: range.start,
        endSequence: range.end,
        chunkIndex,
        chunkCount,
        byteLength: Buffer.byteLength(contentValue),
        sha256,
        spoolPath: "pending",
        createdAt: new Date().toISOString(),
        attempts: 1,
      },
    };
  });
}

function sequenceForLine(line: string): number | undefined {
  try {
    const value = JSON.parse(line) as { sequence?: unknown; cursor?: unknown };
    return typeof value.sequence === "number" && Number.isInteger(value.sequence)
      ? value.sequence
      : typeof value.cursor === "number" && Number.isInteger(value.cursor)
        ? value.cursor
        : undefined;
  } catch {
    return undefined;
  }
}

async function materializePendingChunks(
  chunks: T3ArchiveChunk[],
  spoolRoot: string,
  error: unknown,
): Promise<T3ArchivePending[]> {
  const lastError = redactCredentials(error instanceof Error ? error.message : String(error)).slice(0, 2_000);
  const first = chunks[0]?.pending;
  const directory = join(
    spoolRoot,
    "t3",
    safeSpoolId(first?.threadId ?? first?.sessionId ?? "unknown"),
    safeSpoolId(first?.sessionId ?? "unknown"),
    safeSpoolId(first?.captureGeneration ?? "legacy"),
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return Promise.all(chunks.map(async (chunk) => {
    const spoolPath = join(directory, `${chunk.pending.chunkId}.ndjson`);
    await writeFile(spoolPath, chunk.content, { encoding: "utf8", mode: 0o600 });
    return {
      ...chunk.pending,
      spoolPath,
      lastError,
    };
  }));
}

function chunkHeader(input: Record<string, unknown>): string {
  return JSON.stringify({ _faultlineT3Chunk: 1, ...input });
}

function sequenceRange(records: string[], fallback: number): { start: number; end: number } {
  const sequences = records.flatMap((line) => {
    try {
      const value = JSON.parse(line) as { sequence?: unknown; cursor?: unknown };
      return typeof value.sequence === "number" && Number.isInteger(value.sequence)
        ? [value.sequence]
        : typeof value.cursor === "number" && Number.isInteger(value.cursor)
          ? [value.cursor]
          : [];
    } catch {
      return [];
    }
  });
  return {
    start: sequences[0] ?? fallback,
    end: sequences.at(-1) ?? fallback,
  };
}

function archiveOperationSuffix(pending: T3ArchivePending): string {
  return `t3-${archiveIdentityHash({
    threadId: pending.threadId ?? pending.sessionId,
    sessionId: pending.sessionId,
    captureGeneration: pending.captureGeneration ?? "legacy",
    category: pending.category,
    chunkIndex: pending.chunkIndex,
    startSequence: pending.startSequence,
    endSequence: pending.endSequence,
  })}-chunk-${pending.chunkIndex}-${pending.sha256.slice(0, 16)}`;
}

function archiveIdentityHash(input: {
  threadId: string;
  sessionId: string;
  captureGeneration: string;
  category: string;
  chunkIndex: number;
  startSequence: number;
  endSequence: number;
}): string {
  return sha256Hex(JSON.stringify(input)).slice(0, 40);
}

function safeSpoolId(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 180);
}

export function engineFailureUpdate(
  error: unknown,
): Pick<JobUpdate, "engineFailure"> {
  const candidate = error && typeof error === "object"
    ? (error as { engineFailure?: unknown }).engineFailure
    : undefined;
  const parsed = EngineFailureStatusSchema.safeParse(candidate);
  if (!parsed.success) return {};
  return {
    engineFailure: {
      ...parsed.data,
      detail: redactCredentials(parsed.data.detail).slice(0, 2_000),
    },
  };
}

export function pausedT3State(
  previous: InvestigationJob["t3Automation"] | undefined,
  result: EngineRunResult,
): NonNullable<InvestigationJob["t3Automation"]> {
  const now = new Date().toISOString();
  return {
    mode: "paused",
    requestedBy: previous?.requestedBy ?? "operator",
    requestedAt: previous?.requestedAt ?? now,
    reason: previous?.reason ?? "operator",
    cursor: result.t3Session?.cursor ?? previous?.cursor ?? 0,
    gapDetected: previous?.gapDetected ?? false,
    lastSyncedAt: now,
  };
}

export function t3SessionRollup(result: EngineRunResult): string | undefined {
  if (!result.t3Session || !result.t3Environment || !result.t3Project) return undefined;
  return JSON.stringify({
    environment: result.t3Environment,
    project: result.t3Project,
    session: result.t3Session,
    finalResponse: redactCredentials(result.finalResponse).slice(0, 20_000),
  });
}

export function t3ArtifactUploads(
  result: EngineRunResult,
  upload: (
    category: ArtifactCategory,
    content: string,
    contentType: string,
    operationKeySuffix: string,
  ) => Promise<void>,
): Promise<void>[] {
  const sessionId = result.sessionId ?? result.t3Session?.sessionId ?? "unknown";
  const threadId = result.t3Session?.threadId ?? sessionId;
  const captureGeneration = result.t3Session?.captureGeneration ?? `legacy_${sessionId}`;
  const cursor = result.t3Session?.cursor ?? 0;
  return archiveResultChunks(result, sessionId, threadId, captureGeneration, cursor).map((chunk) =>
    upload(
      chunk.pending.category,
      chunk.content,
      chunk.pending.contentType,
      archiveOperationSuffix(chunk.pending),
    ));
}

export async function pauseT3AtBoundary(input: {
  update(update: JobUpdate): Promise<unknown>;
  engineId: string;
  engineSessionId?: string;
  engineSessionResumable: boolean;
  engineWorkspace: ReturnType<typeof retainedEngineWorkspace>;
  manifest: WorktreeManifest;
  verification: VerificationResult;
  verificationAttempts: VerificationAttempt[];
  previousAutomation: InvestigationJob["t3Automation"] | undefined;
  result: EngineRunResult;
}): Promise<void> {
  await input.update({
    state: "blocked",
    message: "T3 automation is paused at the verified worktree boundary; resume automation to continue.",
    engineId: input.engineId,
    engineSessionId: input.engineSessionId,
    engineSessionResumable: input.engineSessionResumable,
    engineWorkspace: input.engineWorkspace,
    manifest: input.manifest,
    verification: input.verification,
    verificationAttempts: input.verificationAttempts,
    t3Automation: pausedT3State(input.previousAutomation, input.result),
    ...t3LineageUpdate(input.result),
  });
}

export type T3ArtifactUpload = (
  job: ClaimedJob,
  category: ArtifactCategory,
  content: string,
  contentType: string,
) => Promise<void>;
