import type { CommandExecutionResult } from "@faultline/agent-runtime";
import {
  redactCredentials,
  type EngineActivityEvent,
  type EngineRouteSelection,
  type Incident,
  type InvestigationJob,
  type StationPolicy,
  type T3SessionReference,
  type T3SyncUpdate,
} from "@faultline/contracts";
import { T3TransportError } from "./t3-client.js";
import {
  T3EngineAdapter,
  type T3RetainedSessionWatchRequest,
} from "./t3-engine.js";
import { t3ProgressArtifactUploads } from "./t3-worker-support.js";
import { captureWorktreeManifest, captureWorktreePatch } from "./verification.js";
import { uploadWorkerArtifact } from "./worker-io.js";
import { sha256Hex, type BrokerRequest } from "./worker-support.js";
import { measureWorktreeDiskUsage } from "./worktree-disk-usage.js";
import { retainedRouteEvent } from "./engine-execution.js";

const MAX_ACTIVE_SYNCS = 4;
const INITIAL_RETRY_DELAY_MS = 3_000;
const MAX_RETRY_DELAY_MS = 60_000;
const RETRY_TIMEOUT_MS = 60 * 60_000;

type JobDetail = InvestigationJob & { incident: Incident };

export class T3SyncManager {
  private readonly active = new Map<string, AbortController>();
  private readonly pending: string[] = [];
  private readonly timedOut = new Set<string>();
  private stopped = false;

  constructor(
    private readonly brokerRequest: BrokerRequest,
    private readonly engine: T3EngineAdapter,
    private readonly stationPolicy: () => StationPolicy | undefined,
    private readonly recoverRetainedRoute?: (
      session: T3SessionReference,
    ) => Promise<EngineRouteSelection>,
  ) {}

  track(runId: string): void {
    if (this.stopped
      || this.timedOut.has(runId)
      || this.active.has(runId)
      || this.pending.includes(runId)) return;
    this.pending.push(runId);
    this.drain();
  }

  reconcile(runIds: readonly string[]): void {
    const desired = new Set(runIds);
    for (const runId of desired) this.track(runId);
    for (const runId of this.active.keys()) {
      if (!desired.has(runId)) this.stop(runId);
    }
    for (const runId of [...this.pending]) {
      if (!desired.has(runId)) this.stop(runId);
    }
  }

  stop(runId?: string): void {
    if (runId) {
      this.timedOut.delete(runId);
      this.active.get(runId)?.abort();
      const index = this.pending.indexOf(runId);
      if (index >= 0) this.pending.splice(index, 1);
      return;
    }
    this.abortAll();
  }

  abortAll(): void {
    this.pending.length = 0;
    for (const controller of this.active.values()) controller.abort();
  }

  shutdown(): void {
    this.stopped = true;
    this.abortAll();
  }

  get activeCount(): number {
    return this.active.size;
  }

  async handleCommand(input: { runId: string; modelOptions?: true; modelId?: string; reasoningEffort?: string }): Promise<CommandExecutionResult> {
    if (input.modelOptions) {
      const session = retainedSession(await this.detail(input.runId));
      return { state: "succeeded", result: await this.engine.threadModelOptions(session.threadId) };
    }
    if (input.modelId) {
      await this.setModel(input.runId, { modelId: input.modelId, reasoningEffort: input.reasoningEffort });
      return { state: "succeeded", message: "Model updated on the existing T3 thread." };
    }
    this.track(input.runId);
    return { state: "succeeded", message: "On-demand T3 synchronization started for the retained run." };
  }

  async setModel(runId: string, selection: { modelId: string; reasoningEffort?: string }): Promise<void> {
    const detail = await this.detail(runId);
    const session = await this.engine.setThreadModel(retainedSession(detail), selection);
    await this.report(runId, {
      status: "syncing", syncedAt: new Date().toISOString(), t3Session: session,
      detail: "Model updated on the existing T3 thread. Synchronizing activity.",
    });
    this.track(runId);
  }

  private drain(): void {
    while (!this.stopped
      && this.active.size < MAX_ACTIVE_SYNCS
      && this.pending.length) {
      const runId = this.pending.shift()!;
      const controller = new AbortController();
      this.active.set(runId, controller);
      void this.run(runId, controller).finally(() => {
        if (this.active.get(runId) === controller) {
          this.active.delete(runId);
        }
        this.drain();
      });
    }
  }

