import { EngineRouteRequirementSchema, type EngineActivityEvent, type EngineSessionProgress } from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  T3CommandRejectedError,
  T3DependencyError,
  T3ProviderError,
  T3RouteUnavailableError,
  T3TransportError,
} from "./t3-client.js";
import { T3EngineAdapter } from "./t3-engine.js";
import { selectEngineRoute } from "./engine-router.js";
import { captureFailure } from "./test-promise.js";
import { t3Projection } from "./t3-projection.js";
import {
  adapter,
  assistantMessage,
  completeTurn,
  FixtureT3Transport,
  type FixtureStep,
  liveEvent,
  NOW,
  providerTurn,
  route,
  runError,
  runRequest,
  runStatus,
} from "./t3-engine-test-harness.js";

const settleConflict = () => new T3CommandRejectedError(
  "T3 rejected thread.settle: Thread fixture has active or blocked work and cannot be settled.",
  "thread.settle",
);

describe("T3 engine adapter", () => {
  it("reads canonical prompt counts without dispatching engine or settlement commands", async () => {
    const transport = new FixtureT3Transport();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    transport.getThread = async (id) => ({ snapshotSequence: 12, projection: t3Projection({
      thread: { id, projectId: "project" },
      messages: [
        { id: "initial", role: "user", createdAt: NOW },
        { id: "takeover", role: "user", createdAt: NOW },
        { id: "answer", role: "assistant", createdAt: NOW },
      ],
    })! });
    expect(await adapter(transport).readSessionPromptCount("thread", NOW)).toMatchObject({ count: 2, status: "complete", mergedAt: NOW });
    expect(transport.commands).toEqual([]);
    expect(timeout).toHaveBeenCalledWith(5_000);
    timeout.mockRestore();
  });

  it("routes screenshot investigations to explicitly selected Astra from the live T3 catalog", async () => {
    const transport = new FixtureT3Transport();
    const config = await transport.getServerConfig();
    config.providers[0]!.models = [{
      slug: "gpt-6-astra",
      optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "medium", isDefault: true }, { id: "xhigh" }] }],
    }];
    transport.getServerConfig = async () => config;
    const catalog = await adapter(transport).refreshModelCatalog();
    const selected = selectEngineRoute([catalog], EngineRouteRequirementSchema.parse({
      taskKind: "complex-fix", adapterId: "t3", modelId: "gpt-6-astra", reasoningEffort: "xhigh",
      requiredInputModalities: ["text", "image"], requiredTools: ["repository.read", "repository.edit", "shell"],
      minimumComplexity: "advanced", reason: "Investigate the supplied screenshot.",
    }), NOW);
    expect(selected).toMatchObject({ adapterId: "t3", modelId: "gpt-6-astra", reasoningEffort: "xhigh" });
  });

  it("discovers the complete live T3 model catalog and provider readiness", async () => {
    const t3 = new T3EngineAdapter({ transport: new FixtureT3Transport(), now: () => NOW });
    const catalog = await t3.refreshModelCatalog();

    expect(catalog.accountId).toBeUndefined();
    expect(catalog.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        accountId: "provider_fixture",
        modelId: "gpt-5.6-luna",
        available: true,
        reasoningEfforts: ["low", "medium", "high", "max"],
        defaultReasoningEffort: "max",
      }),
      expect.objectContaining({
        accountId: "grok_fixture",
        modelId: "grok-build",
        available: false,
        availabilityReason: expect.stringContaining("disabled"),
      }),
    ]));
    expect(t3.accountReport().accounts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "provider_fixture", active: true, authenticated: true }),
      expect.objectContaining({ id: "grok_fixture", active: false, authenticated: false }),
    ]));
  });

  it("creates the thread, dispatches the prompt, archives the whole run, and settles it", async () => {
    const transport = new FixtureT3Transport();
    const progress: EngineSessionProgress[] = [];
    const activity: EngineActivityEvent[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };
    request.onActivity = async (value) => { activity.push(value); };
    const result = await adapter(transport).run(request);

    expect(transport.commands.map((command) => command.type)).toEqual([
      "thread.create",
      "message.dispatch",
      "thread.settle",
    ]);
    expect(transport.commands[0]).toMatchObject({
      createdBy: "system",
      creationSource: "server",
      projectId: "project_fixture",
      title: "[Faultline] - job_t3_fixture",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
      modelSelection: {
        instanceId: "provider_fixture",
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "max" }],
      },
    });
    const dispatch = transport.commands[1]!;
    expect(dispatch).toMatchObject({
      threadId: transport.commands[0]!.threadId,
      messageId: expect.stringMatching(/^faultline_message_/),
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "auto",
      titleSeed: "[Faultline] - job_t3_fixture",
    });
    expect(dispatch.text).toContain(JSON.stringify([
      "/opt/node-v24/bin/node",
      "/opt/node-v24/lib/node_modules/npm/bin/npm-cli.js",
      "ci",
    ]));
    expect(dispatch.text).toContain("Do not substitute a shell-default Node or npm runtime");
    expect(dispatch.text).toContain("Run reasonable focused tests");

    // The prompt's run is replayed from the cursor held before it was sent.
    expect(transport.subscriptionsAfter[0]).toBe(3);
    expect(result.finalResponse).toBe("T3 completed the fixture turn.");
    expect(result.t3Session).toMatchObject({
      status: "completed",
      cursor: transport.log.at(-1)!.sequence,
      cursorState: "continuous",
      gapDetected: false,
      archiveComplete: true,
      promptCount: { count: 1, status: "complete" },
    });
    for (const type of ["message.updated", "run.created", "run.updated", "thread.settled"]) {
      expect(result.t3OrchestrationEvents).toContain(`"type":"${type}"`);
    }
    expect(result.t3OrchestrationEvents).toContain('"actor":"faultline"');
    expect(result.t3Transcript).toContain("Faultline developer investigation");
    expect(result.t3Transcript).toContain("T3 completed the fixture turn.");
    expect(progress.map((value) => value.phase)).not.toContain("event");
    expect(progress.at(-1)).toMatchObject({ phase: "completed", status: "completed" });
    expect(activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "assistant", summary: "T3 completed the fixture turn.", turnId: "run_fixture_1" }),
      expect.objectContaining({ kind: "turn", turnStatus: "completed", turnId: "run_fixture_1" }),
    ]));
  });

  it("waits for a run to finish its checkpoint before settling the thread", async () => {
    const transport = new FixtureT3Transport({
      turns: [[assistantMessage("done"), runStatus("waiting"), liveEvent("checkpoint.captured", { id: "checkpoint_1" }), runStatus("completed")]],
    });
    const result = await adapter(transport).run(runRequest(route()));

    expect(result.finalResponse).toBe("done");
    const settledAt = transport.log.findIndex((entry) => entry.event.type === "thread.settled");
    const completedAt = transport.log.findIndex((entry) =>
      entry.event.type === "run.updated" && (entry.event.payload as { status: string }).status === "completed");
    expect(completedAt).toBeGreaterThan(-1);
    expect(settledAt).toBeGreaterThan(completedAt);
  });

  it("retries a settlement T3 refuses while its work is unfinished", async () => {
    const transport = new FixtureT3Transport({
      rejectCommandType: "thread.settle",
      rejectWith: settleConflict(),
      rejectTimes: 1,
    });
    const result = await adapter(transport).run(runRequest(route()));

    expect(result.finalResponse).toBe("T3 completed the fixture turn.");
    expect(transport.commands.filter((command) => command.type === "thread.settle")).toHaveLength(2);
  });

  it("does not retry a settlement T3 rejects for another reason", async () => {
    const transport = new FixtureT3Transport({
      rejectCommandType: "thread.settle",
      rejectWith: new T3CommandRejectedError("T3 rejected thread.settle: Thread fixture is archived.", "thread.settle"),
    });
    await expect(adapter(transport).run(runRequest(route()))).rejects.toThrow(/archived/);
    expect(transport.commands.filter((command) => command.type === "thread.settle")).toHaveLength(1);
  });

  it("continues the same thread once after a transient provider failure", async () => {
    const transport = new FixtureT3Transport({
      turns: [
        [runError("Provider connection was lost.", { class: "transport_error", retryable: true }), runStatus("failed")],
        completeTurn("Recovered after the restart."),
      ],
    });
    const result = await adapter(transport).run(runRequest(route()));

    const prompts = transport.commands.filter((command) => command.type === "message.dispatch");
    expect(prompts).toHaveLength(2);
    expect(String(prompts[1]!.text)).toContain("Provider connection was lost.");
    expect(prompts[1]).not.toHaveProperty("titleSeed");
    expect(result.finalResponse).toBe("Recovered after the restart.");
  });

  it("never resumes a run that was deliberately stopped, whatever error the session last reported", async () => {
    const transport = new FixtureT3Transport({
      turns: [[
        runError("Provider session did not survive a server restart."),
        (fixture) => {
          fixture.emit("turn-item.updated", {
            id: "interrupt_1", type: "run_interrupt_request", runId: fixture.currentRun().id,
            threadId: fixture.currentRun().threadId, status: "completed", message: "Stop requested.",
          });
          return undefined;
        },
        runStatus("interrupted"),
      ]],
    });
    const progress: EngineSessionProgress[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };
    await expect(adapter(transport).run(request)).rejects.toThrow(/interrupted/i);
    expect(transport.commands.filter((command) => command.type === "message.dispatch")).toHaveLength(1);
    expect(progress.at(-1)).toMatchObject({ status: "interrupted", t3Session: { status: "interrupted", active: true } });
  });

  it("resumes a run T3's restart cancelled, or follows T3's own continuation of it", async () => {
    const restartCancel: FixtureStep = (fixture) => {
      fixture.emit("run.updated", { ...fixture.currentRun(), status: "cancelled", completedAt: NOW });
      return undefined;
    };
    const resumed = new FixtureT3Transport({ turns: [[restartCancel], completeTurn("Recovered after the restart.")] });
    const result = await adapter(resumed).run(runRequest(route()));
    const prompts = resumed.commands.filter((command) => command.type === "message.dispatch");
    expect(prompts).toHaveLength(2);
    expect(String(prompts[1]!.text)).toContain("T3 restarted before the turn finished");
    expect(result.finalResponse).toBe("Recovered after the restart.");

    // With continuation enabled, T3 starts the next run itself.
    const continued = new FixtureT3Transport({ turns: [[
      (fixture) => {
        // T3 cancels the run on restart and, with continuation on, queues its own follow-up.
        restartCancel(fixture);
        const cancelled = fixture.currentRun();
        fixture.emit("message.updated", { id: "continuation_message", threadId: cancelled.threadId, role: "user",
          text: "Continue after the restart.", createdBy: "system", createdAt: NOW, updatedAt: NOW });
        fixture.emit("run.created", { id: "run_continuation", threadId: cancelled.threadId, ordinal: 2,
          userMessageId: "continuation_message", restartContinuationOfRunId: cancelled.id, status: "running",
          requestedAt: NOW, startedAt: NOW, completedAt: null });
        return undefined;
      },
      ...completeTurn("Continued by T3."),
    ]] });
    const following = await adapter(continued, { restartContinuationWaitMs: 1_000 }).run(runRequest(route()));
    expect(continued.commands.filter((command) => command.type === "message.dispatch")).toHaveLength(1);
    expect(following.finalResponse).toBe("Continued by T3.");
    expect(following.t3Session?.promptCount).toMatchObject({ count: 1 });
  });

  it("finishes when T3 holds an operator's queued message after a failure, without settling around it", async () => {
    const transport = new FixtureT3Transport({ turns: [[
      (fixture) => {
        const ours = fixture.currentRun();
        fixture.emit("message.updated", { id: "operator_queued", threadId: ours.threadId, role: "user", text: "Also check logs.",
          createdBy: "user", createdAt: NOW, updatedAt: NOW });
        fixture.emit("run.created", { id: "run_operator", threadId: ours.threadId, ordinal: 9, userMessageId: "operator_queued",
          status: "queued", queueHeld: false, requestedAt: NOW, startedAt: null, completedAt: null });
        return undefined;
      },
      runError("Prompt is too long."),
      (fixture) => {
        const ours = fixture.projection!.runs.find((run) => run.id === "run_fixture_1")!;
        const queued = fixture.projection!.runs.find((run) => run.id === "run_operator")!;
        fixture.emit("run.updated", { ...ours, status: "failed", completedAt: NOW });
        fixture.emit("run.updated", { ...queued, queueHeld: true });
        return undefined;
      },
    ]] });
    const failure = await captureFailure(adapter(transport).run(runRequest(route())));
    expect(failure).toBeInstanceOf(T3ProviderError);
    expect(transport.commands.map((command) => command.type)).toEqual(["thread.create", "message.dispatch"]);
  });

  it("withdraws Faultline's own queued message on Stop instead of interrupting an operator's run", async () => {
    const transport = new FixtureT3Transport({ queueWhenBusy: true });
    const t3 = adapter(transport);
    const first = await t3.run(runRequest(route()));
    // The operator is working in the thread when Faultline follows up.
    const threadId = transport.projection!.thread.id;
    transport.emit("message.updated", { id: "operator_message", threadId, role: "user", text: "Operator work.",
      createdBy: "user", createdAt: NOW, updatedAt: NOW });
    transport.emit("run.created", { id: "run_operator", threadId, ordinal: 2, userMessageId: "operator_message",
      status: "running", requestedAt: NOW, startedAt: NOW, completedAt: null });
    const resumed = t3.resume(runRequest(route()), {
      sessionId: first.sessionId!, message: "Faultline follow-up.", cursor: first.t3Session?.cursor, t3Session: first.t3Session,
    }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ours = transport.projection!.runs.at(-1)!;
    expect(ours).toMatchObject({ status: "queued" });

    await t3.interrupt("job_t3_fixture");
    expect(transport.commands.at(-1)).toMatchObject({ type: "queued-run.cancel", runId: ours.id });
    expect(transport.projection!.runs.find((run) => run.id === "run_operator")).toMatchObject({ status: "running" });
    transport.emit("run.updated", { ...transport.projection!.runs.find((run) => run.id === "run_operator")!, status: "completed", completedAt: NOW });
    expect(String((await resumed as Error).message)).toMatch(/interrupted/i);
  });

  it("reports T3's exact per-turn token totals on the session", async () => {
    const transport = new FixtureT3Transport({
      turns: [[
        providerTurn("provider_turn_1", { inputTokens: 25_262, cachedInputTokens: 13_056, outputTokens: 221 }),
        providerTurn("provider_turn_2", {
          inputTokens: 34_107, cachedInputTokens: 25_088, cacheCreationTokens: 9_000, outputTokens: 140, reasoningTokens: 22,
        }),
        ...completeTurn("done"),
      ]],
    });
    const result = await adapter(transport).run(runRequest(route()));

    expect(result.t3Session?.usage).toMatchObject({
      requests: 0,
      turns: 2,
      inputTokens: 59_369,
      cachedInputTokens: 38_144,
      cacheWriteTokens: 9_000,
      outputTokens: 361,
      reasoningOutputTokens: 22,
      fromSequence: 0,
    });
    expect(result.t3Session?.usage?.cacheEstimated).toBeUndefined();
    expect(result.t3OrchestrationEvents).toContain('"inputTokens":34107');
  });

  it("uploads prompt images to T3 and dispatches the stored attachments", async () => {
    const transport = new FixtureT3Transport();
    const request = runRequest(route());
    request.imageAttachments = [{ type: "image", name: "screen.png", mimeType: "image/png", sizeBytes: 3, dataUrl: "data:image/png;base64,AAAA" }];
    await adapter(transport).run(request);

    const dispatch = transport.commands.find((command) => command.type === "message.dispatch")!;
    expect(transport.persisted).toEqual([{ messageId: dispatch.messageId, uploaded: request.imageAttachments, attachments: dispatch.attachments }]);
    expect(dispatch.attachments).toEqual([{ type: "image", id: "attachment_0", name: "screen.png", mimeType: "image/png", sizeBytes: 3 }]);
    expect(JSON.stringify(dispatch)).not.toContain("base64");
  });

  it("keeps a quiet subscription open with keep-alive", async () => {
    const transport = new FixtureT3Transport();
    await adapter(transport).run(runRequest(route()));
    expect(transport.subscriptionKeepAlive.every(Boolean)).toBe(true);
  });

  it("archives a replayed event once and never applies an older event over a newer read", async () => {
    const transport = new FixtureT3Transport({
      turns: [[
        assistantMessage("first draft", true),
        // T3 redelivers the same sequence after a reconnect boundary.
        (fixture) => {
          const last = fixture.log.at(-1)!;
          return [{ kind: "event", sequence: last.sequence, event: last.event }];
        },
        ...completeTurn("final answer"),
      ]],
    });
    const result = await adapter(transport).run(runRequest(route()));

    const draft = transport.log.find((entry) =>
      (entry.event.payload as { text?: string }).text === "first draft")!;
    expect(result.t3OrchestrationEvents?.match(new RegExp(`"sequence":${draft.sequence},`, "g"))).toHaveLength(1);
    expect(result.finalResponse).toBe("final answer");
  });

  it("synchronizes an operator's own turns before a retained follow-up and never creates a second thread", async () => {
    const transport = new FixtureT3Transport();
    const t3 = adapter(transport);
    const first = await t3.run(runRequest(route()));
    transport.operatorTurn("An operator added this context.", "Provider observed the operator context.");
    const resumed = await t3.resume(runRequest(route()), {
      sessionId: first.sessionId!,
      message: "Continue from the retained T3 thread.",
      cursor: first.t3Session?.cursor,
      t3Session: first.t3Session,
    });

    expect(resumed.sessionId).toBe(first.sessionId);
    expect(resumed.t3Transcript).toContain("An operator added this context.");
    expect(resumed.t3Transcript).toContain("Provider observed the operator context.");
    expect(resumed.t3OrchestrationEvents).toContain('"actor":"human"');
    expect(transport.commands.map((command) => command.type)).toEqual([
      "thread.create",
      "message.dispatch",
      "thread.settle",
      "message.dispatch",
      "thread.settle",
    ]);
    const followUp = transport.commands.filter((command) => command.type === "message.dispatch").at(-1);
    expect(followUp).not.toHaveProperty("titleSeed");
    // The retained thread already holds the investigation envelope, so a
    // follow-up carries the operator's message and nothing else.
    expect(followUp?.text).toBe("Continue from the retained T3 thread.");
    expect(resumed.t3Session?.promptCount).toMatchObject({ count: 3, status: "complete" });
  });

  it("restores full-access and default modes before a retained follow-up", async () => {
    const transport = new FixtureT3Transport();
    const t3 = adapter(transport);
    const first = await t3.run(runRequest(route()));
    transport.emit("thread.runtime-mode-updated", { ...transport.projection!.thread, runtimeMode: "approval-required" });
    transport.emit("thread.interaction-mode-updated", { ...transport.projection!.thread, interactionMode: "plan" });
    await t3.resume(runRequest(route()), {
      sessionId: first.sessionId!, message: "Continue.", cursor: first.t3Session?.cursor, t3Session: first.t3Session,
    });
    expect(transport.commands.map((command) => command.type).slice(3)).toEqual([
      "thread.runtime-mode.set",
      "thread.interaction-mode.set",
      "message.dispatch",
      "thread.settle",
    ]);
  });

  it("resumes an interrupted turn on the same T3 thread", async () => {
    const transport = new FixtureT3Transport({
      turns: [[assistantMessage("partial provider output"), runStatus("interrupted")], completeTurn("resumed provider output")],
    });
    const progress: EngineSessionProgress[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };
    await expect(adapter(transport).run(request)).rejects.toThrow(/interrupted/i);
    const interrupted = progress.find((value) => value.status === "interrupted");
    expect(interrupted?.t3Session).toMatchObject({ status: "interrupted", active: true });
    expect(progress.at(-1)?.status).toBe("interrupted");

    const resumed = await adapter(transport).resume(runRequest(route()), {
      sessionId: interrupted!.sessionId!,
      message: "Resume the interrupted T3 turn.",
      cursor: interrupted!.cursor,
      t3Session: interrupted!.t3Session,
    });
    expect(resumed.sessionId).toBe(interrupted!.sessionId);
    expect(resumed.finalResponse).toBe("resumed provider output");
    expect(transport.commands.filter((command) => command.type === "thread.create")).toHaveLength(1);
    expect(transport.commands.filter((command) => command.type === "message.dispatch")).toHaveLength(2);
    expect(transport.commands.filter((command) => command.type === "thread.settle")).toHaveLength(2);
  });

  it("stops the active run with run.interrupt and steers a working run with a new message", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transport = new FixtureT3Transport({
      turns: [[assistantMessage("working"), () => undefined]],
    });
    const t3 = adapter(transport);
    const originalSubscribe = transport.subscribeThread.bind(transport);
    transport.subscribeThread = (...args) => {
      if (transport.subscriptionsAfter.length === 0) queueMicrotask(release);
      return originalSubscribe(...args);
    };
    const running = t3.run(runRequest(route())).catch((error: unknown) => error);
    await gate;
    await new Promise((resolve) => setTimeout(resolve, 0));

    await t3.steer("job_t3_fixture", "Prefer the smaller change.");
    const steer = transport.commands.at(-1)!;
    expect(steer).toMatchObject({ type: "message.dispatch", text: "Prefer the smaller change.", deliveryIntent: "auto" });

    await t3.interrupt("job_t3_fixture");
    expect(transport.commands.at(-1)).toMatchObject({ type: "run.interrupt", runId: "run_fixture_1" });
    const outcome = await running;
    expect(String((outcome as Error).message)).toMatch(/interrupted/i);
  });

  it("reconnects from the cursor after the stream drops and stops only after the recovery window", async () => {
    const reconnecting = new FixtureT3Transport({
      turns: [[assistantMessage("partial provider output", true), { close: true }, ...completeTurn("reconnected answer")]],
    });
    const result = await adapter(reconnecting).run(runRequest(route()));
    expect(result.finalResponse).toBe("reconnected answer");
    const partial = reconnecting.log.find((entry) =>
      (entry.event.payload as { text?: string }).text === "partial provider output")!;
    expect(reconnecting.subscriptionsAfter.slice(0, 2)).toEqual([3, partial.sequence]);
    expect(result.t3OrchestrationEvents?.match(new RegExp(`"sequence":${partial.sequence},`, "g"))).toHaveLength(1);

    const manyReconnects = new FixtureT3Transport({
      turns: [[{ close: true }, { close: true }, { close: true }, { close: true }, ...completeTurn("eventual answer")]],
    });
    await expect(adapter(manyReconnects).run(runRequest(route()))).resolves.toMatchObject({ finalResponse: "eventual answer" });
    expect(manyReconnects.subscriptionsAfter.length).toBeGreaterThanOrEqual(5);

    const failed = new FixtureT3Transport({ turns: [[{ close: true }]] });
    await expect(adapter(failed, { reconnectRecoveryTimeoutMs: 0 }).run(runRequest(route())))
      .rejects.toBeInstanceOf(T3TransportError);
  });

  it("records a snapshot that replaces a replay as an archive gap but continues the follow-up", async () => {
    const transport = new FixtureT3Transport();
    const progress: EngineSessionProgress[] = [];
    const t3 = adapter(transport);
    const first = await t3.run(runRequest(route()));
    transport.operatorTurn("Long operator session.", "Many tool calls later.");
    transport.snapshotOnReplay = true;
    const resumeRequest = runRequest(route());
    resumeRequest.onSessionProgress = async (value) => { progress.push(value); };
    const resumed = await t3.resume(resumeRequest, {
      sessionId: first.sessionId!,
      cursor: first.t3Session!.cursor,
      t3Session: first.t3Session,
      message: "Resume after T3 sent a snapshot.",
    });

    expect(resumed.finalResponse).toBe("T3 completed the fixture turn.");
    expect(resumed.t3Transcript).toContain("Many tool calls later.");
    expect(resumed.t3Session).toMatchObject({
      cursorState: "snapshot-reset",
      snapshotResetReason: "upstream-snapshot-with-replay-cursor",
      snapshotResetFromCursor: first.t3Session!.cursor,
      gapDetected: true,
      archiveComplete: false,
    });
    expect(transport.commands.filter((command) => command.type === "message.dispatch")).toHaveLength(2);
  });

  it("retains provider failures as failed session evidence with T3's reason", async () => {
    const transport = new FixtureT3Transport({
      turns: [[assistantMessage("partial provider output"), runError("The provider rejected the request: quota exhausted."), runStatus("failed")]],
    });
    const progress: EngineSessionProgress[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };

    const failure = await captureFailure(adapter(transport).run(request));
    expect(failure).toBeInstanceOf(T3ProviderError);
    expect((failure as T3ProviderError).message).toContain("quota exhausted");
    expect((failure as T3ProviderError).engineFailure).toMatchObject({ code: "provider-failure", status: "provider" });
    expect(progress.at(-1)).toMatchObject({ status: "failed", t3Session: { cursor: transport.log.at(-1)!.sequence } });
    expect(transport.commands.at(-1)?.type).toBe("thread.settle");
  });

  it("refuses to create a T3 thread when auto-settlement is unavailable", async () => {
    const transport = new FixtureT3Transport({ threadSettlement: false });
    await expect(adapter(transport).run(runRequest(route()))).rejects.toThrow(/threadSettlement|auto-settle/i);
    expect(transport.commands).toEqual([]);
  });

  it("does not publish a session when T3 rejects thread creation", async () => {
    const transport = new FixtureT3Transport({ rejectCommandType: "thread.create" });
    const progress: EngineSessionProgress[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };

    await expect(adapter(transport).run(request)).rejects.toBeInstanceOf(T3RouteUnavailableError);
    expect(progress).toEqual([]);
    expect(transport.commands.map((command) => command.type)).toEqual(["thread.create"]);
  });

  it("retains partial failure progress, excludes credentials, and does not fabricate an actor", async () => {
    const transport = new FixtureT3Transport({
      turns: [[liveEvent("plan.updated", {
        id: "plan_1",
        text: "human note Bearer abcdefghijklmnopqrstuvwxyz123456",
        api_key: "sk-test-secret-value-should-not-persist",
        nested: { subscription_token: "sub-secret" },
      }), { close: true }]],
    });
    const progress: EngineSessionProgress[] = [];
    const request = runRequest(route());
    request.onSessionProgress = async (value) => { progress.push(value); };
    await expect(adapter(transport, { reconnectRecoveryTimeoutMs: 0 }).run(request)).rejects.toBeInstanceOf(T3TransportError);
    const failed = progress.at(-1);
    expect(failed?.status).toBe("failed");
    expect(failed?.t3Session?.cursor).toBe(transport.log.at(-1)!.sequence);
    expect(failed?.t3OrchestrationEvents).toContain('"type":"plan.updated"');
    expect(failed?.t3OrchestrationEvents).not.toContain("sk-test-secret");
    expect(failed?.t3OrchestrationEvents).not.toContain("sub-secret");
    expect(failed?.t3OrchestrationEvents).toContain('"nested"');
    expect(failed?.t3OrchestrationEvents).not.toContain('"actor":"t3","eventId":"event_');
  });

  it("reports a rejected T3 prompt as an unavailable route", async () => {
    const rejected = new FixtureT3Transport({ rejectCommandType: "message.dispatch" });
    const rejection = await captureFailure(adapter(rejected).run(runRequest(route())));
    expect(rejection).toBeInstanceOf(T3RouteUnavailableError);
    expect((rejection as T3RouteUnavailableError).engineFailure).toMatchObject({
      code: "route-unavailable",
      status: "dependency",
      adapterId: "t3",
      modelId: "gpt-5.6-luna",
    });
    expect(rejected.commands.map((command) => command.type)).toEqual(["thread.create", "message.dispatch"]);
  });

  it("archives an already-archived thread without failing", async () => {
    const transport = new FixtureT3Transport();
    transport.dispatch = async () => {
      throw new T3CommandRejectedError("T3 rejected thread.archive: Thread fixture is archived.", "thread.archive");
    };
    await expect(adapter(transport).archiveSession("fixture")).resolves.toBeUndefined();
    transport.dispatch = async () => { throw new T3DependencyError("T3 is unavailable."); };
    await expect(adapter(transport).archiveSession("fixture")).rejects.toBeInstanceOf(T3DependencyError);
  });
});
