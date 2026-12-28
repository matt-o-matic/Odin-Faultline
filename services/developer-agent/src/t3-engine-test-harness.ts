import {
  EngineModelCatalogSchema,
  EngineRouteSelectionSchema,
  RepositoryPolicySchema,
  type EngineRunRequest,
  type EngineRouteSelection,
} from "@faultline/contracts";
import type {
  T3DomainEvent,
  T3EnvironmentDescriptor,
  T3Project,
  T3ServerConfig,
  T3ThreadProjection,
  T3ThreadSnapshot,
  T3ThreadStreamItem,
  T3Transport,
} from "./t3-client.js";
import {
  T3CommandRejectedError,
  T3RouteUnavailableError,
} from "./t3-client.js";
import { T3EngineAdapter } from "./t3-engine.js";
import { applyT3Event, isBlockingRun, latestRun, t3Projection } from "./t3-projection.js";
import { FixtureT3Stream } from "./t3-engine-test-stream.js";

export const NOW = "2026-08-04T16:00:00.000Z";
export const THREAD_PROJECT = "project_fixture";

/**
 * One scripted step of provider work, run when a subscription reads past
 * its replay. A function step runs against the fixture, so it can address
 * the run T3 started for the latest prompt; the events it emits reach every
 * subscriber, and any items it returns are delivered again to the reader
 * (as a duplicate delivery would be).
 */
export type FixtureStep =
  | T3ThreadStreamItem
  | { close: true }
  | ((fixture: FixtureT3Transport) => T3ThreadStreamItem | T3ThreadStreamItem[] | undefined);

interface FixtureOptions {
  /** Live steps for each prompt in order; the default completes the turn. */
  turns?: FixtureStep[][];
  initialSequence?: number;
  rejectCommandType?: string;
  rejectWith?: Error;
  /** Reject the command only this many times; unlimited when omitted. */
  rejectTimes?: number;
  threadSettlement?: boolean;
  /** Answer the next replay subscription with a snapshot instead of events. */
  snapshotOnReplay?: boolean;
  /** Queue a message sent while a run works, as T3 does for a provider that cannot steer. */
  queueWhenBusy?: boolean;
}

export class FixtureT3Transport implements T3Transport {
  readonly endpoint = "https://t3.example.test";
  readonly commands: Array<Record<string, unknown>> = [];
  readonly subscriptionsAfter: Array<number | undefined> = [];
  readonly subscriptionKeepAlive: boolean[] = [];
  /** Images uploaded to T3 for a message, as sent and as T3 stored them. */
  readonly persisted: Array<{ messageId: string; uploaded: unknown[]; attachments: unknown[] }> = [];
  readonly log: Array<{ sequence: number; event: T3DomainEvent }> = [];
  iteratorCloses = 0;
  sequence: number;
  projection?: T3ThreadProjection;
  snapshotOnReplay: boolean;
  private readonly live: FixtureStep[] = [];
  private readonly streams = new Set<FixtureT3Stream>();
  private turnNumber = 0;
  private runNumber = 0;
  private readonly options: FixtureOptions;

  constructor(options: FixtureOptions = {}) {
    this.options = options;
    this.sequence = options.initialSequence ?? 2;
    this.snapshotOnReplay = options.snapshotOnReplay ?? false;
  }

