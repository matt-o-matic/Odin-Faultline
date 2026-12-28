import {
  type EngineAdapter,
  type EngineClassificationResult,
  type EngineModelCatalog,
  type EngineRouteSelection,
  type EngineRunRequest,
  type EngineRunResult,
  type EngineAccountReport,
  type EngineSessionProgress,
  type TriageTask,
  type T3EnvironmentReference,
  type T3ProjectReference,
  type T3SessionReference,
} from "@faultline/contracts";
import { randomUUID } from "node:crypto";
import { t3PromptCount } from "./t3-prompt-count.js";
import { T3TurnInterrupted } from "./worker-support.js";
import {
  HttpT3Transport,
  T3CommandRejectedError,
  T3ContractError,
  T3DependencyError,
  T3ProviderError,
  T3RouteUnavailableError,
  T3StreamEndedError,
  T3TransportError,
  type T3ThreadProjection,
  type T3ThreadStreamItem,
  type T3Transport,
} from "./t3-client.js";
import {
  activitiesFromSnapshot,
  appendSnapshotTranscript,
  canonicalT3Event,
  captureEventActivity,
  investigationPrompt,
  observeProjection,
  prefixT3ThreadTitle,
  modelSelection as t3ModelSelection,
  providerFailureMessage,
  refreshT3Usage,
  requireRoute,
  routeUnavailable,
  runtimeMode,
  safeT3Failure,
  sessionReference as t3SessionReference,
  text,
  unavailableAccountReport,
  unavailableCatalog,
  type ActiveT3Session,
  type T3Capture,
} from "./t3-engine-support.js";
import {
  applyT3Event,
  isRestartCancelled,
  lastAssistantText,
  latestExecutedRun,
  latestRun,
  runFailureTexts,
  stoppableRun,
  type T3Run,
} from "./t3-projection.js";
import {
  findT3ThreadSession,
  watchRetainedT3Session,
  type T3RetainedSessionWatchRequest,
} from "./t3-retained-session-watch.js";
import {
  observeT3ThreadState,
  reconcileT3ThreadModes,
  requireT3Environment,
  selectOrCreateT3Project,
} from "./t3-project-session.js";
import {
  expectedTerminalThread,
  observeExpectedTurn,
  MAX_TRANSIENT_RESUMES,
  resumeAfterInterruptionPrompt,
  settleT3Thread,
  transientT3Interruption,
  startT3Turn,
  type ExpectedT3Turn,
} from "./t3-turn-coordination.js";
import {
  discoverT3Catalog,
  unavailableT3Discovery,
  type T3DiscoveryState,
} from "./t3-engine-discovery.js";
import { recoverTerminalThread } from "./t3-terminal-recovery.js";
import { setT3ThreadModel, t3ThreadModelOptions } from "./t3-thread-model.js";
import { T3ReconnectRecovery } from "./t3-reconnect.js";
import { deliverT3Activity } from "./t3-activity-delivery.js";
import type { T3LocalSettings } from "./t3-local-settings.js";

export type { T3RetainedSessionWatchRequest } from "./t3-retained-session-watch.js";

export interface T3EngineAdapterOptions {
  transport?: T3Transport;
  initialCatalog?: EngineModelCatalog;
  now?: () => string;
  reconnectRecoveryTimeoutMs?: number;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  projectId?: string;
  configurationFailure?: string;
  connectionSettings?: T3LocalSettings;
  /** How long to wait for T3 to continue a run its restart cancelled. */
  restartContinuationWaitMs?: number;
}

export class T3EngineAdapter implements EngineAdapter {
  readonly connectionSettings?: T3LocalSettings;
  readonly id = "t3";
  readonly classification = { nanoClass: false, miniClass: false } as const;
  readonly supportsSessionResume = true;
  readonly supportsRouteHandoffResume = false;
  private readonly transport: T3Transport;
  private readonly now: () => string;
  private readonly reconnectOptions: ConstructorParameters<typeof T3ReconnectRecovery>[0];
  private readonly projectId?: string;
  private readonly configurationFailure?: string;
  private readonly restartContinuationWaitMs: number;
  private readonly activeSessions = new Map<string, ActiveT3Session>();
  private readonly projectCreations = new Map<
    string,
    Promise<{ projectId: string; workspaceRoot: string }>
  >();
  private readonly reasoningOptionIds = new Map<string, string>();
  private environment?: T3EnvironmentReference;
  private project?: T3ProjectReference;
  private accountReportValue: EngineAccountReport;
  private catalog: EngineModelCatalog;

