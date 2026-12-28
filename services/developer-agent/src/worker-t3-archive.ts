import {
  redactCredentials,
  type ArtifactCategory,
  type EngineSessionProgress,
  type EngineRunResult,
  type JobUpdate,
  type T3ArchivePending,
} from "@faultline/contracts";
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { uploadWorkerArtifact } from "./worker-io.js";
import type { BrokerRequest, ClaimedJob } from "./worker-support.js";
import {
  t3ArtifactUploads,
  t3LineageUpdate,
  t3ProgressArchivePending,
  t3ProgressArtifactUploads,
  t3ProgressLineageUpdate,
  t3ResultArchivePending,
} from "./t3-worker-support.js";

const MAX_T3_ARCHIVE_ATTEMPTS = 3;

export function uploadArtifactForJob(
  brokerRequest: BrokerRequest,
  job: ClaimedJob,
  category: ArtifactCategory,
  content: string,
  contentType: string,
  operationKeySuffix?: string,
  operationKeyOverride?: string,
): Promise<void> {
  return uploadWorkerArtifact({
    brokerRequest,
    job,
    category,
    content,
    contentType,
    operationKeySuffix,
    operationKeyOverride,
  });
}

export async function retryT3ArchivePending(input: {
  brokerRequest: BrokerRequest;
  job: ClaimedJob;
  pending: T3ArchivePending[];
  update(update: JobUpdate): Promise<unknown>;
  removeSpool?: (spoolPath: string) => Promise<void>;
}): Promise<void> {
  if (!input.pending.length) return;
  let remaining = [...input.pending];
  const sessionsWithLostEvidence = new Set<string>();
  const engineActivity = [...(input.job.engineActivity ?? [])].slice(-99);
  for (const entry of input.pending) {
    let content: string;
    try {
      content = await readFile(entry.spoolPath, "utf8");
      await uploadArtifactForJob(
        input.brokerRequest,
        input.job,
        entry.category,
        content,
        entry.contentType,
        undefined,
        entry.operationKey,
      );
    } catch (error) {
      const detail = redactCredentials(error instanceof Error ? error.message : String(error));
      const attempts = entry.attempts + 1;
      if (missingSpoolFile(error) || attempts >= MAX_T3_ARCHIVE_ATTEMPTS) {
        remaining = remaining.filter((candidate) => candidate.chunkId !== entry.chunkId);
        sessionsWithLostEvidence.add(entry.sessionId);
        engineActivity.push({
          id: `eng_evt_archive_lost_${entry.chunkId}`.slice(0, 200),
          occurredAt: new Date().toISOString(),
          kind: "warning",
          summary: `T3 archive evidence ${entry.chunkId} was quarantined after ${
            missingSpoolFile(error) ? "its spool file disappeared" : `${attempts} failed uploads`
          }. ${detail}`.slice(0, 20_000),
          threadId: entry.threadId,
        });
        await input.update({
          state: input.job.state,
          t3ArchivePending: remaining,
          engineActivity: engineActivity.slice(-100),
          message: "T3 archive evidence was quarantined visibly; remaining chunks will continue.",
        });
        await (input.removeSpool
          ? input.removeSpool(entry.spoolPath)
          : rm(entry.spoolPath, { force: true })).catch(() => undefined);
        continue;
      }
      const unfinished = remaining.map((candidate) => candidate.chunkId === entry.chunkId
        ? { ...candidate, attempts, lastError: detail.slice(0, 2_000) }
        : candidate);
      await input.update({
        state: input.job.state,
        t3ArchivePending: unfinished,
        message: "T3 archive retry failed; unfinished chunks remain durably pending.",
      });
      throw error;
    }

    // The broker checkpoint is the source of truth. Remove the uploaded
    // chunk from it before touching the spool file, so a crash can only
    // leave an idempotently re-uploadable file, never a missing pending file.
    remaining = remaining.filter((candidate) => candidate.chunkId !== entry.chunkId);
    const completedSessionIds = remaining.length === 0
      ? new Set(input.pending
          .map((candidate) => candidate.sessionId)
          .filter((sessionId) => !sessionsWithLostEvidence.has(sessionId)))
      : undefined;
    const completedLineage = completedSessionIds && input.job.t3Sessions
      ? {
          t3Sessions: input.job.t3Sessions.map((session) =>
            completedSessionIds.has(session.sessionId)
              ? { ...session, archiveComplete: true }
              : session),
        }
      : {};
    if (completedSessionIds && (!input.job.t3Sessions
      || [...completedSessionIds].some((sessionId) =>
        !input.job.t3Sessions?.some((session) => session.sessionId === sessionId)))) {
      throw new Error(
        "T3 archive cannot complete without the matching persisted lineage session.",
      );
    }
    await input.update({
      state: input.job.state,
      t3ArchivePending: remaining,
      ...completedLineage,
      message: "T3 archive chunk uploaded; durable pending checkpoint advanced.",
    });
    await (input.removeSpool
      ? input.removeSpool(entry.spoolPath)
      : rm(entry.spoolPath, { force: true })).catch(() => undefined);
  }
}