  async getEnvironment(): Promise<T3EnvironmentDescriptor> {
    return {
      environmentId: "env_fixture",
      label: "Fixture T3",
      platform: { os: "darwin", arch: "arm64" },
      orchestrationProtocolVersion: 2,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        threadSettlement: this.options.threadSettlement ?? true,
      },
    };
  }

  async getServerConfig(): Promise<T3ServerConfig> {
    return {
      providers: [{
        instanceId: "provider_fixture",
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        authenticationStatus: "authenticated",
        models: [{
          slug: "gpt-5.6-luna",
          name: "GPT-5.6-Luna",
          optionDescriptors: [{
            id: "reasoningEffort",
            type: "select",
            currentValue: "medium",
            options: [
              { id: "low" },
              { id: "medium", isDefault: true },
              { id: "high" },
              { id: "max" },
            ],
          }],
        }],
      }, {
        instanceId: "grok_fixture",
        driver: "grok",
        enabled: false,
        installed: false,
        status: "disabled",
        authenticationStatus: "unknown",
        models: [{
          slug: "grok-build",
          name: "Grok Build",
          optionDescriptors: [],
        }],
      }],
    };
  }

  async listProjects(): Promise<T3Project[]> {
    return [{ id: THREAD_PROJECT, workspaceRoot: process.cwd() }];
  }

  async createProject(): Promise<void> {
    throw new Error("The fixture project already exists.");
  }

  async getThread(threadId: string): Promise<T3ThreadSnapshot> {
    if (!this.projection || this.projection.thread.id !== threadId) {
      throw new Error(`Fixture thread ${threadId} does not exist.`);
    }
    return { snapshotSequence: this.threadSequence(), projection: structuredClone(this.projection) };
  }

  async persistAttachments(input: { threadId: string; messageId: string; attachments: Array<{ name: string; mimeType: string; sizeBytes: number; dataUrl: string }> }) {
    const stored = input.attachments.map((attachment, index) => ({
      type: "image",
      id: `attachment_${index}`,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    }));
    this.persisted.push({ messageId: input.messageId, uploaded: input.attachments, attachments: stored });
    return stored;
  }

  async dispatch(command: Record<string, unknown>) {
    this.commands.push(command);
    if (command.type === this.options.rejectCommandType
      && (this.options.rejectTimes === undefined
        || this.commands.filter((sent) => sent.type === command.type).length <= this.options.rejectTimes)) {
      throw this.options.rejectWith
        ?? new T3RouteUnavailableError("T3 rejected the selected route.");
    }
    const threadId = String(command.threadId);
    switch (command.type) {
      case "thread.create":
        this.emit("thread.created", {
          id: threadId,
          projectId: String(command.projectId),
          title: String(command.title),
          modelSelection: command.modelSelection,
          runtimeMode: command.runtimeMode,
          interactionMode: command.interactionMode,
          branch: command.branch,
          worktreePath: command.worktreePath,
          settledOverride: null,
          settledAt: null,
        });
        break;
      case "message.dispatch":
        this.startTurn(command);
        break;
      case "thread.settle":
        // Like T3, a held queued run blocks settlement too.
        if (this.projection?.runs.some(isBlockingRun)) {
          throw new T3CommandRejectedError(
            `T3 rejected thread.settle: Thread ${threadId} has active or blocked work and cannot be settled.`,
            "thread.settle",
          );
        }
        this.emit("thread.settled", { ...this.projection!.thread, settledOverride: "settled", settledAt: NOW });
        break;
      case "run.interrupt": {
        const run = this.projection!.runs.find((candidate) => candidate.id === command.runId);
        if (!run || !isBlockingRun(run)) {
          throw new T3CommandRejectedError(`T3 rejected run.interrupt: Run ${String(command.runId)} is not interruptible.`, "run.interrupt");
        }
        this.emit("turn-item.updated", {
          id: `interrupt_${run.id}`, type: "run_interrupt_request", runId: run.id, status: "completed",
          threadId, message: "Interrupt requested.", updatedAt: NOW,
        });
        this.emit("run.updated", { ...run, status: "interrupted", completedAt: NOW });
        break;
      }
      case "queued-run.cancel": {
        const run = this.projection!.runs.find((candidate) => candidate.id === command.runId);
        if (run?.status !== "queued") {
          throw new T3CommandRejectedError(`T3 rejected queued-run.cancel: Run ${String(command.runId)} is not queued.`, "queued-run.cancel");
        }
        this.emit("run.updated", { ...run, status: "cancelled", queuePosition: null, completedAt: NOW });
        break;
      }
      case "thread.metadata.update":
        this.emit("thread.metadata-updated", { ...this.projection!.thread, title: String(command.title) });
        break;
      case "thread.runtime-mode.set":
        this.emit("thread.runtime-mode-updated", { ...this.projection!.thread, runtimeMode: command.runtimeMode });
        break;
      case "thread.interaction-mode.set":
        this.emit("thread.interaction-mode-updated", { ...this.projection!.thread, interactionMode: command.interactionMode });
        break;
      case "thread.model-selection.set":
        this.emit("thread.model-selection-updated", { ...this.projection!.thread, modelSelection: command.modelSelection });
        break;
      case "thread.archive":
        this.emit("thread.archived", { ...this.projection!.thread, archivedAt: NOW });
        break;
      default:
        throw new Error(`The fixture does not support ${String(command.type)}.`);
    }
    return { commandId: String(command.commandId), sequence: this.sequence, acceptedAt: NOW };
  }

  subscribeThread(
    threadId: string,
    afterSequence: number | undefined,
    signal?: AbortSignal,
    options?: { keepAlive?: boolean },
  ): AsyncIterable<T3ThreadStreamItem> {
    this.subscriptionsAfter.push(afterSequence);
    this.subscriptionKeepAlive.push(options?.keepAlive === true);
    const replay: T3ThreadStreamItem[] = [];
    if (afterSequence === undefined || this.snapshotOnReplay) {
      this.snapshotOnReplay = false;
      const { snapshotSequence, projection } = this.snapshotFor(threadId);
      replay.push({ kind: "snapshot", snapshotSequence, projection });
    } else {
      for (const entry of this.log) {
        if (entry.sequence > afterSequence) replay.push({ kind: "event", sequence: entry.sequence, event: entry.event });
      }
    }
    replay.push({ kind: "synchronized" });
    const stream = new FixtureT3Stream(replay, this.live, this, () => {
      this.iteratorCloses += 1;
      this.streams.delete(stream);
    });
    this.streams.add(stream);
    // Like the real transport, cancellation ends a waiting subscription.
    signal?.addEventListener("abort", () => { void stream.return(); }, { once: true });
    return stream;
  }

  /** Records a domain event, applying it to the thread like T3 does. */
  emit(type: string, payload: Record<string, unknown>, sequence?: number): T3ThreadStreamItem {
    this.sequence = sequence ?? this.sequence + 1;
    const event: T3DomainEvent = {
      id: `event_${this.sequence}`,
      threadId: String(payload.threadId ?? this.projection?.thread.id ?? payload.id),
      type,
      occurredAt: NOW,
      payload,
    };
    if (type === "thread.created") {
      this.projection = t3Projection({ thread: payload });
    } else if (this.projection) {
      this.projection = applyT3Event(this.projection, event);
    }
    this.log.push({ sequence: this.sequence, event });
    const item: T3ThreadStreamItem = { kind: "event", sequence: this.sequence, event };
    // Like T3, every committed event reaches each live subscriber.
    for (const stream of this.streams) stream.push(item);
    return item;
  }

  /** The run T3 started for the latest prompt. */
  currentRun() {
    return latestRun(this.projection!)!;
  }

  busy(): boolean {
    return this.projection!.runs.some((run) => isBlockingRun(run) && run.queueHeld !== true);
  }

  /** An operator's own turn, typed into the T3 thread directly. */
  operatorTurn(prompt: string, reply: string): void {
    const runId = `run_operator_${++this.runNumber}`;
    const messageId = `operator_message_${this.runNumber}`;
    const threadId = this.projection!.thread.id;
    const ordinal = Math.max(0, ...this.projection!.runs.map((run) => run.ordinal ?? 0)) + 1;
    this.emit("message.updated", { id: messageId, threadId, runId, role: "user", text: prompt, streaming: false, createdAt: NOW, updatedAt: NOW });
    this.emit("run.created", { id: runId, threadId, ordinal, userMessageId: messageId, status: "running", requestedAt: NOW, startedAt: NOW, completedAt: null });
    this.emit("message.updated", { id: `${runId}_answer`, threadId, runId, role: "assistant", text: reply, streaming: false, createdAt: NOW, updatedAt: NOW });
    this.emit("run.updated", { id: runId, threadId, ordinal, userMessageId: messageId, status: "completed", requestedAt: NOW, startedAt: NOW, completedAt: NOW });
  }

  private startTurn(command: Record<string, unknown>): void {
    const threadId = String(command.threadId);
    const messageId = String(command.messageId);
    const script = this.options.turns?.[this.turnNumber] ?? completeTurn("T3 completed the fixture turn.");
    this.turnNumber += 1;
    // T3 steers a working run with an `auto` delivery instead of starting
    // another, or queues the message when the provider cannot steer.
    const busy = this.busy();
    const steered = busy && command.deliveryIntent === "auto" && !this.options.queueWhenBusy
      ? this.currentRun()
      : undefined;
    const queued = busy && !steered;
    const runId = steered?.id ?? `run_fixture_${++this.runNumber}`;
    if (!steered) {
      this.emit("thread.unsettled", { ...this.projection!.thread, settledOverride: null, settledAt: null });
    }
    this.emit("message.updated", {
      id: messageId, threadId, runId, role: "user", text: String(command.text),
      attachments: command.attachments, streaming: false, createdAt: NOW, updatedAt: NOW,
    });
    if (!steered) {
      // T3 numbers a thread's runs in order.
      const ordinal = Math.max(0, ...this.projection!.runs.map((run) => run.ordinal ?? 0)) + 1;
      this.emit("run.created", {
        id: runId, threadId, ordinal, userMessageId: messageId,
        status: queued ? "queued" : "running", requestedAt: NOW, startedAt: queued ? null : NOW, completedAt: null,
      });
    }
    // A queued message does no work until T3 starts it.
    if (!queued) this.live.push(...(steered ? this.options.turns?.[this.turnNumber - 1] ?? [] : script));
    for (const stream of this.streams) stream.wake();
  }

  private threadSequence(): number {
    return this.log.at(-1)?.sequence ?? this.sequence;
  }

  private snapshotFor(threadId: string): T3ThreadSnapshot {
    if (!this.projection || this.projection.thread.id !== threadId) {
      throw new Error(`Fixture thread ${threadId} does not exist.`);
    }
    return { snapshotSequence: this.threadSequence(), projection: structuredClone(this.projection) };
  }
}