  constructor(options: T3EngineAdapterOptions = {}) {
    this.connectionSettings = options.connectionSettings;
    this.transport = options.transport ?? new HttpT3Transport();
    this.now = options.now ?? (() => new Date().toISOString());
    this.reconnectOptions = {
      recoveryTimeoutMs: options.reconnectRecoveryTimeoutMs,
      initialDelayMs: options.initialReconnectDelayMs,
      maxDelayMs: options.maxReconnectDelayMs,
    };
    this.projectId = options.projectId?.trim() || process.env.T3_PROJECT_ID?.trim();
    this.configurationFailure = options.configurationFailure;
    this.restartContinuationWaitMs = options.restartContinuationWaitMs ?? 15_000;
    this.catalog = options.initialCatalog ?? unavailableCatalog(
      "T3 model capabilities have not been collected yet.",
    );
    this.accountReportValue = unavailableAccountReport(
      "T3 environment discovery has not been collected yet.",
      this.now(),
    );
  }

  accountReport(): EngineAccountReport {
    return this.accountReportValue;
  }

  invalidateAuthentication(): void {
    this.transport.invalidateAuthentication?.();
  }

  async refreshAccounts(): Promise<EngineAccountReport> {
    const observedAt = this.now();
    try {
      await this.refreshDiscovery(observedAt);
    } catch (error) {
      this.recordDiscoveryFailure(error, observedAt);
    }
    return this.accountReportValue;
  }

  modelCatalog(): EngineModelCatalog {
    return this.catalog;
  }

  async refreshModelCatalog(): Promise<EngineModelCatalog> {
    const observedAt = this.now();
    try {
      await this.refreshDiscovery(observedAt);
    } catch (error) {
      this.recordDiscoveryFailure(error, observedAt);
    }
    return this.catalog;
  }

  private async refreshDiscovery(observedAt: string): Promise<void> {
    this.applyDiscovery(await discoverT3Catalog({
      adapterId: this.id,
      transport: this.transport,
      observedAt,
      ...(this.configurationFailure
        ? { configurationFailure: this.configurationFailure }
        : {}),
    }));
  }

  private recordDiscoveryFailure(error: unknown, observedAt: string): void {
    this.applyDiscovery(unavailableT3Discovery({
      error,
      endpoint: this.transport.endpoint,
      ...(this.environment ? { previous: this.environment } : {}),
      observedAt,
    }));
  }

  private applyDiscovery(state: T3DiscoveryState): void {
    this.environment = state.environment;
    this.accountReportValue = state.accountReport;
    this.catalog = state.catalog;
    this.reasoningOptionIds.clear();
    for (const [key, optionId] of state.reasoningOptionIds) {
      this.reasoningOptionIds.set(key, optionId);
    }
  }

  linkAccount(): Promise<{ started: boolean; instructions: string }> {
    return Promise.resolve({
      started: false,
      instructions:
        "Install and authenticate the selected provider through the operator-managed T3 environment; Faultline does not install, repair, or relink T3 or provider CLIs.",
    });
  }

  watchAccountChanges(onChange: () => void): Promise<() => void> {
    void onChange;
    return Promise.resolve(() => undefined);
  }

  async classify(
    _task: TriageTask,
    _signal?: AbortSignal,
    _route?: EngineRouteSelection,
  ): Promise<EngineClassificationResult> {
    throw new Error(
      "T3 is investigation-only; Faultline classification requires the native Codex adapter.",
    );
  }

  async run(request: EngineRunRequest): Promise<EngineRunResult> {
    const route = requireRoute(request.route);
    this.assertExactRoute(request, route);
    return this.runPrompt({
      runId: request.runId ?? request.incident.id,
      route,
      workingDirectory: request.workingDirectory,
      repositoryRoot: request.repositoryRoot ?? request.workingDirectory,
      prompt: investigationPrompt(request),
      imageAttachments: request.imageAttachments,
      signal: request.signal,
      onActivity: request.onActivity,
      onAdapterSelected: request.onAdapterSelected,
      onSessionProgress: request.onSessionProgress,
      handoff: request.handoff,
      settings: request.settings,
    });
  }

