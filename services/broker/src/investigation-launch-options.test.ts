import {
  AgentInventorySchema,
  AgentObservedStateSchema,
  configuredEngineAttention,
  IncidentSchema,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyInvestigationLaunchSelection,
  developerSupportsEngineOverride,
  projectInvestigationLaunchOptions,
} from "./investigation-launch-options.js";
import type { BrokerData } from "./store-data.js";

describe("investigation launch options", () => {
  beforeEach(() => vi.stubEnv("JEV_RECOMMENDATION_MODE", "on"));
  afterEach(() => vi.unstubAllEnvs());
  it("projects exact models only for repositories present on that station", () => {
    const now = new Date().toISOString();
    const organizationId = "org_launch";
    const agent = AgentInventorySchema.parse({
      id: "dev_launch",
      organizationId,
      type: "developer",
      role: "developer",
      displayName: "Launch station",
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [{ id: "engine.t3", version: 1 }],
      status: "active",
      lifecycleState: "active",
      readinessState: "ready",
      enrolledAt: now,
    });
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: 1,
      organizationId,
      revisionId: "rev_launch",
      authoredAt: now,
      authoredBy: "oidc:test",
      configuration: {
        stations: [{
          stationId: agent.id,
          displayName: agent.displayName,
          engineSettings: { adapterId: "t3" },
        }],
        repositories: [{ slug: "acme/api" }, { slug: "acme/web" }],
      },
    });
    const observed = AgentObservedStateSchema.parse({
      organizationId,
      agentId: agent.id,
      observedAt: now,
      activeCommands: [],
      checkouts: [{
        stationId: agent.id,
        repositorySlug: "acme/api",
        status: "available",
        sourceFolders: ["/src"],
        path: "/src/api",
        observedAt: now,
      }],
      engineAccounts: {
        adapterId: "t3",
        adapterLabel: "T3",
        supportsLimitReporting: false,
        observedAt: now,
        accounts: [{
          id: "t3:test",
          provider: "openai",
          label: "Test",
          active: true,
          authenticated: true,
          limits: {
            availability: "unavailable",
            source: "unavailable",
            collectedAt: now,
            windows: [],
            reason: "Not needed",
          },
        }],
      },
      engineRouting: {
        observedAt: now,
        catalogs: [{
          adapterId: "t3",
          accountId: "t3:test",
          availability: "available",
          modelCount: 1,
          models: [{
            adapterId: "t3",
            accountId: "t3:test",
            modelId: "gpt-test",
            displayName: "GPT Test",
            available: true,
            inputModalities: ["text"],
            tools: ["repository.read", "repository.edit", "shell"],
            plugins: [],
            maximumComplexity: "standard",
            costClass: "standard",
            latencyClass: "standard",
            reasoningEfforts: ["low", "high", "max"],
            defaultReasoningEffort: "high",
          }],
        }],
        effectiveRoutes: [{
          taskKind: "simple-fix",
          adapterId: "t3",
          accountId: "t3:test",
          modelId: "gpt-test",
          reason: "Fixture route",
        }],
      },
    });
    const incident = IncidentSchema.parse({
      id: "inc_launch",
      organizationId,
      correlationId: "cor_launch",
      traceId: "trace_launch",
      fingerprint: "launch",
      state: "open",
      status: "new",
      severity: "error",
      title: "Launch test",
      error: {
        organizationId,
        source: "flat-file",
        service: "api",
        environment: "production",
        severity: "error",
        message: "Launch test",
        occurredAt: now,
        repository: { slug: "acme/api" },
        attributes: {},
      },
      occurrences: 1,
      firstSeenAt: now,
      lastSeenAt: now,
      timeline: [],
    });
    const data = {
      agents: [agent],
      observedStates: [observed],
      repositoryDesiredStates: [desiredState],
      audits: [],
    } as unknown as BrokerData;

    expect(projectInvestigationLaunchOptions(
      data,
      organizationId,
      incident,
    )).toMatchObject({
      repositorySlug: "acme/api",
      repositories: ["acme/api", "acme/web"],
      models: [{
        adapterId: "t3",
        modelId: "gpt-test",
        displayName: "GPT Test",
        reasoningEfforts: ["low", "high", "max"],
        defaultReasoningEffort: "high",
        repositories: ["acme/api"],
      }],
    });
    const completedAssessment = {
      id: "jev_complete", status: "complete" as const, createdAt: now, updatedAt: now, attempts: 1,
      result: {
        route: { adapterId: "t3", modelId: "gpt-test", reasoningEffort: "high" },
        choiceKey: "route_1", confidence: 0.8, probabilities: { route_1: 0.8 },
        answers: {}, providerModel: "jev-test", inputTokens: 10, outputTokens: 2,
      },
    };
    incident.jevAssessments = [
      { id: "jev_pending", status: "pending", createdAt: now, updatedAt: now, attempts: 0 },
      completedAssessment,
    ];
    expect(projectInvestigationLaunchOptions(data, organizationId, incident).jevRecommendation).toBeUndefined();
    expect(projectInvestigationLaunchOptions(data, organizationId, incident).jevUnavailableReason).toMatch(/progress/);
    incident.jevAssessments = [completedAssessment];
    expect(projectInvestigationLaunchOptions(data, organizationId, incident).jevRecommendation?.route)
      .toEqual({ adapterId: "t3", modelId: "gpt-test" });
    vi.stubEnv("JEV_RECOMMENDATION_MODE", "shadow");
    expect(projectInvestigationLaunchOptions(data, organizationId, incident).jevRecommendation).toBeUndefined();
    vi.stubEnv("JEV_RECOMMENDATION_MODE", "on");
    const station = desiredState.configuration.stations[0]!;
    expect(configuredEngineAttention(station.engineSettings, observed)).toBeUndefined();
    const disconnected = structuredClone(observed);
    disconnected.engineAccounts!.accounts[0]!.authenticated = false;
    disconnected.engineRouting!.catalogs[0]!.availability = "unavailable";
    disconnected.engineRouting!.catalogs[0]!.failureKind = "authentication";
    disconnected.engineRouting!.catalogs[0]!.models = [];
    expect(projectInvestigationLaunchOptions({ ...data, observedStates: [disconnected] }, organizationId, incident))
      .toMatchObject({ models: [], unavailableStations: [{ agentId: agent.id, adapterId: "t3", code: "needs-auth", repositories: ["acme/api"] }] });
    disconnected.engineRouting!.catalogs[0]!.failureKind = "connection";
    expect(configuredEngineAttention(station.engineSettings, disconnected)?.code).toBe("unavailable");
    expect(configuredEngineAttention(station.engineSettings, undefined)?.code).toBe("not-reported");
    expect(configuredEngineAttention({ ...station.engineSettings, accountId: "missing" }, observed)?.code).toBe("needs-auth");
    const emptyCatalog = structuredClone(observed);
    emptyCatalog.engineRouting!.catalogs[0]!.models = [];
    expect(configuredEngineAttention(station.engineSettings, emptyCatalog)?.code).toBe("unavailable");
    expect(projectInvestigationLaunchOptions(data, organizationId, incident).unavailableStations).toEqual([]);
    expect(developerSupportsEngineOverride(
      desiredState.configuration.stations[0]!,
      observed,
      { adapterId: "t3", modelId: "gpt-test" },
    )).toBe(true);
    expect(developerSupportsEngineOverride(
      desiredState.configuration.stations[0]!,
      observed,
      { adapterId: "t3", modelId: "gpt-test", reasoningEffort: "max" },
    )).toBe(true);
    expect(developerSupportsEngineOverride(
      desiredState.configuration.stations[0]!,
      observed,
      { adapterId: "t3", modelId: "gpt-test", reasoningEffort: "ultra" },
    )).toBe(false);
    expect(developerSupportsEngineOverride(
      desiredState.configuration.stations[0]!,
      observed,
      { adapterId: "t3", modelId: "missing" },
    )).toBe(false);
    expect(() => applyInvestigationLaunchSelection(
      data,
      organizationId,
      incident,
      undefined,
      {
        actor: "oidc:test",
        repositorySlug: "acme/api",
        engineRouteOverride: { adapterId: "t3", modelId: "gpt-test" },
        engineRouteOverrideSpecified: true,
      },
    )).not.toThrow();
    expect(() => applyInvestigationLaunchSelection(
      data,
      organizationId,
      incident,
      undefined,
      {
        actor: "oidc:test",
        repositorySlug: "acme/api",
        engineRouteOverride: {
          adapterId: "t3",
          modelId: "gpt-test",
          reasoningEffort: "max",
        },
        engineRouteOverrideSpecified: true,
      },
    )).not.toThrow();
    expect(() => applyInvestigationLaunchSelection(
      data,
      organizationId,
      incident,
      undefined,
      {
        actor: "oidc:test",
        repositorySlug: "acme/api",
        engineRouteOverride: {
          adapterId: "t3",
          modelId: "gpt-test",
          reasoningEffort: "ultra",
        },
        engineRouteOverrideSpecified: true,
      },
    )).toThrow(/does not advertise the ultra reasoning effort/i);
    expect(() => applyInvestigationLaunchSelection(
      data,
      organizationId,
      incident,
      undefined,
      {
        actor: "oidc:test",
        repositorySlug: "acme/web",
        engineRouteOverride: { adapterId: "t3", modelId: "gpt-test" },
        engineRouteOverrideSpecified: true,
      },
    )).toThrow(/not available for acme\/web/i);
  });
});
