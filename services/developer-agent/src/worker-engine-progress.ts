import type {
  ArtifactCategory,
  EngineActivityEvent,
  EngineAdapter,
  EngineRouteEvent,
  EngineSessionProgress,
  JobUpdate,
} from "@faultline/contracts";
import { redactCredentials } from "@faultline/contracts";
import { createEngineActivityPublisher } from "./engine-activity.js";
import type { RoutedEngineRequest } from "./engine-router.js";
import {
  retainedEngineWorkspace,
  type ActiveJob,
} from "./worker-support.js";
import {
  t3ProgressArtifactUploads,
  t3ProgressArchivePending,
  t3ProgressLineageUpdate,
} from "./t3-worker-support.js";

const PREPARED_WORKTREE_ASSERTION_INTERVAL_MS = 30_000;

export function createWorkerEngineCallbacks(input: {
  activeJobs: Map<string, ActiveJob>;
  jobId: string;
  workerId: string;
  retainedAt: string;
  baselineRevision(): string;
  existingRoutes?: EngineRouteEvent[];
  archiveSpoolRoot?: string;
  existingActivity: readonly EngineActivityEvent[];
  update(update: JobUpdate, signal?: AbortSignal): Promise<unknown>;
  uploadArtifact(
    category: ArtifactCategory,
    content: string,
    contentType: string,
    operationKeySuffix?: string,
  ): Promise<void>;
  assertPolicyCurrent(): void;
  assertPreparedWorktree(): Promise<void>;
}): Pick<
  RoutedEngineRequest,
  "onActivity" | "onAdapterSelected" | "onRouteSelected" | "onSessionProgress"
> {
  const workspace = () => retainedEngineWorkspace(
    input.workerId,
    input.retainedAt,
    input.baselineRevision(),
  );
  // Activity is delivered inside the T3 event loop, so it queues without
  // waiting for the paced request. Each update carries the whole recent
  // activity list, so a failed request is repaired by the next one.
  const onActivity = createEngineActivityPublisher(
    input.existingActivity,
    async (update) => {
      void input.update({
        ...update,
        ...(update.engineSessionId ? { engineWorkspace: workspace() } : {}),
      }).catch(() => undefined);
    },
  );
  let lastPreparedWorktreeAssertionAt = 0;
  const routes = new Map((input.existingRoutes ?? []).map(event => [event.eventId, event]));

  return {
    onActivity,
    onRouteSelected: async (event) => {
      routes.set(event.eventId, event);
      await input.update({ state: "running-engine", engineRoutes: [...routes.values()].slice(-50) });
    },
    onAdapterSelected: async (adapter: EngineAdapter) => {
      const active = input.activeJobs.get(input.jobId);
      if (active) active.engine = adapter;
      await input.update({
        state: "running-engine",
        engineId: adapter.id,
        engineSessionResumable: adapter.supportsSessionResume === true,
        engineWorkspace: workspace(),
      });
    },
    onSessionProgress: async (
      progress: EngineSessionProgress,
      signal?: AbortSignal,
    ) => {
      const active = input.activeJobs.get(input.jobId);
      if (active) active.engineTurn = progress.status === "running";
      if (active) active.lastSessionProgress = progress;
      const lineageUpdate = t3ProgressLineageUpdate(progress);
      const sessionIdentity = progress.t3Session && progress.t3Environment && progress.t3Project
        ? {
            t3Environment: progress.t3Environment,
            t3Project: progress.t3Project,
            t3ThreadId: progress.t3Session.threadId,
          }
        : {};
      await input.update({
        state: "running-engine",
        message: progress.detail
          ? redactCredentials(progress.detail).slice(0, 2_000)
          : `T3 ${progress.phase ?? "session"} progress persisted.`,
        engineId: progress.adapterId,
        engineSessionId: progress.sessionId,
        engineSessionResumable: true,
        engineWorkspace: workspace(),
        ...sessionIdentity,
        ...(progress.engineFailure ? { engineFailure: progress.engineFailure } : {}),
      } satisfies JobUpdate);
      try {
        await Promise.all(t3ProgressArtifactUploads(
          progress,
          (category, content, contentType, operationKeySuffix) =>
            input.uploadArtifact(category, content, contentType, operationKeySuffix),
        ));
        await input.update({
          state: "running-engine",
          ...lineageUpdate,
          t3ArchivePending: [],
        }, signal);
      } catch (error) {
        // The cursor and archive checkpoint are committed together. If an
        // upload fails, the broker retains the exact canonical projections
        // for an independent retry rather than advancing an unverifiable
        // high-watermark.
        await input.update({
          state: "running-engine",
          t3ArchivePending: await t3ProgressArchivePending(
            progress,
            error,
            input.archiveSpoolRoot
              ?? process.env.FAULTLINE_T3_ARCHIVE_SPOOL_DIR
              ?? "./data/t3-archive-spool",
          ),
          ...t3ProgressLineageUpdate(progress, false),
          message: "T3 archive upload is pending durable retry; execution evidence is retained.",
        });
      }
      if (progress.phase === "synchronized") {
        const now = Date.now();
        if (
          now - lastPreparedWorktreeAssertionAt
            >= PREPARED_WORKTREE_ASSERTION_INTERVAL_MS
        ) {
          await input.assertPreparedWorktree();
          lastPreparedWorktreeAssertionAt = now;
        }
      }
    },
  };
}
