import { randomUUID } from "node:crypto";
import { observeT3ThreadState } from "./t3-project-session.js";
import {
  type EngineRouteSelection,
  type EngineRunRequest,
  type EngineSessionProgress,
  type T3EnvironmentReference,
  type T3ProjectReference,
  type T3SessionReference,
} from "@faultline/contracts";
import {
  T3ContractError,
  T3DependencyError,
  isT3SettlementConflict,
  T3StreamEndedError,
  T3TransportError,
  type T3ThreadProjection,
  type T3ThreadSnapshot,
  type T3ThreadStreamItem,
  type T3Transport,
} from "./t3-client.js";
import {
  observeProjection,
  prefixT3ThreadTitle,
  terminalRunOf,
  type ActiveT3Session,
  type T3Capture,
} from "./t3-engine-support.js";
import { heldQueuedRuns, latestExecutedRun, latestRun, t3ThreadBusy, t3ThreadSettled } from "./t3-projection.js";

export interface T3RetainedSessionWatchRequest {
  runId: string;
  workingDirectory: string;
  route: EngineRouteSelection;
  session: T3SessionReference;
  settings?: EngineRunRequest["settings"];
  signal: AbortSignal;
  onActivity?: EngineRunRequest["onActivity"];
  onSessionProgress?: EngineRunRequest["onSessionProgress"];
}

interface WatchContext {
  input: T3RetainedSessionWatchRequest;
  active: ActiveT3Session;
  environment: T3EnvironmentReference;
  project: T3ProjectReference;
  capture: T3Capture;
}

interface WatchDependencies {
  transport: T3Transport;
  now(): string;
  ensureEnvironment(): Promise<T3EnvironmentReference>;
  consumeItem(
    context: WatchContext,
    item: T3ThreadStreamItem,
    options: {
      replayRequested: boolean;
      replayCursor: number;
      stopAtSynchronized: boolean;
    },
  ): Promise<unknown>;
  emitProgress(
    input: T3RetainedSessionWatchRequest,
    active: ActiveT3Session,
    environment: T3EnvironmentReference,
    project: T3ProjectReference,
    capture: T3Capture,
    status: T3SessionReference["status"],
    phase: EngineSessionProgress["phase"],
  ): Promise<void>;
  dispatchTracked(
    active: ActiveT3Session,
    command: Record<string, unknown>,
  ): Promise<number>;
}

export async function watchRetainedT3Session(
  input: T3RetainedSessionWatchRequest,
  dependencies: WatchDependencies,
): Promise<void> {
  const environment = await dependencies.ensureEnvironment();
  if (environment.capabilities.threadSettlement !== true) {
    throw new T3DependencyError(
      "T3 does not advertise threadSettlement; retained-session synchronization cannot guarantee automatic settlement.",
    );
  }
  const found = await findT3ThreadSession(
    dependencies.transport,
    dependencies.now,
    input.session.threadId,
    input.route,
    {
      cursor: input.session.cursor,
      t3Session: input.session,
      settings: input.settings,
    },
  );
  if (!found) {
    throw new T3ContractError(
      `T3 thread ${input.session.threadId} is unavailable for synchronization.`,
    );
  }
  const active = found;
  active.captureGeneration = `capture_${randomUUID()}`;
  const project: T3ProjectReference = {
    environmentId: environment.environmentId,
    projectId: active.projectId,
    workspaceRoot: input.workingDirectory,
    observedAt: dependencies.now(),
  };
  const capture: T3Capture = {
    eventStream: [],
    orchestrationEvents: [],
    transcript: [],
    eventKeys: new Set(),
    messageIndexes: new Map(),
  };
  if (found.snapshot) observeProjection(capture, found.snapshot);
  let settledRunId: string | undefined;
  while (!input.signal.aborted) {
    try {
      const stream = dependencies.transport.subscribeThread(
        active.threadId,
        active.cursor > 0 ? active.cursor : undefined,
        input.signal,
        { keepAlive: true },
      );
      // Replayed events show the thread as it was; settlement waits for the
      // replay to finish and then follows live events.
      let live = false;
      for await (const item of stream) {
        input.signal.throwIfAborted();
        if (item.kind === "synchronized") {
          live = true;
          const current = capture.projection
            ?? (await dependencies.transport.getThread(active.threadId)).projection;
          await prefixT3ThreadTitle(active, current, dependencies.dispatchTracked);
          active.turnId = latestRun(current)?.id;
          observeT3ThreadState(active, current);
          settledRunId = await settleExternalTurnIfNeeded(
            active,
            current,
            settledRunId,
            dependencies,
          );
          await dependencies.emitProgress(
            input,
            active,
            environment,
            project,
            capture,
            watchSessionStatus(current),
            "synchronized",
          );
          continue;
        }
        await dependencies.consumeItem({
          input,
          active,
          environment,
          project,
          capture,
        }, item, {
          replayRequested: active.cursor > 0,
          replayCursor: active.cursor,
          stopAtSynchronized: true,
        });
        const current = capture.projection;
        if (current && live) {
          settledRunId = await settleExternalTurnIfNeeded(
            active,
            current,
            settledRunId,
            dependencies,
          );
          if (terminalRunOf(current) && !t3ThreadBusy(current)) {
            await dependencies.emitProgress(
              input,
              active,
              environment,
              project,
              capture,
              watchSessionStatus(current),
              "completed",
            );
          }
        }
      }
      throw new T3StreamEndedError(
        "T3 retained-session synchronization ended unexpectedly.",
      );
    } catch (error) {
      if (input.signal.aborted) return;
      if (!(error instanceof T3TransportError
        || error instanceof T3StreamEndedError)) throw error;
      throw error;
    }
  }
}

