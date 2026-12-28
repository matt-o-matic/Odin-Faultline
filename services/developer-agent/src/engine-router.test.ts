import {
  EngineAccountReportSchema,
  EngineModelCatalogSchema,
  EngineRoutingPolicySchema,
  type EngineAdapter,
  type EngineClassificationResult,
  type EngineModelCapability,
  type EngineRunRequest,
  type EngineRunResult,
  type EngineRouteEvent,
  type Incident,
  type TriageTask,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  changeEscalationReason,
  handoffEngineExecution,
  handoffState,
  resumeEngineExecution,
  retainedRouteEvent,
  startEngineExecution,
  verificationEscalationAllowed,
} from "./engine-execution.js";
import {
  LAST_KNOWN_GOOD_CATALOG_TTL_MS,
  StationEngineRouter,
  routeRequirement,
  selectEngineRoute,
} from "./engine-router.js";

describe("provider-neutral engine routing", () => {
  it("requires image input support when an investigation has screenshots", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "text-only", { costClass: "lowest", inputModalities: ["text"] }),
      model("codex", "vision", { costClass: "low", inputModalities: ["text", "image"] }),
    ]);
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    const result = await router.run({
      ...runRequest(),
      imageAttachments: [{ type: "image", name: "screenshot.png", mimeType: "image/png", sizeBytes: 8, dataUrl: "data:image/png;base64,iVBORw0KGgo=" }],
    });
    expect(result.route.modelId).toBe("vision");
  });

  it("uses adapter automatic preferences while preserving per-route reasoning defaults", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "luna", {
        costClass: "lowest",
        latencyClass: "fast",
        maximumComplexity: "standard",
        inputModalities: ["text", "image"],
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        automaticTaskKinds: [
          "nano-triage",
          "mini-triage",
          "duplicate-classification",
          "simple-fix",
        ],
        defaultReasoningEffort: "max",
      }),
      model("codex", "visual-mini", {
        costClass: "low",
        latencyClass: "fast",
        maximumComplexity: "standard",
        inputModalities: ["text", "image"],
        automaticTaskKinds: ["visual-validation"],
        defaultReasoningEffort: "low",
      }),
      model("codex", "frontier", {
        costClass: "premium",
        latencyClass: "standard",
        maximumComplexity: "advanced",
        inputModalities: ["text", "image"],
        reasoningEfforts: ["low", "xhigh"],
        automaticTaskKinds: ["complex-fix"],
        defaultReasoningEffort: "xhigh",
      }),
    ]);
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();

    await expect(router.select("nano-triage", {
      reason: "Classify a fatal signal.",
    })).resolves.toMatchObject({ modelId: "luna", reasoningEffort: "max" });
    await expect(router.select("mini-triage", {
      reason: "Triage the first occurrence.",
    })).resolves.toMatchObject({ modelId: "luna", reasoningEffort: "max" });
    await expect(router.select("duplicate-classification", {
      reason: "Compare this occurrence with duplicate candidates.",
    })).resolves.toMatchObject({ modelId: "luna", reasoningEffort: "max" });
    await expect(router.select("simple-fix", {
      reason: "Try a bounded backend fix.",
    })).resolves.toMatchObject({ modelId: "luna", reasoningEffort: "max" });
    await expect(router.select("visual-validation", {
      reason: "Inspect UI behavior.",
    })).resolves.toMatchObject({ modelId: "visual-mini" });
    await expect(router.select("complex-fix", {
      reason: "Repair a broad change.",
    })).resolves.toMatchObject({
      modelId: "frontier",
      reasoningEffort: "xhigh",
    });

    router.configureClassification({
      nanoClassTier: "nano-class",
      miniClassTier: "visual-mini",
    });
    expect(router.observation().effectiveRoutes.find(
      (route) => route.taskKind === "mini-triage",
    )).toMatchObject({ modelId: "visual-mini" });
    expect(router.observation().catalogs[0]?.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelId: "luna",
          costClass: "lowest",
          inputModalities: ["text", "image"],
        }),
      ]),
    );
  });

  it("does not select retained native Codex when the required T3 catalog is unavailable", async () => {
    const t3 = fakeAdapter("t3", [
      model("t3", "luna", {
        available: false,
        availabilityReason: "The operator-managed T3 environment is offline.",
      }),
    ]);
    const codex = fakeAdapter("codex", [
      model("codex", "spark", { costClass: "lowest" }),
    ]);
    const router = new StationEngineRouter([t3, codex]);
    await router.refreshCatalogs();

    await expect(router.select("simple-fix", {
      reason: "T3 is the required primary execution layer.",
    })).rejects.toThrow(/t3|eligible route|available/i);
  });

  it("retains a last-known-good catalog when a later refresh fails", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "luna", {
        automaticTaskKinds: ["simple-fix"],
      }),
    ]);
    const successfulRefresh = adapter.refreshModelCatalog!;
    let failRefresh = false;
    adapter.refreshModelCatalog = async () => {
      if (failRefresh) throw new Error("temporary catalog outage");
      return successfulRefresh();
    };
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    failRefresh = true;

    await router.refreshCatalogs();

    expect(router.catalogList()[0]).toMatchObject({
      availability: "available",
      models: [expect.objectContaining({ modelId: "luna" })],
      staleSince: expect.any(String),
      unavailableReason: expect.stringContaining("temporary catalog outage"),
    });
    await expect(router.select("simple-fix", {
      reason: "Use the retained catalog during a transient outage.",
    })).resolves.toMatchObject({ modelId: "luna" });
  });

  it("expires last-known-good catalogs for new work but preserves retained-session recovery", () => {
    const staleSince = "2026-08-18T12:00:00.000Z";
    const catalog = EngineModelCatalogSchema.parse({
      adapterId: "codex",
      observedAt: staleSince,
      staleSince,
      availability: "available",
      unavailableReason: "Last-known-good catalog after discovery failed.",
      models: [model("codex", "luna", {
        automaticTaskKinds: ["simple-fix"],
      })],
    });
    const requirement = routeRequirement("simple-fix", {
      adapterId: "codex",
      modelId: "luna",
      reason: "Use the exact retained route.",
    }, EngineRoutingPolicySchema.parse({}));
    const expiredAt = new Date(
      Date.parse(staleSince) + LAST_KNOWN_GOOD_CATALOG_TTL_MS + 1,
    ).toISOString();

    expect(() => selectEngineRoute([catalog], requirement, expiredAt))
      .toThrow(/not available/i);
    expect(selectEngineRoute([catalog], requirement, expiredAt, {
      allowExpiredLastKnownGood: true,
    })).toMatchObject({ modelId: "luna" });
  });

  it("keeps all invisible classification on native Codex when T3 is installed", async () => {
    const t3 = fakeAdapter("t3", [
      model("t3", "luna", {
        automaticTaskKinds: ["simple-fix"],
      }),
    ]);
    const codex = fakeAdapter("codex", [
      model("codex", "spark", {
        costClass: "lowest",
        automaticTaskKinds: [],
        reasoningEfforts: ["low"],
        defaultReasoningEffort: "low",
      }),
      model("codex", "luna", {
        automaticTaskKinds: [
          "nano-triage",
          "mini-triage",
          "duplicate-classification",
        ],
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
      }),
    ]);
    const router = new StationEngineRouter([t3, codex]);
    router.configure({
      routes: {
        "nano-triage": { adapterId: "t3", modelId: "luna" },
        "mini-triage": { adapterId: "t3", modelId: "luna" },
        "duplicate-classification": { adapterId: "t3", modelId: "luna" },
      },
      escalation: {
        broadChangeFileThreshold: 2,
        broadChangeLineThreshold: 200,
        verificationFailureThreshold: 1,
        visualValidationForUiChanges: true,
      },
    });
    router.configureClassification({
      nanoClassTier: "luna",
      miniClassTier: "luna",
    });
    await router.refreshCatalogs();

    await expect(router.select("nano-triage", {
      reason: "Classify without creating a T3 thread.",
    })).resolves.toMatchObject({
      adapterId: "codex",
      modelId: "luna",
      reasoningEffort: "max",
    });
    await expect(router.select("mini-triage", {
      reason: "Name and assess the incident without creating a T3 thread.",
    })).resolves.toMatchObject({ adapterId: "codex", modelId: "luna" });
    await expect(router.select("duplicate-classification", {
      reason: "Group the incident without creating a T3 thread.",
    })).resolves.toMatchObject({ adapterId: "codex", modelId: "luna" });

    router.configureClassification({
      nanoClassTier: "spark",
      miniClassTier: "gpt-5.3-codex-spark",
    });
    await expect(router.select("nano-triage", {
      reason: "Replace a retained Spark preference with Luna/max.",
    })).resolves.toMatchObject({
      adapterId: "codex",
      modelId: "luna",
      reasoningEffort: "max",
    });
  });

  it("lets an explicit tenant model and reasoning override win over adapter defaults", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "luna", {
        maximumComplexity: "standard",
        automaticTaskKinds: ["nano-triage", "mini-triage"],
        reasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "low",
      }),
      model("codex", "spark", {
        costClass: "lowest",
        automaticTaskKinds: [
          "nano-triage",
          "mini-triage",
          "simple-fix",
        ],
      }),
    ]);
    const router = new StationEngineRouter([adapter]);
    router.configure({
      routes: {
        "simple-fix": {
          adapterId: "codex",
          modelId: "luna",
          reasoningEffort: "high",
        },
      },
      escalation: {
        broadChangeFileThreshold: 2,
        broadChangeLineThreshold: 200,
        verificationFailureThreshold: 1,
        visualValidationForUiChanges: true,
      },
    });
    await router.refreshCatalogs();

    await expect(router.select("simple-fix", {
      reason: "A tenant explicitly selected Luna for this route.",
    })).resolves.toMatchObject({
      modelId: "luna",
      reasoningEffort: "high",
    });
  });

  it("lets a per-run launch override and its reasoning effort win over policy routes and automatic preference", async () => {
    const adapter = fakeAdapter("t3", [
      model("t3", "gpt-5.6-luna", {
        costClass: "lowest",
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
      }),
      model("t3", "claude-fable-5", {
        costClass: "premium",
        maximumComplexity: "advanced",
        automaticTaskKinds: [],
        reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
      }),
    ]);
    const router = new StationEngineRouter([adapter]);
    router.configure({
      routes: {
        "simple-fix": {
          adapterId: "t3",
          modelId: "gpt-5.6-luna",
          reasoningEffort: "max",
        },
      },
      escalation: {
        broadChangeFileThreshold: 2,
        broadChangeLineThreshold: 200,
        verificationFailureThreshold: 1,
        visualValidationForUiChanges: true,
      },
    });
    await router.refreshCatalogs();
    const settings = {
      adapterId: "t3",
      sandboxMode: "workspace-write" as const,
      approvalPolicy: "never" as const,
      networkAccessEnabled: false,
    };

    await expect(router.select("simple-fix", {
      reason: "An operator selected this model at investigation launch.",
    }, {
      ...settings,
      model: "claude-fable-5",
      reasoningEffort: "max",
    })).resolves.toMatchObject({
      modelId: "claude-fable-5",
      reasoningEffort: "max",
    });
    await expect(router.select("simple-fix", {
      reason: "An operator selected this model without an explicit effort.",
    }, {
      ...settings,
      model: "claude-fable-5",
    })).resolves.toMatchObject({
      modelId: "claude-fable-5",
      reasoningEffort: "high",
    });
  });

  it("treats plugins as hard eligibility gates and leaves engine-specific rankings in adapter data", () => {
    const catalog = EngineModelCatalogSchema.parse({
      adapterId: "claude-code",
      accountId: "acct_claude-code",
      observedAt: "2026-07-24T12:00:00.000Z",
      availability: "available",
      models: [
        model("claude-code", "quick", {
          costClass: "lowest",
          latencyClass: "instant",
          maximumComplexity: "standard",
        }),
        model("claude-code", "fable", {
          costClass: "premium",
          latencyClass: "standard",
          maximumComplexity: "advanced",
          plugins: ["reasoning.fable"],
        }),
      ],
    });
    const requirement = routeRequirement("complex-fix", {
      requiredPlugins: ["reasoning.fable"],
      reason: "This engine adapter requires its high-tier reasoning plugin.",
    }, {
      routes: {},
      escalation: {
        broadChangeFileThreshold: 2,
        broadChangeLineThreshold: 200,
        verificationFailureThreshold: 1,
        visualValidationForUiChanges: true,
      },
    });

    expect(selectEngineRoute([catalog], requirement)).toMatchObject({
      adapterId: "claude-code",
      modelId: "fable",
    });
  });

  it("rejects an unavailable or incapable exact override instead of silently substituting a model", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "spark", {
        costClass: "lowest",
        latencyClass: "instant",
        maximumComplexity: "standard",
        inputModalities: ["text"],
      }),
    ]);
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();

    await expect(router.select("visual-validation", {
      reason: "A user explicitly selected a text-only model.",
    }, {
      adapterId: "codex",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: false,
      model: "spark",
    })).rejects.toThrow(/lacks.*required/i);
    await expect(router.select("simple-fix", {
      reason: "A missing model was selected.",
    }, {
      adapterId: "codex",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: false,
      model: "not-present",
    })).rejects.toThrow(/not available/i);
  });

  it("hands the same Codex thread, worktree, and patch lineage to an image-capable model", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "spark", {
        costClass: "lowest",
        latencyClass: "instant",
        maximumComplexity: "standard",
        inputModalities: ["text"],
      }),
      model("codex", "visual", {
        costClass: "low",
        latencyClass: "fast",
        maximumComplexity: "standard",
        inputModalities: ["text", "image"],
      }),
    ], { resumable: true });
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    const request = runRequest();
    const first = await startEngineExecution({
      engine: adapter,
      router,
      request,
    });
    const manifest = {
      capturedAt: "2026-07-24T12:00:00.000Z",
      files: [{ path: "apps/web/src/App.tsx", state: "modified" as const }],
      preexistingFiles: [],
      diffSummary: "1 file changed",
    };
    const next = await handoffEngineExecution({
      execution: first,
      router,
      request,
      reason: "visual-validation-required",
      state: handoffState({
        baselineRevision: "a".repeat(40),
        manifest,
        patch: "diff --git a/App.tsx b/App.tsx",
      }),
    });

    expect(adapter.runCalls).toHaveLength(1);
    expect(adapter.resumeCalls).toHaveLength(1);
    expect(adapter.resumeCalls[0]?.input.sessionId).toBe("session_1");
    expect(adapter.resumeCalls[0]?.input.message).toContain(
      "same persistent task",
    );
    expect(adapter.resumeCalls[0]?.request).toMatchObject({
      workingDirectory: "C:/isolated/repo",
      settings: {
        model: "visual",
        sandboxMode: "read-only",
      },
    });
    expect(adapter.resumeCalls[0]?.request.handoff).toMatchObject({
      priorRoute: { modelId: "spark" },
      reason: "visual-validation-required",
      manifest,
    });
    expect(next.result.sessionId).toBe("session_1");
    expect(next.routeEvents).toHaveLength(2);
    expect(next.routeEvents[1]).toMatchObject({
      kind: "handoff",
      priorSelectionId: first.route?.selectionId,
      worktreeState: {
        baselineRevision: "a".repeat(40),
      },
    });
    expect(next.result.eventStream).toContain("faultline.engine_handoff");
  });

  it("keeps retained Codex resume on the selected adapter and carries the broker cursor", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "spark", { costClass: "lowest" }),
    ], { resumable: true });
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    const selected: string[] = [];
    const request = runRequest();
    request.onAdapterSelected = (value) => { selected.push(value.id); };
    const first = await startEngineExecution({ engine: adapter, router, request });
    const resumed = await resumeEngineExecution({
      engine: adapter,
      router,
      request,
      sessionId: first.result.sessionId!,
      message: "Continue the retained Codex task.",
      cursor: 77,
      routeEvent: first.routeEvents[0],
    });

    expect(selected).toEqual(["codex", "codex"]);
    expect(resumed.adapterId).toBe("codex");
    expect((adapter.resumeCalls[0]?.input as { cursor?: number }).cursor).toBe(77);
    expect(adapter.runCalls).toHaveLength(1);
    expect(adapter.resumeCalls).toHaveLength(1);
  });

  it.each([false, true])("recovers the retained T3 route with stale prior route=%s", async (staleRoute) => {
    const t3 = fakeAdapter("t3", [
      model("t3", "gpt-5.6-luna", {
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
      }),
    ], { resumable: true });
    const codex = fakeAdapter("codex", [model("codex", "spark", {})], {
      resumable: true,
    });
    const router = new StationEngineRouter([t3, codex]);
    await router.refreshCatalogs();
    const request = runRequest();

    const prior = await router.run(request);
    const session = {
      sessionId: "faultline_retained-session", threadId: "faultline_retained-session",
      routeSelectionId: "route_retained-session",
    };
    const event = retainedRouteEvent({
      engineSessionId: session.sessionId,
      t3Sessions: [session],
      engineRoutes: staleRoute ? [prior.event] : [],
    });
    expect(event).toBeUndefined();
    const resumed = await resumeEngineExecution({
      engine: codex,
      router,
      request,
      sessionId: "faultline_retained-session",
      message: "Continue the retained T3 task.",
      routeEvent: event,
      t3Session: {
        sessionId: "faultline_retained-session",
        environmentId: "environment_fixture",
        projectId: "project_fixture",
        threadId: "faultline_retained-session",
        adapterId: "t3",
        accountId: "acct_t3",
        modelId: "gpt-5.6-luna",
        reasoningEffort: "max",
        worktreePath: "C:/isolated/repo",
        routeSelectionId: "route_retained-session",
        status: "running",
        active: true,
        cursor: 12,
        cursorState: "continuous",
        gapDetected: false,
        archiveComplete: true,
        startedAt: "2026-07-24T12:00:00.000Z",
      },
    });

    expect(codex.resumeCalls).toHaveLength(0);
    expect(t3.resumeCalls).toHaveLength(1);
    expect(t3.resumeCalls[0]?.request.route).toMatchObject({
      selectionId: "route_retained-session",
      adapterId: "t3",
      accountId: "acct_t3",
      modelId: "gpt-5.6-luna",
      reasoningEffort: "max",
    });
    expect(resumed.routeEvents).toEqual([
      expect.objectContaining({
        engineSessionId: "faultline_retained-session",
        selection: expect.objectContaining({
          selectionId: "route_retained-session",
        }),
      }),
    ]);
  });

  it("persists the handoff route before starting a turn that fails", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "small", { costClass: "lowest", maximumComplexity: "standard" }),
      model("codex", "large", { costClass: "premium", maximumComplexity: "advanced" }),
    ], { resumable: true });
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    const persisted: EngineRouteEvent[] = [];
    const request = { ...runRequest(), onRouteSelected: (event: EngineRouteEvent) => { persisted.push(event); } };
    const first = await router.run(request);
    adapter.resume = async () => {
      expect(persisted.at(-1)).toMatchObject({ kind: "handoff", selection: { modelId: "large" } });
      throw new Error("turn interrupted");
    };
    await expect(router.handoff(request, first, "change-became-broad", {
      baselineRevision: "a".repeat(40),
      manifest: { capturedAt: new Date().toISOString(), files: [], preexistingFiles: [], diffSummary: "Change" },
    })).rejects.toThrow("turn interrupted");
    expect(persisted).toHaveLength(2);
  });

  it("does not resume route-less when retained route lineage is unavailable", async () => {
    const adapter = fakeAdapter("t3", [model("t3", "luna", {})], {
      resumable: true,
    });
    const router = new StationEngineRouter([adapter]);

    await expect(resumeEngineExecution({
      engine: adapter,
      router,
      request: runRequest(),
      sessionId: "faultline_missing-lineage",
      message: "Continue.",
    })).rejects.toThrow(/missing its exact provider\/model route lineage/i);
    expect(adapter.resumeCalls).toHaveLength(0);
  });

  it("detects UI and broad-change escalation without consulting account limits", async () => {
    const adapter = fakeAdapter("codex", [
      model("codex", "spark", {
        costClass: "lowest",
        latencyClass: "instant",
        maximumComplexity: "standard",
        inputModalities: ["text"],
      }),
    ]);
    const router = new StationEngineRouter([adapter]);
    await router.refreshCatalogs();
    const route = await router.select("simple-fix", {
      reason: "Start cheap.",
    });
    const policy = runRequest().policy;

    const manifestFor = (paths: string[]) => ({
      capturedAt: "2026-07-24T12:00:00.000Z",
      files: paths.map((path) => ({ path, state: "modified" as const })),
      preexistingFiles: [],
      diffSummary: "Change",
    });

    expect(changeEscalationReason({
      router,
      route,
      policy,
      manifest: manifestFor(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]),
    })).toBeUndefined();
    expect(changeEscalationReason({
      router,
      route,
      policy,
      manifest: manifestFor([
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
        "src/e.ts",
      ]),
    })).toBe("change-became-broad");
    const bigPatch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      ...Array.from({ length: 200 }, (_, index) => `+line ${index}`),
    ].join("\n");
    expect(changeEscalationReason({
      router,
      route,
      policy,
      manifest: manifestFor(["src/a.ts"]),
      patch: bigPatch,
    })).toBe("change-became-broad");
    expect(changeEscalationReason({
      router,
      route,
      policy,
      manifest: manifestFor(["src/a.ts"]),
      patch: "--- a/src/a.ts\n+++ b/src/a.ts\n+one line\n-old line",
    })).toBeUndefined();
    expect(changeEscalationReason({
      router,
      route,
      policy,
      manifest: manifestFor([
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/d.ts",
        "src/e.ts",
      ]),
      patch: bigPatch,
      modelOverridden: true,
    })).toBeUndefined();
    expect(verificationEscalationAllowed({
      router,
      route,
      failedAttempts: 1,
    })).toBe(true);
    expect(verificationEscalationAllowed({
      router,
      route,
      failedAttempts: 1,
      modelOverridden: true,
    })).toBe(false);
  });
});