  async resume(
    request: EngineRunRequest,
    input: { sessionId: string; message: string; cursor?: number; t3Session?: T3SessionReference },
  ): Promise<EngineRunResult> {
    const route = requireRoute(request.route);
    const runId = request.runId ?? request.incident.id;
    const thread = await findT3ThreadSession(
      this.transport, this.now, input.sessionId, route,
      { ...input, settings: request.settings },
    );
    if (!thread) {
      throw new Error(`T3 thread ${input.sessionId} cannot be resumed.`);
    }
    // runPrompt reads the thread itself; do not carry this snapshot through the run.
    delete thread.snapshot;
    return this.runPrompt({
      runId,
      route: thread.route,
      workingDirectory: request.workingDirectory,
      repositoryRoot: request.repositoryRoot ?? request.workingDirectory,
      // The retained thread already holds the investigation envelope and
      // every prior turn, so a resume sends the operator's message and
      // nothing else. Replaying the envelope would re-bill the whole
      // briefing on every follow-up.
      prompt: input.message,
      signal: request.signal,
      onActivity: request.onActivity,
      onAdapterSelected: request.onAdapterSelected,
      onSessionProgress: request.onSessionProgress,
      settings: request.settings,
      existing: thread,
      synchronizeBeforeDispatch: true,
    });
  }

  async steer(runId: string, message: string): Promise<void> {
    const active = this.activeSessions.get(runId);
    if (!active) throw new Error("This run has no active T3 turn.");
    const { projection } = await this.transport.getThread(active.threadId);
    observeT3ThreadState(active, projection);
    await startT3Turn({
      active,
      prompt: message,
      route: active.route,
      modelSelection: projection.thread.modelSelection ?? this.modelSelection(active.route),
      transport: this.transport,
      dispatch: (command, route) => this.dispatchTracked(active, command, route),
    });
  }

  async interrupt(runId: string): Promise<void> {
    const active = this.activeSessions.get(runId);
    if (!active) throw new Error("This run has no active T3 turn.");
    const { projection } = await this.transport.getThread(active.threadId);
    const run = stoppableRun(projection, active.currentRunId);
    if (!run) return;
    // A message still waiting in T3's queue is withdrawn, not interrupted.
    await this.dispatchTracked(active, {
      type: run.status === "queued" ? "queued-run.cancel" : "run.interrupt",
      commandId: `faultline_t3_${randomUUID()}`,
      threadId: active.threadId,
      runId: run.id,
    });
  }

  async archiveSession(sessionId: string): Promise<void> {
    try {
      await this.transport.dispatch({
        type: "thread.archive",
        commandId: `faultline_t3_${randomUUID()}`,
        threadId: sessionId,
      });
    } catch (error) {
      // Archiving is idempotent for Faultline: an archived thread is the goal.
      if (error instanceof T3CommandRejectedError && /archived/i.test(error.message)) return;
      throw error;
    }
  }

  async watchRetainedSession(
    input: T3RetainedSessionWatchRequest,
  ): Promise<void> {
    return watchRetainedT3Session(input, {
      transport: this.transport,
      now: this.now,
      ensureEnvironment: () => this.ensureEnvironment(),
      consumeItem: (context, item, options) =>
        this.consumeItem(context, item, options),
      emitProgress: (...args) => this.emitProgress(...args),
      dispatchTracked: (active, command) =>
        this.dispatchTracked(active, command),
    });
  }

  async readSessionPromptCount(sessionId: string, mergedAt?: string, signal?: AbortSignal) {
    const { projection } = await this.transport.getThread(sessionId, signal ?? AbortSignal.timeout(5_000));
    if (projection.thread.id !== sessionId) throw new T3ContractError("T3 returned a different thread.");
    return t3PromptCount(projection, this.now(), mergedAt);
  }

  async threadModelOptions(threadId: string) {
    return t3ThreadModelOptions(this.transport, threadId);
  }

  async setThreadModel(
    session: T3SessionReference,
    selection: { modelId: string; reasoningEffort?: string },
  ): Promise<T3SessionReference> {
    return setT3ThreadModel(this.transport, session, selection);
  }