export async function findT3ThreadSession(
  transport: T3Transport,
  now: () => string,
  threadId: string,
  route: EngineRouteSelection,
  input: {
    cursor?: number;
    t3Session?: T3SessionReference;
    settings?: EngineRunRequest["settings"];
  },
): Promise<(ActiveT3Session & { snapshot?: T3ThreadSnapshot }) | undefined> {
  const snapshot = await transport.getThread(threadId);
  const thread = snapshot.projection.thread;
  const cursor = Math.min(
    input.t3Session?.cursor ?? input.cursor ?? 0,
    snapshot.snapshotSequence,
  );
  const active: ActiveT3Session & { snapshot?: T3ThreadSnapshot } = {
    threadId,
    projectId: thread.projectId,
    captureGeneration: input.t3Session?.captureGeneration ?? `capture_${randomUUID()}`,
    route,
    cursor,
    startedAt: input.t3Session?.startedAt ?? now(),
    turnId: latestRun(snapshot.projection)?.id,
    runtimeMode: thread.runtimeMode
      ?? input.t3Session?.runtimeMode
      ?? "full-access",
    interactionMode: thread.interactionMode
      ?? input.t3Session?.interactionMode
      ?? "default",
    commandLedger: input.t3Session?.commandLedger
      ? [...input.t3Session.commandLedger]
      : [],
    cursorState: input.t3Session?.cursorState,
    gapDetected: input.t3Session?.gapDetected,
    snapshotResetFromCursor: input.t3Session?.snapshotResetFromCursor,
    snapshotResetAt: input.t3Session?.snapshotResetAt,
    snapshotResetReason: input.t3Session?.snapshotResetReason,
    archiveComplete: input.t3Session?.archiveComplete,
    ...(input.t3Session?.usage
      ? { usage: input.t3Session.usage, usageBaseline: input.t3Session.usage }
      : {}),
    usageFromSequence: cursor,
    snapshot,
  };
  observeT3ThreadState(active, snapshot.projection);
  return active;
}

async function settleExternalTurnIfNeeded(
  active: ActiveT3Session,
  projection: T3ThreadProjection,
  settledRunId: string | undefined,
  dependencies: WatchDependencies,
): Promise<string | undefined> {
  const run = terminalRunOf(projection);
  if (!run
    || t3ThreadBusy(projection)
    || t3ThreadSettled(projection)
    // A held queue belongs to whoever resumes it; T3 would refuse anyway.
    || heldQueuedRuns(projection).length > 0
    || run.id === settledRunId) return settledRunId;
  try {
    await dependencies.dispatchTracked(active, {
      type: "thread.settle",
      commandId: `faultline_t3_${randomUUID()}`,
      threadId: active.threadId,
    });
  } catch (error) {
    // A new run may begin after the terminal snapshot but before the settle
    // command reaches T3. Leave that run alone; its own terminal event will
    // give this watcher another safe settlement opportunity.
    if (isT3SettlementConflict(error)) return settledRunId;
    throw error;
  }
  return run.id;
}

function watchSessionStatus(
  projection: T3ThreadProjection,
): T3SessionReference["status"] {
  const status = latestExecutedRun(projection)?.status;
  if (t3ThreadBusy(projection)) return "running";
  if (status === "completed") return "completed";
  if (status === "interrupted" || status === "cancelled") return "interrupted";
  if (status === "failed" || status === "rolled_back") return "failed";
  return "running";
}