function fakeAdapter(
  id: string,
  models: EngineModelCapability[],
  options: { resumable?: boolean } = {},
): EngineAdapter & {
  runCalls: EngineRunRequest[];
  resumeCalls: Array<{
    request: EngineRunRequest;
    input: { sessionId: string; message: string };
  }>;
} {
  const runCalls: EngineRunRequest[] = [];
  const resumeCalls: Array<{
    request: EngineRunRequest;
    input: { sessionId: string; message: string };
  }> = [];
  const observedAt = "2026-07-24T12:00:00.000Z";
  const report = EngineAccountReportSchema.parse({
    adapterId: id,
    adapterLabel: id,
    supportsLimitReporting: true,
    observedAt,
    accounts: [{
      id: `acct_${id}`,
      provider: id,
      label: "Local account",
      active: true,
      authenticated: true,
      limits: {
        availability: "unavailable",
        source: "unavailable",
        collectedAt: observedAt,
        windows: [],
        reason: "Limits are display-only and unavailable in this fixture.",
      },
    }],
  });
  const catalog = EngineModelCatalogSchema.parse({
    adapterId: id,
    accountId: `acct_${id}`,
    observedAt,
    availability: "available",
    models,
  });
  return {
    id,
    classification: { nanoClass: true, miniClass: true },
    runCalls,
    resumeCalls,
    supportsSessionResume: options.resumable,
    accountReport: () => report,
    refreshAccounts: async () => report,
    modelCatalog: () => catalog,
    refreshModelCatalog: async () => catalog,
    classify: async (
      _task: TriageTask,
      _signal?: AbortSignal,
      route?,
    ): Promise<EngineClassificationResult> => ({
      nano: {
        classification: "non-fatal",
        confidence: 0.9,
        rationale: "Handled.",
        resolvedModel: route?.modelId ?? models[0]!.modelId,
      },
    }),
    run: async (request: EngineRunRequest): Promise<EngineRunResult> => {
      runCalls.push(request);
      return {
        finalResponse: `Completed with ${request.settings?.model}.`,
        eventStream: JSON.stringify({
          type: "turn.completed",
          model: request.settings?.model,
        }),
        sessionId: `session_${runCalls.length}`,
        consumption: { inputTokens: 10, outputTokens: 2 },
      };
    },
    ...(options.resumable
      ? {
          resume: async (
            request: EngineRunRequest,
            input: { sessionId: string; message: string },
          ): Promise<EngineRunResult> => {
            resumeCalls.push({ request, input });
            return {
              finalResponse: `Continued with ${request.settings?.model}.`,
              eventStream: JSON.stringify({
                type: "turn.completed",
                model: request.settings?.model,
              }),
              sessionId: input.sessionId,
              consumption: { inputTokens: 12, outputTokens: 3 },
            };
          },
        }
      : {}),
  };
}