  private async runPrompt(input: {
    runId: string;
    route: EngineRouteSelection;
    workingDirectory: string;
    repositoryRoot: string;
    prompt: string;
    imageAttachments?: EngineRunRequest["imageAttachments"];
    signal?: AbortSignal;
    onActivity?: EngineRunRequest["onActivity"];
    onAdapterSelected?: EngineRunRequest["onAdapterSelected"];
    onSessionProgress?: EngineRunRequest["onSessionProgress"];
    handoff?: EngineRunRequest["handoff"];
    settings?: EngineRunRequest["settings"];
    existing?: ActiveT3Session;
    synchronizeBeforeDispatch?: boolean;
  }): Promise<EngineRunResult> {
    const environment = await this.ensureEnvironment();
    if (environment.capabilities.threadSettlement !== true) {
      throw new T3DependencyError(
        "T3 does not advertise threadSettlement; Faultline will not create an investigation thread that it cannot auto-settle.",
      );
    }
    const projects = await this.transport.listProjects();
    const project = input.existing
      ? {
          projectId: input.existing.projectId,
          workspaceRoot: projects.find((candidate) => candidate.id === input.existing!.projectId)
            ?.workspaceRoot ?? input.repositoryRoot,
        }
      : await selectOrCreateT3Project({
          projects,
          repositoryRoot: input.repositoryRoot,
          route: input.route,
          configuredProjectId: this.projectId,
          projectCreations: this.projectCreations,
          transport: this.transport,
          modelSelection: (route) => this.modelSelection(route),
        });
    this.project = {
      environmentId: environment.environmentId,
      projectId: project.projectId,
      workspaceRoot: project.workspaceRoot,
      observedAt: this.now(),
    };
    const active: ActiveT3Session = input.existing ?? {
      threadId: `faultline_${randomUUID()}`,
      projectId: project.projectId,
      captureGeneration: `capture_${randomUUID()}`,
      route: input.route,
      cursor: 0,
      startedAt: this.now(),
      runtimeMode: runtimeMode(input.route, input.settings),
      interactionMode: "default",
      commandLedger: [],
    };
    // A resumed turn is a new capture generation even when T3 keeps the same
    // thread. This prevents a later chunkIndex=0 from replacing an earlier
    // turn's archive projection.
    active.captureGeneration = `capture_${randomUUID()}`;
    active.route = input.route;
    active.settings = input.settings;
    this.activeSessions.set(input.runId, active);
    const capture: T3Capture = {
      eventStream: [],
      orchestrationEvents: [],
      transcript: [],
      eventKeys: new Set(),
      messageIndexes: new Map(),
    };
    let intentionalInterrupted = false;
    let threadCreated = Boolean(input.existing);
    try {
      await input.onAdapterSelected?.(this);
      if (input.existing) {
        observeProjection(capture, await this.transport.getThread(active.threadId));
        await this.emitProgress(input, active, environment, this.project, capture, "running", "session-created");
      }

      if (input.existing && input.synchronizeBeforeDispatch) {
        // Archive everything that happened on the thread since Faultline last
        // looked, including an operator's own turns, before adding to it.
        await this.consumeThread({
          input,
          active,
          environment,
          project: this.project,
          capture,
          afterSequence: active.cursor,
          stopAtSynchronized: true,
        });
      }

      if (!input.existing) {
        await this.dispatchTracked(active, {
          type: "thread.create",
          commandId: `faultline_t3_${randomUUID()}`,
          createdBy: "system",
          creationSource: "server",
          threadId: active.threadId,
          projectId: project.projectId,
          title: `[Faultline] - ${input.runId}`,
          modelSelection: this.modelSelection(input.route),
          runtimeMode: runtimeMode(input.route, input.settings),
          interactionMode: "default",
          branch: null,
          worktreePath: input.workingDirectory,
        }, input.route);
        threadCreated = true;
        const created = await this.transport.getThread(active.threadId);
        observeProjection(capture, created);
        observeT3ThreadState(active, created.projection);
        active.cursor = created.snapshotSequence;
        await this.emitProgress(input, active, environment, this.project, capture, "running", "session-created");
      } else {
        const current = capture.projection!;
        observeT3ThreadState(active, current);
        await reconcileT3ThreadModes({
          active,
          thread: current.thread,
          route: input.route,
          transport: this.transport,
          dispatchTracked: (session, command) => this.dispatchTracked(session, command),
        });
      }

      let prompt = input.prompt;
      let current: T3ThreadProjection;
      let followRun: T3Run | undefined;
      for (let resumes = 0; ; resumes += 1) {
        const cursorBeforeTurn = active.cursor;
        const expectedTurn: ExpectedT3Turn = followRun?.userMessageId
          ? { messageId: followRun.userMessageId, runId: followRun.id }
          : {
              messageId: await startT3Turn({
                active,
                prompt,
                imageAttachments: resumes === 0 ? input.imageAttachments : undefined,
                ...(!input.existing && resumes === 0 ? { titleSeed: `[Faultline] - ${input.runId}` } : {}),
                route: active.route,
                modelSelection: capture.projection?.thread.modelSelection ?? this.modelSelection(active.route),
                transport: this.transport,
                dispatch: (command, route) => this.dispatchTracked(active, command, route),
              }),
            };
        followRun = undefined;
        const consume = (afterSequence: number, stopAtSynchronized = false) => this.consumeThread({
          input, active, environment, project: this.project!, capture, afterSequence,
          ...(stopAtSynchronized ? { stopAtSynchronized } : { expectedTurn }),
        });
        // Replay from the cursor held before the prompt so the archive keeps
        // the prompt itself and every event of the run it starts.
        current = await consume(cursorBeforeTurn)
          ?? (await this.transport.getThread(active.threadId)).projection;
        observeExpectedTurn(expectedTurn, current);
        if (!expectedTurn.runId) {
          throw new T3ContractError(
            `T3 did not start a run for message ${expectedTurn.messageId}.`,
          );
        }
        const stopped = latestExecutedRun(current);
        if (isRestartCancelled(current, stopped) && resumes < MAX_TRANSIENT_RESUMES) {
          // T3 continues a run its restart cancelled when the project allows
          // it. Follow that continuation instead of sending a second one.
          const continuation = await this.awaitRestartContinuation(active.threadId, stopped!.id, input.signal);
          if (continuation) {
            followRun = continuation;
            await this.emitProgress(input, active, environment, this.project, capture, "running", "event",
              "Following T3's continuation after its restart.");
            continue;
          }
        }
        current = await settleT3Thread({
          threadId: active.threadId,
          signal: input.signal,
          getThread: async () => {
            const read = await this.transport.getThread(active.threadId);
            observeProjection(capture, read);
            return read.projection;
          },
          waitForIdle: () => consume(active.cursor),
          cancelQueuedRun: (run) => this.dispatchTracked(active, {
            type: "queued-run.cancel",
            commandId: `faultline_t3_${randomUUID()}`,
            threadId: active.threadId,
            runId: run.id,
          }),
          settleAndConfirm: async () => {
            const cursorBeforeSettle = active.cursor;
            await this.dispatchTracked(active, {
              type: "thread.settle",
              commandId: `faultline_t3_${randomUUID()}`,
              threadId: active.threadId,
            });
            return consume(cursorBeforeSettle, true);
          },
        });
        capture.projection = current;
        observeT3ThreadState(active, current);
        refreshT3Usage(active, current);
        const interruption = transientT3Interruption(current);
        if (!interruption || resumes === MAX_TRANSIENT_RESUMES) break;
        prompt = resumeAfterInterruptionPrompt(interruption);
        await this.emitProgress(input, active, environment, this.project, capture, "running", "event",
          `Resuming the T3 thread after an interruption: ${interruption}`);
      }
      const finalRun = latestExecutedRun(current);
      if (finalRun?.status !== "completed") {
        if (finalRun?.status === "failed" || finalRun?.status === "rolled_back"
          || isRestartCancelled(current, finalRun)) {
          throw new T3ProviderError(providerFailureMessage(
            finalRun,
            isRestartCancelled(current, finalRun)
              ? ["T3 restarted before the turn finished."]
              : runFailureTexts(current, finalRun!.id),
          ));
        }
        // A requested stop, or our message held in T3's queue and never run.
        intentionalInterrupted = true;
        await this.emitProgress(
          input,
          active,
          environment,
          this.project,
          capture,
          "interrupted",
          "failed",
          "T3 reported an interrupted turn; the same thread remains resumable.",
        );
        throw new T3TurnInterrupted();
      }
      await this.emitProgress(input, active, environment, this.project, capture, "completed", "completed");
      const session = t3SessionReference(
        environment,
        this.project,
        active,
        input.workingDirectory,
        "completed",
        this.modelSelection(active.route).options,
        this.transport.endpoint,
        this.now(),
      );
      return {
        finalResponse: lastAssistantText(current) || "T3 completed without an assistant summary.",
        eventStream: capture.eventStream.join("\n"),
        t3Transcript: capture.transcript.join("\n") || undefined,
        t3OrchestrationEvents: capture.orchestrationEvents.join("\n") || undefined,
        sessionId: active.threadId,
        t3Environment: environment,
        t3Project: this.project,
        t3Session: session,
      };
    } catch (error) {
      // Intentional Stop has already emitted the authoritative interrupted
      // progress. Do not append a misleading failed terminal update after it.
      if (!intentionalInterrupted && threadCreated) {
        await this.emitProgress(
          input,
          active,
          environment,
          this.project,
          capture,
          "failed",
          "failed",
          safeT3Failure(error, "T3 execution failed."),
        ).catch(() => undefined);
      }
      throw error;
    } finally {
      this.activeSessions.delete(input.runId);
    }
  }

