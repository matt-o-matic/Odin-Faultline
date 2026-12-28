import { describe, expect, it } from "vitest";
import type {
  DuplicateClassificationResult,
  EngineAdapter,
  EngineClassificationResult,
  EngineModelCatalog,
  EngineRouteSelection,
  TriageTask,
} from "@faultline/contracts";
import { TriageWorker } from "./triage-worker.js";
import { StationEngineRouter } from "./engine-router.js";

describe("TriageWorker", () => {
  it("binds a strict classification to the actual adapter/account and claim attempt", async () => {
    const updates: unknown[] = [];
    const engine = new TestEngine({
      nano: {
        classification: "non-fatal",
        confidence: 0.91,
        rationale: "password=super-secret was handled.",
        resolvedModel: "test-luna",
      },
      mini: {
        severity: "error",
        recovery: "recovered",
        userImpact: "low",
        confidence: 0.82,
        rationale: "The retry succeeded.",
        resolvedModel: "test-luna",
      },
    });
    const router = new StationEngineRouter([engine]);
    await router.refreshCatalogs();
    const worker = new TriageWorker(
      brokerFor(triageTask(), updates),
      "dev_triage",
      engine,
      router,
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(updates).toEqual([
      expect.objectContaining({
        state: "complete",
        claimAttempt: 2,
        result: expect.objectContaining({
          engine: {
            adapterId: "codex",
            accountId: "acct_active",
            route: expect.objectContaining({
              taskKind: "mini-triage",
              modelId: "test-luna",
            }),
          },
          nano: expect.objectContaining({
            classification: "non-fatal",
            rationale: "password=[redacted] was handled.",
          }),
          mini: expect.objectContaining({
            recovery: "recovered",
          }),
        }),
      }),
    ]);
    expect(worker.health()).toMatchObject({
      activeTask: undefined,
      lastFailure: undefined,
    });
    expect(worker.health().lastCompletedAt).toBeTruthy();
  });

  it("reports a bounded redacted retryable failure instead of false success", async () => {
    const updates: unknown[] = [];
    const engine = new TestEngine(undefined, new Error(
      "access_token=super-secret classifier unavailable",
    ));
    const worker = new TriageWorker(
      brokerFor(triageTask(), updates),
      "dev_triage",
      engine,
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(updates).toEqual([
      {
        state: "failed",
        claimAttempt: 2,
        reason: "access_token=[redacted] classifier unavailable",
        retryable: true,
      },
    ]);
    expect(worker.health().lastFailure).not.toContain("super-secret");
  });

  it("fails safely when the active engine identity changes mid-assessment", async () => {
    const updates: unknown[] = [];
    const engine = new TestEngine({
      nano: {
        classification: "uncertain",
        confidence: 0.5,
        rationale: "Insufficient evidence.",
        resolvedModel: "small-mini",
      },
    });
    engine.changeAccountDuringClassification = true;
    const worker = new TriageWorker(
      brokerFor(triageTask(false), updates),
      "dev_triage",
      engine,
    );

    await worker.accept("tri_worker-test");

    expect(updates).toEqual([
      expect.objectContaining({
        state: "failed",
        reason: expect.stringMatching(/account changed/i),
      }),
    ]);
  });

  it("fails duplicate classification open when the engine lacks the capability", async () => {
    const updates: unknown[] = [];
    const worker = new TriageWorker(
      brokerFor(triageTask(true, duplicateCandidates()), updates),
      "dev_triage",
      new TestEngine(classification()),
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(updates).toEqual([
      expect.objectContaining({
        state: "complete",
        result: expect.objectContaining({
          duplicateClassification: expect.objectContaining({
            verdict: "unique",
            failOpen: true,
            rationale: expect.stringMatching(/does not support/i),
          }),
        }),
      }),
    ]);
  });

  it("attaches a redacted duplicate verdict from a capable engine", async () => {
    const updates: unknown[] = [];
    const engine = new DuplicateCapableEngine(classification(), {
      verdict: "likely-duplicate",
      candidateIncidentId: "inc_prior",
      causalEvidence: "access_token=super-secret same null frame in checkout.submit.",
      rationale: "Same failing operation and cause.",
      canonicalTitle: "Checkout submit dereferences a null cart",
      failOpen: false,
      classifiedAt: "2026-07-24T00:00:03.000Z",
    });
    const worker = new TriageWorker(
      brokerFor(triageTask(true, duplicateCandidates()), updates),
      "dev_triage",
      engine,
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(updates).toEqual([
      expect.objectContaining({
        state: "complete",
        result: expect.objectContaining({
          duplicateClassification: expect.objectContaining({
            verdict: "likely-duplicate",
            candidateIncidentId: "inc_prior",
            causalEvidence: "access_token=[redacted] same null frame in checkout.submit.",
          }),
        }),
      }),
    ]);
  });

  it("routes duplicate classification end-to-end from the advertised catalog at the highest effort", async () => {
    const updates: unknown[] = [];
    const engine = new DuplicateCapableEngine(classification(), {
      verdict: "unique",
      rationale: "Different failing operation.",
      failOpen: false,
      classifiedAt: "2026-07-24T00:00:03.000Z",
    });
    const router = new StationEngineRouter([engine]);
    await router.refreshCatalogs();
    const worker = new TriageWorker(
      brokerFor(triageTask(true, duplicateCandidates()), updates),
      "dev_triage",
      engine,
      router,
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(engine.duplicateRoute).toMatchObject({
      taskKind: "duplicate-classification",
      modelId: "test-luna",
      reasoningEffort: "max",
    });
    expect(updates).toEqual([
      expect.objectContaining({
        state: "complete",
        result: expect.objectContaining({
          duplicateClassification: expect.objectContaining({
            verdict: "unique",
            failOpen: false,
            modelId: "test-luna",
          }),
        }),
      }),
    ]);
  });

  it("fails duplicate classification open when no route is eligible, without failing triage", async () => {
    const updates: unknown[] = [];
    const engine = new TestEngine(classification());
    const router = new StationEngineRouter([engine]);
    await router.refreshCatalogs();
    const worker = new TriageWorker(
      brokerFor(triageTask(true, duplicateCandidates()), updates),
      "dev_triage",
      engine,
      router,
    );

    await expect(worker.accept("tri_worker-test")).resolves.toBe(true);

    expect(updates).toEqual([
      expect.objectContaining({
        state: "complete",
        result: expect.objectContaining({
          duplicateClassification: expect.objectContaining({
            verdict: "unique",
            failOpen: true,
          }),
        }),
      }),
    ]);
  });

  it("cannot report a first-occurrence task complete without mini triage", async () => {
    const updates: unknown[] = [];
    const worker = new TriageWorker(
      brokerFor(triageTask(true), updates),
      "dev_triage",
      new TestEngine({
        nano: {
          classification: "non-fatal",
          confidence: 0.9,
          rationale: "The process remained alive.",
          resolvedModel: "small-mini",
        },
      }),
    );

    await worker.accept("tri_worker-test");

    expect(updates).toEqual([
      expect.objectContaining({
        state: "failed",
        reason: expect.stringMatching(/required.*mini/i),
        retryable: true,
      }),
    ]);
  });
});

class TestEngine implements EngineAdapter {
  readonly id = "codex";
  readonly classification = { nanoClass: true, miniClass: true };
  accountId = "acct_active";
  changeAccountDuringClassification = false;

  constructor(
    private readonly result?: EngineClassificationResult,
    private readonly failure?: Error,
  ) {}

  accountReport() {
    const observedAt = new Date().toISOString();
    return {
      adapterId: this.id,
      adapterLabel: "Test engine",
      supportsLimitReporting: false,
      accounts: [{
        id: this.accountId,
        provider: this.id,
        label: "Test account",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable" as const,
          source: "unavailable" as const,
          collectedAt: observedAt,
          windows: [] as [],
          reason: "Test engine exposes no limits.",
        },
      }],
      observedAt,
    };
  }

  async refreshAccounts() {
    return this.accountReport();
  }

  modelCatalog(): EngineModelCatalog {
    return {
      adapterId: this.id,
      accountId: this.accountId,
      observedAt: new Date().toISOString(),
      availability: "available" as const,
      models: [{
        adapterId: this.id,
        accountId: this.accountId,
        modelId: "test-luna",
        available: true,
        inputModalities: ["text" as const],
        tools: ["repository.read", "repository.edit", "shell"],
        plugins: [],
        maximumComplexity: "standard" as const,
        costClass: "lowest" as const,
        latencyClass: "instant" as const,
        reasoningEfforts: ["low", "max"],
        defaultReasoningEffort: "max",
        automaticTaskKinds: [
          "nano-triage" as const,
          "mini-triage" as const,
          "simple-fix" as const,
        ],
      }],
    };
  }

  async refreshModelCatalog() {
    return this.modelCatalog();
  }

  async classify(): Promise<EngineClassificationResult> {
    if (this.failure) throw this.failure;
    if (this.changeAccountDuringClassification) this.accountId = "acct_changed";
    return this.result!;
  }

  async run(): Promise<never> {
    throw new Error("Full engine execution is outside lightweight triage.");
  }
}

class DuplicateCapableEngine extends TestEngine {
  duplicateRoute: EngineRouteSelection | undefined;

  constructor(
    result: EngineClassificationResult,
    private readonly duplicateResult: DuplicateClassificationResult,
  ) {
    super(result);
  }

  override modelCatalog() {
    const catalog = super.modelCatalog();
    return {
      ...catalog,
      models: catalog.models.map((model) => ({
        ...model,
        reasoningEfforts: ["low", "medium", "xhigh", "max"],
        automaticTaskKinds: [
          ...model.automaticTaskKinds,
          "duplicate-classification" as const,
        ],
      })),
    };
  }

  async classifyDuplicate(
    _task: TriageTask,
    _signal?: AbortSignal,
    route?: EngineRouteSelection,
  ): Promise<DuplicateClassificationResult> {
    this.duplicateRoute = route;
    return {
      ...this.duplicateResult,
      ...(route ? { modelId: route.modelId } : {}),
    };
  }
}

function classification(): EngineClassificationResult {
  return {
    nano: {
      classification: "non-fatal",
      confidence: 0.91,
      rationale: "The process remained alive.",
      resolvedModel: "test-luna",
    },
    mini: {
      severity: "error",
      recovery: "recovered",
      userImpact: "low",
      confidence: 0.82,
      rationale: "The retry succeeded.",
      resolvedModel: "test-luna",
    },
  };
}

function duplicateCandidates(): TriageTask["duplicateCandidates"] {
  return [{
    incidentId: "inc_prior",
    fingerprint: "fp_prior",
    title: "Checkout request failed",
    occurrences: 4,
    lastSeenAt: "2026-07-23T00:00:00.000Z",
    error: {
      organizationId: "org_default",
      source: "app-insights",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: "Checkout request failed",
      occurredAt: "2026-07-23T00:00:00.000Z",
      repository: { slug: "example/checkout" },
      attributes: {},
    },
  }];
}

function brokerFor(
  task: TriageTask,
  updates: unknown[],
): (path: string, init?: RequestInit) => Promise<Response> {
  let claimed = false;
  return async (path, init) => {
    if (path === `/api/agent/triage/${task.id}/claim`) {
      if (claimed) return new Response(null, { status: 204 });
      claimed = true;
      return Response.json(task);
    }
    if (path === `/api/agent/triage/${task.id}` && init?.method === "PATCH") {
      updates.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  };
}

function triageTask(
  includeMini = true,
  duplicateCandidates?: TriageTask["duplicateCandidates"],
): TriageTask {
  return {
    id: "tri_worker-test",
    organizationId: "org_default",
    incidentId: "inc_worker-test",
    state: "claimed",
    ...(duplicateCandidates ? { duplicateCandidates } : {}),
    error: {
      organizationId: "org_default",
      source: "app-insights",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: "Checkout request failed",
      occurredAt: "2026-07-24T00:00:00.000Z",
      repository: { slug: "example/checkout" },
      attributes: {},
    },
    includeMini,
    createdAt: "2026-07-24T00:00:00.000Z",
    updatedAt: "2026-07-24T00:00:02.000Z",
    claimedBy: "dev_triage",
    leasedAt: "2026-07-24T00:00:02.000Z",
    leaseExpiresAt: "2026-07-24T00:05:02.000Z",
    attempts: 2,
  };
}