/** The assistant's answer for the current run. */
export function assistantMessage(text: string, streaming = false): FixtureStep {
  return (fixture) => {
    const run = fixture.currentRun();
    fixture.emit("message.updated", {
      id: `${run.id}_answer`, threadId: run.threadId, runId: run.id, role: "assistant",
      text, streaming, createdAt: NOW, updatedAt: NOW,
    });
    return undefined;
  };
}

/** Moves the current run to a status, as T3's run lifecycle does. */
export function runStatus(status: string): FixtureStep {
  return (fixture) => {
    const run = fixture.currentRun();
    const terminal = !["preparing", "queued", "starting", "running", "waiting"].includes(status);
    fixture.emit("run.updated", { ...run, status, completedAt: terminal ? NOW : null });
    return undefined;
  };
}

/** A provider failure T3 records against the current run; permanent unless classed otherwise. */
export function runError(
  message: string,
  failure: { class: string; retryable: boolean } = { class: "provider_error", retryable: false },
): FixtureStep {
  return (fixture) => {
    const run = fixture.currentRun();
    fixture.emit("turn-item.updated", {
      id: `error_${run.id}`, type: "error", threadId: run.threadId, runId: run.id, status: "failed",
      failure: { ...failure, message, code: null }, updatedAt: NOW,
    });
    return undefined;
  };
}