  private async consumeThread(input: {
    input: {
      signal?: AbortSignal;
      onActivity?: EngineRunRequest["onActivity"];
      onSessionProgress?: EngineRunRequest["onSessionProgress"];
      runId: string;
      workingDirectory: string;
      route: EngineRouteSelection;
      settings?: EngineRunRequest["settings"];
    };
    active: ActiveT3Session;
    environment: T3EnvironmentReference;
    project: T3ProjectReference;
    capture: T3Capture;
    afterSequence: number;
    stopAtSynchronized?: boolean;
    expectedTurn?: ExpectedT3Turn;
  }): Promise<T3ThreadProjection | undefined> {
    const recovery = new T3ReconnectRecovery(this.reconnectOptions);
    let afterSequence = input.afterSequence;
    while (true) {
      try {
        let synchronized = false;
        const iterator = this.transport.subscribeThread(
          input.active.threadId,
          afterSequence > 0 ? afterSequence : undefined,
          input.input.signal,
          { keepAlive: true },
        )[Symbol.asyncIterator]();
        while (true) {
          const cursorBefore = input.active.cursor;
          const result = await iterator.next();
          if (result.done) break;
          const consumed = await this.consumeItem(input, result.value, {
            replayRequested: afterSequence > 0,
            replayCursor: afterSequence,
            stopAtSynchronized: input.stopAtSynchronized ?? false,
          });
          synchronized = synchronized || consumed.synchronized;
          if (consumed.synchronized || input.active.cursor > cursorBefore) {
            recovery.progress();
          }
          if (consumed.terminalThread && !input.stopAtSynchronized) {
            await iterator.return?.();
            return consumed.terminalThread;
          }
          // Synchronized closes the replay phase. It is not a terminal turn
          // marker: an active turn continues through the live stream until
          // the projection shows it finished.
          if (consumed.synchronized && input.stopAtSynchronized) {
            await iterator.return?.();
            break;
          }
        }
        if (input.stopAtSynchronized) {
          if (synchronized) {
            const current = input.capture.projection!;
            observeT3ThreadState(input.active, current);
            input.active.turnId = latestRun(current)?.id;
            await this.emitProgress(
              input.input,
              input.active,
              input.environment,
              input.project,
              input.capture,
              "running",
              "synchronized",
            );
            return current;
          }
          throw new T3StreamEndedError(
            "T3 replay ended before its synchronized marker was received.",
          );
        }
        throw new T3StreamEndedError();
      } catch (error) {
        input.input.signal?.throwIfAborted();
        if (error instanceof T3RouteUnavailableError
          || error instanceof T3ProviderError) throw error;
        if (!(error instanceof T3TransportError
          || error instanceof T3StreamEndedError)) throw error;
        const recovered = await recoverTerminalThread(this.transport, input);
        if (recovered) {
          for (const activity of activitiesFromSnapshot(recovered)) {
            await deliverT3Activity(input.input, activity);
          }
          return recovered;
        }
        afterSequence = input.active.cursor;
        await recovery.wait(error, input.input.signal);
      }
    }
  }