function missingSpoolFile(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

export async function uploadT3ArtifactsDurably(input: {
  jobId: string;
  engineId?: string;
  result: EngineRunResult;
  archiveSpoolRoot?: string;
  uploadArtifact(
    category: ArtifactCategory,
    content: string,
    contentType: string,
    operationKeySuffix: string,
  ): Promise<void>;
  update(update: JobUpdate): Promise<unknown>;
}): Promise<void> {
  try {
    await Promise.all(t3ArtifactUploads(input.result, input.uploadArtifact));
  } catch (error) {
    let pending: T3ArchivePending[] = [];
    let spoolFailure: string | undefined;
    try {
      pending = await t3ResultArchivePending(
        input.result,
        error,
        input.archiveSpoolRoot ?? defaultArchiveSpoolRoot(),
      );
    } catch (spoolError) {
      spoolFailure = redactCredentials(
        spoolError instanceof Error ? spoolError.message : String(spoolError),
      ).slice(0, 1_000);
    }
    await input.update({
      state: "verifying",
      message: spoolFailure
        ? `T3 archive upload failed and local spooling was unavailable (${spoolFailure}); canonical projections remain authoritative.`
        : "T3 archive upload failed; canonical projections are retained for retry.",
      engineId: input.result.t3Session ? "t3" : input.engineId,
      ...(input.result.sessionId ? { engineSessionId: input.result.sessionId } : {}),
      t3ArchivePending: pending,
      ...t3LineageUpdate(input.result, false),
    });
    throw error;
  }
}

export async function persistInterruptedT3Checkpoint(input: {
  brokerRequest: BrokerRequest;
  job: ClaimedJob;
  progress?: EngineSessionProgress;
}): Promise<JobUpdate> {
  if (!input.progress?.t3Session || !input.progress.t3Environment || !input.progress.t3Project) {
    return {
      state: "blocked",
      control: "operator",
      message: "The active T3 turn was interrupted; its retained session is paused and resumable.",
    };
  }
  const endedAt = new Date().toISOString();
  const interruptedProgress = {
    ...input.progress,
    status: "interrupted" as const,
    phase: "failed" as const,
    detail: "The active T3 turn was intentionally interrupted by the operator.",
    t3Session: {
      ...input.progress.t3Session,
      status: "interrupted" as const,
      active: true,
      archiveComplete: true,
      endedAt,
    },
  };
  try {
    await Promise.all(t3ProgressArtifactUploads(
      interruptedProgress,
      (category, content, contentType, suffix) => uploadArtifactForJob(
        input.brokerRequest,
        input.job,
        category,
        content,
        contentType,
        suffix,
      ),
    ));
    return interruptedCheckpointUpdate(input.job, interruptedProgress, []);
  } catch (error) {
    const pending = await t3ProgressArchivePending(
      interruptedProgress,
      error,
      defaultArchiveSpoolRoot(),
    ).catch(() => []);
    return interruptedCheckpointUpdate(input.job, interruptedProgress, pending);
  }
}

export async function uploadWorkerEvidence(input: {
  brokerRequest: BrokerRequest;
  job: ClaimedJob;
  manifest: string;
  patch: string;
  verificationOutput: string;
  result: EngineRunResult;
  engineId?: string;
  archiveSpoolRoot?: string;
  update(update: JobUpdate): Promise<unknown>;
}): Promise<void> {
  await Promise.all([
    uploadArtifactForJob(input.brokerRequest, input.job, "worktree-manifest", input.manifest, "application/json"),
    uploadArtifactForJob(input.brokerRequest, input.job, "patch", input.patch, "text/x-diff"),
    uploadArtifactForJob(input.brokerRequest, input.job, "engine-event-stream", input.result.eventStream, "application/x-ndjson"),
    uploadArtifactForJob(input.brokerRequest, input.job, "verification-output", input.verificationOutput, "application/json"),
    ...(input.result.consumption
      ? [uploadArtifactForJob(input.brokerRequest, input.job, "engine-consumption", JSON.stringify(input.result.consumption, null, 2), "application/json")]
      : []),
  ]);
  await uploadT3ArtifactsDurably({
    jobId: input.job.id,
    engineId: input.engineId ?? input.job.engineId,
    result: input.result,
    archiveSpoolRoot: input.archiveSpoolRoot,
    uploadArtifact: (category, content, contentType, operationKeySuffix) =>
      uploadArtifactForJob(
        input.brokerRequest,
        input.job,
        category,
        content,
        contentType,
        operationKeySuffix,
      ),
    update: input.update,
  });
}

function defaultArchiveSpoolRoot(): string {
  return resolve(process.env.FAULTLINE_T3_ARCHIVE_SPOOL_DIR ?? "./data/t3-archive-spool");
}

function interruptedCheckpointUpdate(
  job: ClaimedJob,
  progress: EngineSessionProgress,
  pending: T3ArchivePending[],
): JobUpdate {
  const cursor = progress.cursor ?? progress.t3Session?.cursor ?? 0;
  const syncedAt = new Date().toISOString();
  return {
    state: "blocked",
    control: "operator",
    message: pending.length
      ? "The active T3 turn was interrupted; the retained session is paused and its archive chunks are pending retry."
      : "The active T3 turn was interrupted; the retained session is paused and resumable.",
    engineId: "t3",
    engineSessionId: progress.sessionId,
    engineSessionResumable: true,
    ...(job.engineWorkspace ? { engineWorkspace: job.engineWorkspace } : {}),
    t3Automation: {
      ...(job.t3Automation ?? {}),
      mode: "paused",
      requestedBy: job.t3Automation?.requestedBy ?? "operator",
      requestedAt: job.t3Automation?.requestedAt ?? syncedAt,
      reason: job.t3Automation?.reason ?? "stop-now",
      cursor,
      gapDetected: progress.t3Session?.gapDetected ?? job.t3Automation?.gapDetected ?? false,
      lastSyncedAt: syncedAt,
    },
    ...t3ProgressLineageUpdate(progress, pending.length === 0),
    t3ArchivePending: pending,
  };
}
