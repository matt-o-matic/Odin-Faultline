import {
  AgentInventorySchema,
  AgentObservedStateSchema,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { projectIncidentStationReadiness } from "./incident-station-readiness.js";

describe("incident station readiness", () => {
  it("distinguishes ready, capacity-bound, and repository-ineligible stations", () => {
    const input = eligibleInput();
    expect(projectIncidentStationReadiness({
      ...input,
      repositorySlug: "acme/api",
    })).toEqual([{
      stationId: "dev_station",
      label: "Station",
      eligible: true,
      reason: "Ready to claim this repository.",
      activeInvestigations: 0,
      maximumConcurrent: 2,
    }]);

    expect(projectIncidentStationReadiness({
      ...input,
      repositorySlug: "acme/api",
      observedStates: [{
        ...input.observedStates[0]!,
        capacity: { active: 2, maximum: 2 },
      }],
    })[0]).toMatchObject({
      eligible: false,
      reason: expect.stringMatching(/capacity/i),
    });

    expect(projectIncidentStationReadiness({
      ...input,
      repositorySlug: "acme/missing",
    })[0]).toMatchObject({
      eligible: false,
      reason: expect.stringMatching(/checkout|provider|capability/i),
    });
  });

  it("reports the evaluator's concrete policy/readiness failure", () => {
    const input = eligibleInput();
    const result = projectIncidentStationReadiness({
      ...input,
      repositorySlug: "acme/api",
      observedStates: [{
        ...input.observedStates[0]!,
        appliedRevisionId: "rev_old",
      }],
    });
    expect(result[0]).toMatchObject({
      eligible: false,
      reason: expect.stringMatching(/current desired-state revision/i),
    });
  });
});

function eligibleInput() {
  const observedAt = "2026-07-24T12:00:00.000Z";
  const agent = AgentInventorySchema.parse({
    id: "dev_station",
    organizationId: "org_test",
    type: "developer",
    role: "developer",
    displayName: "Station",
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      "developer.investigation",
      "provider.github",
      "tracker.github",
      "engine.codex",
    ].map((id) => ({ id, version: 1 })),
    status: "active",
    lifecycleState: "active",
    readinessState: "ready",
    enrolledAt: observedAt,
  });
  const desiredState = RepositoryDesiredStateSchema.parse({
    contractVersion: 1,
    organizationId: "org_test",
    revisionId: "rev_current",
    authoredAt: observedAt,
    authoredBy: "oidc:admin",
    configuration: {
      stations: [{
        stationId: agent.id,
        displayName: "Station",
        maxConcurrentInvestigations: 2,
        engineSettings: { adapterId: "codex" },
      }],
      repositories: [{ slug: "acme/api" }],
    },
  });
  const observed = AgentObservedStateSchema.parse({
    organizationId: "org_test",
    agentId: agent.id,
    observedAt,
    appliedRevisionId: desiredState.revisionId,
    appliedRevisionAuthor: desiredState.authoredBy,
    activeCommands: [],
    capacity: { active: 0, maximum: 2 },
    checkouts: [{
      stationId: agent.id,
      repositorySlug: "acme/api",
      status: "available",
      sourceFolders: ["/src"],
      path: "/src/api",
      observedAt,
    }],
    engineAccounts: {
      adapterId: "codex",
      adapterLabel: "Codex",
      supportsLimitReporting: true,
      observedAt,
      accounts: [{
        id: "codex:test",
        provider: "codex",
        label: "test@example.invalid",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: observedAt,
          windows: [],
          reason: "not needed",
        },
      }],
    },
    engineRouting: {
      observedAt,
      catalogs: [{
        adapterId: "codex",
        accountId: "codex:test",
        availability: "available",
        modelCount: 1,
      }],
      effectiveRoutes: [{
        taskKind: "simple-fix",
        adapterId: "codex",
        accountId: "codex:test",
        modelId: "gpt-5.3-codex-spark",
        usagePoolId: "codex.spark",
        reason: "Spark is the least-expensive eligible route.",
      }],
    },
    providerAuthentication: [{
      adapterId: "github",
      capabilities: [
        "repository-resolution",
        "checkout-materialization",
        "duplicate-search",
        "issue-operations",
        "change-publication",
        "reference-status",
        "authentication-probe",
      ],
      authenticated: true,
      accountLabel: "fixture-user",
      detail: "Connected",
    }],
    repositoryCatalog: {
      github: {
        authenticated: true,
        account: "fixture-user",
        detail: "Connected",
      },
      repositories: [],
      processes: [],
    },
  });
  return {
    agents: [agent],
    desiredState,
    observedStates: [observed],
    now: Date.parse(observedAt),
  };
}