  private async consumeItem(
    input: {
      input: {
        signal?: AbortSignal;
        onActivity?: EngineRunRequest["onActivity"];
        onSessionProgress?: EngineRunRequest["onSessionProgress"];
        runId: string;
        workingDirectory: string;
        route: EngineRouteSelection;
        settings?: EngineRunRequest["settings"];
      };
      active: ActiveT3Session;
      environment: T3EnvironmentReference;
      project: T3ProjectReference;
      capture: T3Capture;
      expectedTurn?: ExpectedT3Turn;
    },
    item: T3ThreadStreamItem,
    options: {
      replayRequested: boolean;
      replayCursor: number;
      stopAtSynchronized: boolean;
    },
  ): Promise<{
    synchronized: boolean;
    terminalThread?: T3ThreadProjection;
  }> {
    if (item.kind === "synchronized") {
      input.capture.eventStream.push(JSON.stringify({ source: "t3", item }));
      return { synchronized: true };
    }
    if (item.kind === "snapshot") {
      input.capture.eventStream.push(JSON.stringify({
        source: "t3",
        item: { kind: "snapshot", snapshotSequence: item.snapshotSequence },
      }));
      // T3 answers a replay cursor with a snapshot when the events since it
      // are too many to replay. The projection stays authoritative; only the
      // event archive misses what happened in between.
      if (options.replayRequested) {
        input.active.cursorState = "snapshot-reset";
        input.active.gapDetected = true;
        input.active.snapshotResetFromCursor ??= options.replayCursor;
        input.active.snapshotResetAt ??= this.now();
        input.active.snapshotResetReason = "upstream-snapshot-with-replay-cursor";
        input.active.archiveComplete = false;
      }
      input.active.cursor = item.snapshotSequence;
      observeProjection(input.capture, item);
      await this.observeProjectionChange(input, item.projection);
      appendSnapshotTranscript(input.capture, item.projection);
      for (const activity of activitiesFromSnapshot(item.projection)) {
        await deliverT3Activity(input.input, activity);
      }
      await this.emitProgress(
        input.input,
        input.active,
        input.environment,
        input.project,
        input.capture,
        "running",
        "snapshot",
      );
      return {
        synchronized: false,
        ...(!options.stopAtSynchronized
          && expectedTerminalThread(item.projection, input.expectedTurn)
          ? { terminalThread: item.projection }
          : {}),
      };
    }

    const key = `sequence:${item.sequence}`;
    if (input.capture.eventKeys.has(key)) {
      input.active.cursor = Math.max(input.active.cursor, item.sequence);
      return { synchronized: false };
    }
    input.capture.eventKeys.add(key);
    input.active.cursor = Math.max(input.active.cursor, item.sequence);
    const event = canonicalT3Event(item.sequence, item.event, input.active);
    input.capture.eventStream.push(JSON.stringify({ source: "t3", item: { kind: "event", sequence: item.sequence, type: item.event.type } }));
    input.capture.orchestrationEvents.push(JSON.stringify(event));
    const activity = captureEventActivity(input.capture, item.event, item.sequence);
    if (activity) await deliverT3Activity(input.input, activity);
    if (!input.capture.projection) {
      observeProjection(input.capture, await this.transport.getThread(input.active.threadId));
    }
    // A projection read over HTTP already includes events up to its sequence.
    if (item.sequence > (input.capture.projectionSequence ?? 0)) {
      input.capture.projection = applyT3Event(input.capture.projection!, item.event);
      input.capture.projectionSequence = item.sequence;
    }
    const current = input.capture.projection!;
    await this.observeProjectionChange(input, current,
      item.event.type === "thread.metadata-updated" || item.event.type === "thread.created");
    return {
      synchronized: false,
      ...(!options.stopAtSynchronized
        && expectedTerminalThread(current, input.expectedTurn)
        ? { terminalThread: current }
        : {}),
    };
  }