function model(
  adapterId: string,
  modelId: string,
  override: Partial<EngineModelCapability>,
): EngineModelCapability {
  return {
    adapterId,
    accountId: `acct_${adapterId}`,
    modelId,
    available: true,
    inputModalities: ["text"],
    tools: ["repository.read", "repository.edit", "shell"],
    plugins: [],
    maximumComplexity: "standard",
    costClass: "standard",
    latencyClass: "standard",
    reasoningEfforts: ["low"],
    automaticTaskKinds: [
      "nano-triage",
      "mini-triage",
      "simple-fix",
      "complex-fix",
      "visual-validation",
    ],
    ...override,
  };
}

function runRequest(): EngineRunRequest {
  return {
    runId: "job_router-test",
    incident: incident(),
    policy: {
      slug: "acme/app",
      defaultBranch: "main",
      testCommands: [["npm", "test"]],
      checkoutSelections: [],
      eligibleStationIds: [],
      scm: { adapterId: "github" },
      tracker: { adapterId: "github" },
      verification: {
        focused: [],
        fullSuite: [["npm", "test"]],
        uiPaths: [],
        uiCommands: [["npm", "run", "test:browser"]],
      },
      publication: {
        mode: "dry-run",
        issueApprovalRequired: true,
        changeRequestApprovalRequired: true,
        issueTags: [],
      },
      setupDocs: ["AGENTS.md"],
      associations: { services: [], processes: [], logPaths: [] },
    },
    workingDirectory: "C:/isolated/repo",
    instructionFiles: ["AGENTS.md"],
    settings: {
      adapterId: "codex",
      sandboxMode: "workspace-write",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    },
  };
}

function incident(): Incident {
  return {
    id: "inc_router-test",
    organizationId: "org_default",
    correlationId: "corr_router-test",
    traceId: "trace_router-test",
    fingerprint: "fingerprint-router-test",
    state: "open",
    status: "queued",
    severity: "error",
    title: "Checkout failed",
    error: {
      organizationId: "org_default",
      source: "flat-file",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: "Checkout failed",
      occurredAt: "2026-07-24T12:00:00.000Z",
      repository: { slug: "acme/app" },
      attributes: {},
    },
    firstSeenAt: "2026-07-24T12:00:00.000Z",
    lastSeenAt: "2026-07-24T12:00:00.000Z",
    occurrences: 1,
    priority: {
      computed: 1,
      severityScore: 1,
      recurrenceScore: 0,
      impactScore: 0,
    },
    timeline: [],
  };
}