/** A finished provider turn with T3's exact token totals. */
export function providerTurn(id: string, usage: Record<string, number>): FixtureStep {
  return (fixture) => {
    fixture.emit("provider-turn.updated", {
      id, status: "completed", startedAt: NOW, completedAt: NOW,
      turnTokenUsage: { usageScope: "main_agent", usageStatus: "complete", hasSubagents: false, ...usage },
    });
    return undefined;
  };
}

/** Any other domain event, delivered live. */
export function liveEvent(type: string, payload: Record<string, unknown>): FixtureStep {
  return (fixture) => {
    fixture.emit(type, payload);
    return undefined;
  };
}

/** A turn that answers, drains its checkpoint, and completes. */
export function completeTurn(answer: string): FixtureStep[] {
  return [assistantMessage(answer), runStatus("waiting"), runStatus("completed")];
}

export function adapter(
  transport: FixtureT3Transport,
  options: Partial<ConstructorParameters<typeof T3EngineAdapter>[0]> = {},
): T3EngineAdapter {
  return new T3EngineAdapter({
    transport,
    initialCatalog: catalog(),
    now: () => NOW,
    initialReconnectDelayMs: 0,
    maxReconnectDelayMs: 0,
    restartContinuationWaitMs: 0,
    ...options,
  });
}