  private async observeProjectionChange(
    input: { active: ActiveT3Session; expectedTurn?: ExpectedT3Turn },
    projection: T3ThreadProjection,
    titleChanged = true,
  ): Promise<void> {
    observeT3ThreadState(input.active, projection);
    input.active.turnId = latestRun(projection)?.id;
    refreshT3Usage(input.active, projection);
    if (input.expectedTurn) {
      observeExpectedTurn(input.expectedTurn, projection);
      if (input.expectedTurn.runId) input.active.currentRunId = input.expectedTurn.runId;
    }
    if (titleChanged) {
      await prefixT3ThreadTitle(input.active, projection,
        (active, command) => this.dispatchTracked(active, command));
    }
  }

  private async awaitRestartContinuation(
    threadId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<T3Run | undefined> {
    const deadline = Date.now() + this.restartContinuationWaitMs;
    while (true) {
      const { projection } = await this.transport.getThread(threadId);
      const continuation = projection.runs.find((run) => run.restartContinuationOfRunId === runId);
      if (continuation) return continuation;
      if (Date.now() >= deadline) return undefined;
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      signal?.throwIfAborted();
    }
  }

  private async emitProgress(
    input: {
      runId: string;
      workingDirectory: string;
      route: EngineRouteSelection;
      settings?: EngineRunRequest["settings"];
      onSessionProgress?: EngineRunRequest["onSessionProgress"];
      signal?: AbortSignal;
    },
    active: ActiveT3Session,
    environment: T3EnvironmentReference,
    project: T3ProjectReference,
    capture: T3Capture,
    status: T3SessionReference["status"],
    phase: EngineSessionProgress["phase"],
    detail?: string,
  ): Promise<void> {
    const sessionStatus = status === "running"
      ? "running"
      : status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed";
    const session = t3SessionReference(
      environment,
      project,
      active,
      input.workingDirectory,
      sessionStatus,
      capture.projection?.thread.modelSelection?.options ?? this.modelSelection(active.route).options,
      this.transport.endpoint,
      this.now(),
    );
    await input.onSessionProgress?.({
      adapterId: this.id,
      sessionId: active.threadId,
      phase,
      status: sessionStatus,
      cursor: active.cursor,
      eventStream: capture.eventStream.join("\n"),
      t3Transcript: capture.transcript.join("\n") || undefined,
      t3OrchestrationEvents: capture.orchestrationEvents.join("\n") || undefined,
      t3Environment: environment,
      t3Project: project,
      t3Session: session,
      ...(detail ? { detail } : {}),
    }, input.signal);
  }

  private async dispatchTracked(
    active: ActiveT3Session,
    command: Record<string, unknown>,
    route?: EngineRouteSelection,
  ): Promise<number> {
    const commandId = text(command.commandId);
    if (commandId) {
      active.commandLedger.push({
      commandId,
        type: text(command.type) || "t3.command",
        createdAt: text(command.createdAt) || this.now(),
        actor: "faultline",
      });
      active.commandLedger = active.commandLedger.slice(-1_000);
    }
    try {
      const receipt = await this.transport.dispatch(command);
      const ledger = active.commandLedger.at(-1);
      if (ledger && receipt.commandId === ledger.commandId) ledger.receiptSequence = receipt.sequence;
      return receipt.sequence;
    } catch (error) {
      if (error instanceof T3RouteUnavailableError && route) {
        throw new T3RouteUnavailableError(error.message, route, { cause: error });
      }
      throw error;
    }
  }

  private async ensureEnvironment(): Promise<T3EnvironmentReference> {
    return requireT3Environment(this.environment, async () => {
      await this.refreshAccounts();
      return this.environment;
    });
  }

  private assertExactRoute(request: EngineRunRequest, route: EngineRouteSelection): void {
    if (route.adapterId !== this.id) {
      throw routeUnavailable(`T3 cannot execute route ${route.adapterId}; no fallback is permitted.`, route);
    }
    if (request.settings?.adapterId !== this.id
      || request.settings.accountId !== route.accountId
      || request.settings.model !== route.modelId) {
      throw routeUnavailable("T3 route identity does not match Faultline's exact engine settings.", route);
    }
    const selected = this.catalog.models.find((model) =>
      model.available && model.accountId === route.accountId && model.modelId === route.modelId);
    if (!selected) {
      throw routeUnavailable(
        `T3 rejected the exact route ${route.accountId}/${route.modelId}: it is not available in T3's reported provider catalog.`,
        route,
      );
    }
    if (route.reasoningEffort
      && selected.reasoningEfforts.length > 0
      && !selected.reasoningEfforts.includes(route.reasoningEffort)) {
      throw routeUnavailable(
        `T3 rejected the exact reasoning effort ${route.reasoningEffort} for ${route.modelId}.`,
        route,
      );
    }
  }

  private modelSelection(route: EngineRouteSelection) {
    return t3ModelSelection(
      route,
      this.reasoningOptionIds.get(`${route.accountId}\u0000${route.modelId}`),
    );
  }

}