  private async run(runId: string, controller: AbortController): Promise<void> {
    let retryDelayMs = INITIAL_RETRY_DELAY_MS;
    let failureStartedAt: number | undefined;
    while (!controller.signal.aborted) {
      let detail: JobDetail | undefined;
      try {
        detail = await this.detail(runId);
        const session = retainedSession(detail);
        const route = await retainedRoute(
          detail,
          session,
          this.recoverRetainedRoute,
        );
        await this.report(runId, {
          status: "syncing",
          syncedAt: new Date().toISOString(),
          detail: "Synchronizing retained T3 activity from the canonical cursor.",
        });
        const activity = [...(detail.engineActivity ?? [])];
        let workspaceCursor = -1;
        const watchController = new AbortController();
        const stopWatch = () => watchController.abort();
        controller.signal.addEventListener("abort", stopWatch, { once: true });
        try {
          await this.engine.watchRetainedSession({
            runId,
            workingDirectory: session.worktreePath,
            route,
            session,
            settings: this.stationPolicy()?.engineSettings,
            signal: watchController.signal,
            onActivity: async (event) => {
              mergeActivity(activity, event);
              await this.report(runId, {
                status: "syncing",
                syncedAt: new Date().toISOString(),
                engineActivity: [...activity],
              });
            },
            onSessionProgress: async (progress) => {
              await Promise.all(t3ProgressArtifactUploads(
                progress,
                (category, content, contentType, operationKeySuffix) =>
                  uploadWorkerArtifact({
                    brokerRequest: this.brokerRequest,
                    job: detail!,
                    category,
                    content,
                    contentType,
                    operationKeySuffix,
                  }),
              ));
              const cursor = progress.cursor ?? progress.t3Session?.cursor ?? 0;
              const captureWorkspace = cursor !== workspaceCursor
                && (progress.phase === "synchronized"
                  || progress.phase === "completed");
              const workspace = captureWorkspace
                ? await workspaceEvidence(detail!, session, watchController.signal)
                : undefined;
              if (captureWorkspace) workspaceCursor = cursor;
              const replayGap = progress.t3Session?.gapDetected === true;
              await this.report(runId, {
                status: "current",
                syncedAt: new Date().toISOString(),
                ...(replayGap
                  ? {
                      detail: "Sync is current. Earlier activity was recovered from a canonical snapshot, so historical event continuity is not guaranteed.",
                    }
                  : {}),
                engineActivity: [...activity],
                ...(progress.t3Environment
                  ? { t3Environment: progress.t3Environment }
                  : {}),
                ...(progress.t3Project
                  ? { t3Project: progress.t3Project }
                  : {}),
                ...(progress.t3Session
                  ? { t3Session: progress.t3Session }
                  : {}),
                ...workspace,
              });
            },
          } satisfies T3RetainedSessionWatchRequest);
        } finally {
          watchController.abort();
          controller.signal.removeEventListener("abort", stopWatch);
        }
        if (controller.signal.aborted) return;
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        const failure = redactCredentials(
          error instanceof Error
            ? error.message
            : "Retained T3 synchronization failed.",
        ).slice(0, 1_000);
        failureStartedAt ??= Date.now();
        const timedOut = Date.now() - failureStartedAt >= RETRY_TIMEOUT_MS;
        await this.report(runId, {
          status: timedOut
            ? "error"
            : error instanceof T3TransportError ? "offline" : "error",
          syncedAt: new Date().toISOString(),
          detail: timedOut
            ? `T3 synchronization stopped after one hour of retries. Close and reopen this run to retry. Last failure: ${failure}`.slice(0, 1_000)
            : failure,
        }).catch(() => undefined);
        if (timedOut) {
          this.timedOut.add(runId);
          return;
        }
        await delay(Math.min(
          retryDelayMs,
          RETRY_TIMEOUT_MS - (Date.now() - failureStartedAt),
        ), controller.signal);
        retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
      }
    }
  }

  private async detail(runId: string): Promise<JobDetail> {
    const response = await this.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(runId)}/workspace`,
    );
    if (!response.ok) {
      throw new Error(`Unable to load the retained T3 workspace (${response.status}).`);
    }
    const value = await response.json() as {
      job: InvestigationJob;
      incident: Incident;
    };
    return { ...value.job, incident: value.incident };
  }

  private async report(runId: string, update: T3SyncUpdate): Promise<void> {
    const response = await this.brokerRequest(
      `/api/agent/jobs/${encodeURIComponent(runId)}/t3-sync`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
      },
    );
    if (!response.ok) {
      throw new Error(`Unable to persist T3 synchronization (${response.status}).`);
    }
  }
}

function retainedSession(job: InvestigationJob): T3SessionReference {
  const session = [...(job.t3Sessions ?? [])].reverse().find((candidate) =>
    candidate.threadId === job.t3ThreadId
    || candidate.sessionId === job.engineSessionId);
  if (!session) {
    throw new Error("The retained T3 session lineage is unavailable.");
  }
  return session;
}

async function retainedRoute(
  job: InvestigationJob,
  session: T3SessionReference,
  recover?: (session: T3SessionReference) => Promise<EngineRouteSelection>,
): Promise<EngineRouteSelection> {
  const route = retainedRouteEvent({ ...job, engineSessionId: session.sessionId, t3Sessions: [session] });
  if (!route && recover) return recover(session);
  if (!route || route.selection.adapterId !== "t3") {
    throw new Error("The retained T3 route selection is unavailable.");
  }
  return route.selection;
}

function mergeActivity(
  activity: EngineActivityEvent[],
  event: EngineActivityEvent,
): void {
  const existing = activity.findIndex((candidate) => candidate.id === event.id);
  if (existing >= 0) activity[existing] = event;
  else activity.push(event);
  while (activity.length > 100) activity.shift();
}

async function workspaceEvidence(
  job: InvestigationJob,
  session: T3SessionReference,
  signal: AbortSignal,
): Promise<Pick<T3SyncUpdate, "manifest" | "patchDigest" | "diskUsageBytes" | "diskUsageObservedAt">> {
  const diskUsage = await measureWorktreeDiskUsage(session.worktreePath, { signal });
  if (signal.aborted) return {};
  const baseline = job.engineWorkspace?.baselineRevision;
  if (!baseline) return diskUsage;
  const manifest = await captureWorktreeManifest(
    session.worktreePath,
    baseline,
    job.manifest?.preexistingFiles ?? [],
  );
  const patch = await captureWorktreePatch(
    session.worktreePath,
    baseline,
    manifest,
  );
  return { manifest, patchDigest: sha256Hex(patch), ...diskUsage };
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, milliseconds);
    const abort = () => done();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve();
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
