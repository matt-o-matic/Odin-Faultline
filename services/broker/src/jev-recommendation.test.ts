import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInventorySchema, AgentObservedStateSchema, IncidentSchema, InvestigationJobSchema, RepositoryDesiredStateSchema } from "@faultline/contracts";
import { askJev, buildJevInput } from "./jev-recommendation.js";
import { emptyData } from "./store-data.js";
import { BrokerStore } from "./store.js";
import { FileStateBackend } from "./file-state-backend.js";

const input: Parameters<typeof askJev>[0] = {
  rubricVersion: 2,
  rankingHash: "a".repeat(64),
  state: "A small backend bug in a synthetic incident.",
  truncated: false,
  choices: [{
    key: "route_1",
    route: { adapterId: "t3", modelId: "gpt-6-sol" },
    label: "GPT-6 Sol",
    ranking: { model: "GPT-6 Sol", intelligence: 8, cost_per_task: 6 },
    stationLimits: [{ availability: "available", collectedAt: "2026-09-24T10:00:00.000Z", windows: [{ label: "Weekly", usedPercent: 21 }] }],
  }],
};

describe("Jev response handling", () => {
  beforeEach(() => vi.stubEnv("JEV_RECOMMENDATION_MODE", "shadow"));
  afterEach(() => vi.unstubAllEnvs());

  it("records one automatic assessment without starting an investigation", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-jev-store-"));
    const previousKey = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = "";
    try {
      const store = new BrokerStore(join(root, "state.json"), { projectRoot: root });
      await store.initialize();
      const now = new Date().toISOString();
      const recorded = await store.recordError({
        organizationId: "org_jev", source: "flat-file", service: "api",
        environment: "production", severity: "error", message: "Synthetic failure",
        occurredAt: now, attributes: {},
      });
      expect(recorded.created).toBe(true);
      expect(recorded.incident.jevAssessments).toHaveLength(1);
      expect(recorded.incident.jevAssessments?.[0]?.rubricVersion).toBe(2);
      expect(await store.processNextJevAssessment()).toBe(true);
      const detail = await store.getIncidentDetail(recorded.incident.id, "org_jev");
      expect(detail?.incident.jevAssessments?.[0]?.status).toBe("unavailable");
      expect(detail?.investigation).toBeUndefined();
      const rerun = await store.rerunJevAssessment("org_jev", recorded.incident.id);
      expect(rerun?.status).toBe("pending");
      expect(rerun?.rubricVersion).toBe(2);
      expect((await store.getIncidentDetail(recorded.incident.id, "org_jev"))
        ?.incident.jevAssessments).toHaveLength(2);
      await mkdir(join(root, "config"));
      await writeFile(join(root, "config/model-rankings.json"), JSON.stringify([{
        model: "GPT-6 Sol", intelligence: 8, judgement: 8, design: 7,
        writing: 6, computer_use: 8, cost_per_task: 6, notes: "Test ranking",
      }]));
      process.env.JEV_API_KEY = "test-key";
      expect(await store.processNextJevAssessment()).toBe(true);
      const waiting = (await store.getIncidentDetail(recorded.incident.id, "org_jev"))
        ?.incident.jevAssessments?.[0];
      expect(waiting?.status).toBe("pending");
      expect(waiting?.attempts).toBe(1);
      expect(waiting?.retryAt).toBeDefined();
      expect(waiting?.input).toBeUndefined();
      vi.stubEnv("JEV_RECOMMENDATION_MODE", "off");
      const disabled = await store.recordError({
        organizationId: "org_jev", source: "flat-file", service: "api",
        environment: "production", severity: "error", message: "Different failure",
        occurredAt: now, attributes: {},
      });
      expect(disabled.incident.jevAssessments).toBeUndefined();
      expect(await store.processNextJevAssessment()).toBe(false);
    } finally {
      if (previousKey === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = previousKey;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("queues only the 20 most recently merged incidents once and records the executed route", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-jev-backfill-"));
    vi.stubEnv("JEV_API_KEY", "test-key");
    try {
      const backend = new FileStateBackend(join(root, "state.json"));
      const store = new BrokerStore(backend, { projectRoot: root });
      await store.initialize();
      const data = emptyData();
      for (let index = 0; index < 21; index += 1) {
        const at = new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString();
        data.incidents.push(IncidentSchema.parse({
          id: `inc_merged_${index}`, organizationId: "org_jev",
          correlationId: `cor_${index}`, traceId: `trace_${index}`, fingerprint: `fp_${index}`,
          state: "closed", status: "resolved", severity: "error", title: `Failure ${index}`,
          error: { organizationId: "org_jev", source: "flat-file", service: "api",
            environment: "production", severity: "error", message: `Failure ${index}`,
            occurredAt: at, repository: { slug: "acme/api" }, attributes: {} },
          occurrences: 1, firstSeenAt: at, lastSeenAt: at,
          timeline: [{ id: `evt_${index}`, at, kind: "pull-request",
            label: "PR merged. Incident closed", detail: "Do not send this outcome to Jev" }],
          closure: { code: "already-addressed", closedAt: at, closedBy: "system:pr-merge" },
          ...(index === 20 ? { jevAssessments: [{
            id: "jev_old", source: "retrospective", mode: "shadow", status: "unavailable",
            createdAt: at, updatedAt: at, attempts: 1,
            failure: "First rubric had no eligible route.",
          }] } : {}),
        }));
        data.jobs.push(InvestigationJobSchema.parse({
          id: `job_merged_${index}`, organizationId: "org_jev",
          correlationId: `cor_${index}`, traceId: `trace_${index}`,
          incidentId: `inc_merged_${index}`, state: "complete", createdAt: at, updatedAt: at,
          providerReferences: [{ organizationId: "org_jev", adapterId: "github",
            kind: "pull-request", externalId: String(index),
            url: `https://github.com/acme/api/pull/${index + 1}`, status: "MERGED" }],
          t3Sessions: [{ sessionId: `session_${index}`, environmentId: "env_test",
            projectId: "project_test", threadId: `thread_${index}`, adapterId: "t3",
            accountId: "t3:test", modelId: "gpt-6-sol", reasoningEffort: "high",
            worktreePath: `/tmp/job_${index}`, routeSelectionId: `route_selection_${index}`,
            status: "completed", active: false, cursor: 0, startedAt: at }],
        }));
      }
      await backend.write(data);
      expect(await store.backfillRecentMergedJevAssessments()).toBe(20);
      expect(await store.backfillRecentMergedJevAssessments()).toBe(0);
      const newest = await store.getIncident("inc_merged_20", "org_jev");
      expect(newest?.jevAssessments?.[0]).toMatchObject({
        source: "retrospective", rubricVersion: 2, mode: "shadow", comparison: {
          jobId: "job_merged_20",
          actualRoutes: [{ adapterId: "t3", modelId: "gpt-6-sol", reasoningEffort: "high" }],
        },
      });
      expect(newest?.jevAssessments?.[1]?.id).toBe("jev_old");
      expect((await store.getIncident("inc_merged_0", "org_jev"))?.jevAssessments).toBeUndefined();
      await mkdir(join(root, "config"));
      await writeFile(join(root, "config/model-rankings.json"), JSON.stringify([{
        model: "GPT-6 Sol", intelligence: 8, judgement: 8, design: 7,
        writing: 6, computer_use: 8, cost_per_task: 6, notes: "Test ranking",
      }]));
      const historicalInput = await buildJevInput(data, data.incidents[20]!, root, true);
      expect(historicalInput.state).not.toContain("Do not send this outcome to Jev");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the current rankings and an eligible station's reported limit window", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-jev-"));
    try {
      await mkdir(join(root, "config"));
      await writeFile(join(root, "config/model-rankings.json"), JSON.stringify([{
        model: "GPT-6 Sol", intelligence: 8, judgement: 8, design: 7,
        writing: 6, computer_use: 8, cost_per_task: 6, notes: "Test ranking",
      }]));
      const now = new Date().toISOString();
      const organizationId = "org_jev";
      const agent = AgentInventorySchema.parse({
        id: "dev_jev", organizationId, type: "developer", role: "developer",
        displayName: "Test station", platform: { os: "linux", architecture: "x64", version: "test" },
        capabilities: ["developer.investigation", "engine.t3", "provider.github", "tracker.github"]
          .map((id) => ({ id, version: 1 })),
        status: "active", lifecycleState: "active", readinessState: "ready", enrolledAt: now,
      });
      const desired = RepositoryDesiredStateSchema.parse({
        contractVersion: 1, organizationId, revisionId: "rev_jev", authoredAt: now, authoredBy: "test",
        configuration: {
          stations: [{ stationId: agent.id, displayName: agent.displayName, engineSettings: { adapterId: "t3" } }],
          repositories: [{ slug: "acme/api" }],
        },
      });
      const observed = AgentObservedStateSchema.parse({
        organizationId, agentId: agent.id, observedAt: now, activeCommands: [],
        appliedRevisionId: desired.revisionId, appliedRevisionAuthor: desired.authoredBy,
        capacity: { active: 0, maximum: 1 },
        providerAuthentication: [{ adapterId: "github", authenticated: true, detail: "ready" }],
        checkouts: [{ stationId: agent.id, repositorySlug: "acme/api", status: "available", sourceFolders: ["/src"], path: "/src/api", observedAt: now }],
        engineAccounts: {
          adapterId: "t3", adapterLabel: "T3", supportsLimitReporting: true, observedAt: now,
          accounts: [{ id: "t3:test", provider: "openai", label: "Test", active: true, authenticated: true,
            limits: { availability: "available", source: "t3", collectedAt: now,
              windows: [{ id: "weekly", label: "Weekly", usedPercent: 21 }] } }],
        },
        engineRouting: { observedAt: now, catalogs: [{
          adapterId: "t3", accountId: "t3:test", availability: "available", modelCount: 1,
          models: [{ adapterId: "t3", accountId: "t3:test", modelId: "gpt-6-sol", displayName: "GPT-6 Sol",
            available: true, inputModalities: ["text"], tools: ["repository.read", "repository.edit", "shell"],
            plugins: [], maximumComplexity: "standard", costClass: "standard", latencyClass: "standard",
            reasoningEfforts: ["high"] }],
        }], effectiveRoutes: [{ taskKind: "simple-fix", adapterId: "t3", accountId: "t3:test", modelId: "gpt-6-sol", reason: "test" }] },
      });
      const incident = IncidentSchema.parse({
        id: "inc_jev", organizationId, correlationId: "cor_jev", traceId: "trace_jev", fingerprint: "jev",
        state: "open", status: "new", severity: "error", title: "Test incident",
        error: { organizationId, source: "flat-file", service: "api", environment: "production", severity: "error",
          message: "Authorization: Bearer secret-token", occurredAt: now, repository: { slug: "acme/api" }, attributes: {} },
        occurrences: 1, firstSeenAt: now, lastSeenAt: now, timeline: [],
      });
      const data = emptyData();
      data.agents = [{ ...agent, publicKeyJwk: {} }];
      data.observedStates = [observed];
      data.repositoryDesiredStates = [desired];
      const result = await buildJevInput(data, incident, root);
      expect(result.choices).toHaveLength(1);
      expect(result.rubricVersion).toBe(2);
      expect(result.choices[0]?.route).toEqual({ adapterId: "t3", modelId: "gpt-6-sol" });
      expect(result.choices[0]?.stationLimits[0]?.windows[0]?.usedPercent).toBe(21);
      expect(result.state).not.toContain("secret-token");
      data.agents = Array.from({ length: 12 }, (_, index) => ({
        ...agent, id: `dev_jev_${index}`, publicKeyJwk: {},
      }));
      data.observedStates = data.agents.map((station) => ({
        ...observed, agentId: station.id,
        checkouts: (observed.checkouts ?? []).map((checkout) => ({ ...checkout, stationId: station.id })),
      }));
      data.repositoryDesiredStates = [{
        ...desired,
        configuration: {
          ...desired.configuration,
          stations: data.agents.map((station) => ({
            ...desired.configuration.stations[0]!, stationId: station.id,
            displayName: station.displayName,
          })),
        },
      }];
      expect((await buildJevInput(data, incident, root)).choices[0]?.stationLimits).toHaveLength(12);
      data.observedStates[0] = {
        ...data.observedStates[0]!,
        engineAccounts: {
          ...observed.engineAccounts!,
          accounts: observed.engineAccounts!.accounts.map((account) => ({
            ...account,
            limits: {
              availability: "unknown" as const, source: "unknown" as const,
              collectedAt: now, windows: [], reason: "Limit report unavailable.",
            },
          })),
        },
      };
      expect((await buildJevInput(data, incident, root)).choices[0]?.stationLimits[0])
        .toMatchObject({ availability: "unknown", windows: [] });
      const manyModels = Array.from({ length: 10 }, (_, index) => ({
        modelId: `model-${index}`, displayName: `Model ${index}`,
      }));
      const catalogModel = observed.engineRouting!.catalogs[0]!.models[0]!;
      data.observedStates = data.observedStates.map((state) => ({
        ...state,
        engineRouting: {
          ...state.engineRouting!,
          catalogs: state.engineRouting!.catalogs.map((catalog) => ({
            ...catalog,
            models: [
              ...manyModels.map((model) => ({
                ...catalogModel, ...model,
                reasoningEfforts: ["low", "medium", "high", "max"],
              })),
              { ...catalogModel, reasoningEfforts: ["low", "medium", "high", "max"] },
            ],
          })),
        },
      }));
      await writeFile(join(root, "config/model-rankings.json"), JSON.stringify([
        ...manyModels.map((model) => ({
          model: model.displayName, intelligence: 5, judgement: 5, design: 5,
          writing: 5, computer_use: 5, cost_per_task: 5, notes: "Test ranking",
        })),
        { model: "GPT-6 Sol", intelligence: 8, judgement: 8, design: 7,
          writing: 6, computer_use: 8, cost_per_task: 6, notes: "Test ranking" },
      ]));
      const fullMenu = await buildJevInput(data, incident, root);
      expect(fullMenu.choices).toHaveLength(11);
      expect(fullMenu.choices.map((choice) => choice.route.modelId)).toContain("gpt-6-sol");
      expect(fullMenu.choices.every((choice) => !choice.route.reasoningEffort)).toBe(true);
      await writeFile(join(root, "config/model-rankings.json"), JSON.stringify([
        { model: "GPT-6 Sol", intelligence: 8, judgement: 8, design: 7,
          writing: 6, computer_use: 8, cost_per_task: 6, notes: "First" },
        { model: "GPT 6 Sol", intelligence: 8, judgement: 8, design: 7,
          writing: 6, computer_use: 8, cost_per_task: 6, notes: "Ambiguous" },
      ]));
      expect((await buildJevInput(data, incident, root)).choices).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sends named choice criteria and accepts only the offered route", async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body));
      expect(sent.model).toBe("jev-latest");
      expect(sent.questions.recommendation.criteria.route_1.modelRanking.model).toBe("GPT-6 Sol");
      expect(sent.questions.recommendation.criteria.route_1.eligibleStationLimits[0].windows[0].usedPercent).toBe(21);
      expect(Object.keys(sent.questions.recommendation.criteria)).toEqual(["route_1"]);
      expect(sent.questions.recommendation.instructions).not.toContain("reasoning effort");
      return new Response(JSON.stringify({
        model: "jev-test",
        answers: {
          recommendation: { type: "choice", choice: "route_1", confidence: 0.8, probabilities: { route_1: 0.8 } },
          complexity: { type: "score", score: 1.1, confidence: 0.7, legend: {}, probabilities: {} },
        },
        usage: { input_tokens: 100, output_tokens: 10 },
      }), { status: 200 });
    });
    const result = await askJev(input, "test-key", fetcher as typeof fetch);
    expect(result.route).toEqual(input.choices[0]?.route);
    expect(result.providerModel).toBe("jev-test");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects a route Jev was not offered", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      model: "jev-test",
      answers: { recommendation: { type: "choice", choice: "route_99", confidence: 1, probabilities: { route_99: 1 } } },
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200 }));
    await expect(askJev(input, "test-key", fetcher as typeof fetch))
      .rejects.toThrow(/available route/);
  });

  it("retains a previous rubric's insufficient-information answer for review", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      model: "jev-test",
      answers: { recommendation: { type: "choice", choice: "insufficient_information", confidence: 0.7,
        probabilities: { route_1: 0.3, insufficient_information: 0.7 } } },
      usage: { input_tokens: 40, output_tokens: 5 },
    }), { status: 200 }));
    const result = await askJev({ ...input, rubricVersion: 1 }, "test-key", fetcher as typeof fetch);
    expect(result.route).toBeUndefined();
    expect(result.choiceKey).toBe("insufficient_information");
    expect(result.probabilities.insufficient_information).toBe(0.7);
  });
});