function catalog() {
  return EngineModelCatalogSchema.parse({
    adapterId: "t3",
    accountId: "provider_fixture",
    observedAt: NOW,
    availability: "available",
    models: [{
      adapterId: "t3",
      accountId: "provider_fixture",
      modelId: "gpt-5.6-luna",
      available: true,
      inputModalities: ["text", "image"],
      tools: ["repository.read", "repository.edit", "shell"],
      plugins: [],
      maximumComplexity: "advanced",
      costClass: "premium",
      latencyClass: "standard",
      reasoningEfforts: ["low", "medium", "high", "max"],
      automaticTaskKinds: ["simple-fix"],
      defaultReasoningEffort: "medium",
    }],
  });
}

export function route(): EngineRouteSelection {
  return EngineRouteSelectionSchema.parse({
    selectionId: "route_t3_fixture",
    selectedAt: NOW,
    taskKind: "simple-fix",
    adapterId: "t3",
    accountId: "provider_fixture",
    modelId: "gpt-5.6-luna",
    reasoningEffort: "max",
    requirement: {
      taskKind: "simple-fix",
      requiredInputModalities: ["text"],
      requiredTools: [],
      requiredPlugins: [],
      minimumComplexity: "advanced",
      adapterId: "t3",
      accountId: "provider_fixture",
      modelId: "gpt-5.6-luna",
      reasoningEffort: "max",
      reason: "Fixture exact route.",
    },
    advertised: {
      inputModalities: ["text"],
      tools: ["repository.read", "repository.edit", "shell"],
      plugins: [],
      maximumComplexity: "advanced",
      automaticTaskKinds: ["simple-fix"],
      defaultReasoningEffort: "medium",
    },
    reason: "Fixture exact route.",
  });
}

export function runRequest(selectedRoute: EngineRouteSelection): EngineRunRequest {
  return {
    runId: "job_t3_fixture",
    incident: {
      id: "incident_t3_fixture",
      organizationId: "org_fixture",
      correlationId: "correlation_t3_fixture",
      traceId: "trace_t3_fixture",
      fingerprint: "fingerprint_t3_fixture",
      state: "active",
      status: "investigating",
      severity: "error",
      title: "Fixture incident",
      error: {
        organizationId: "org_fixture",
        source: "flat-file",
        service: "fixture",
        environment: "test",
        severity: "error",
        message: "Fixture failure",
        occurredAt: NOW,
        repository: { slug: "fixture/repo" },
        attributes: {},
      },
      firstSeenAt: NOW,
      lastSeenAt: NOW,
      occurrences: 1,
      priority: {
        computed: 1,
        severityScore: 1,
        recurrenceScore: 0,
        impactScore: 0,
      },
      timeline: [],
    },
    policy: RepositoryPolicySchema.parse({
      slug: "fixture/repo",
      verification: {
        fullSuite: [[
          "/opt/node-v24/bin/node",
          "/opt/node-v24/lib/node_modules/npm/bin/npm-cli.js",
          "test",
        ]],
      },
    }),
    workingDirectory: process.cwd(),
    instructionFiles: [],
    settings: {
      adapterId: "t3",
      accountId: "provider_fixture",
      model: "gpt-5.6-luna",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    },
    route: selectedRoute,
  };
}
