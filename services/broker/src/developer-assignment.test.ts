import {
  AgentInventorySchema,
  AgentObservedStateSchema,
  RepositoryDesiredStateSchema,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { evaluateDeveloperAssignment } from "./developer-assignment.js";

describe("developer assignment eligibility", () => {
  it("requires current applied policy, authenticated engine, capacity acknowledgement, and checkout", () => {
    const input = eligibleInput();
    expect(evaluateDeveloperAssignment(input)).toMatchObject({
      eligible: true,
      maximumConcurrent: 2,
    });
    const decision = evaluateDeveloperAssignment(input);
    expect(decision.eligible && [...decision.repositories]).toEqual(["acme/api", "acme/other"]);

    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, appliedRevisionId: "rev_old" },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, appliedRevisionAuthor: "oidc:other" },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, capacity: { active: 0, maximum: 1 } },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, engineAccounts: undefined },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, engineRouting: undefined },
    })).toMatchObject({
      eligible: false,
      statusCode: 409,
      reason: expect.stringMatching(/eligible simple-fix/i),
    });
    const githubLoggedOut = evaluateDeveloperAssignment({
      ...input,
      observed: {
        ...input.observed,
        providerAuthentication: [{
          adapterId: "github",
          capabilities: [],
          authenticated: false,
          detail: "Run gh auth login.",
        }],
        repositoryCatalog: {
          github: { authenticated: false, detail: "Run gh auth login." },
          repositories: [],
          processes: [],
        },
      },
    });
    expect(githubLoggedOut.eligible && [...githubLoggedOut.repositories]).toEqual([]);
    expect(evaluateDeveloperAssignment({
      ...input,
      desiredState: {
        ...input.desiredState,
        configuration: {
          ...input.desiredState.configuration,
          stations: input.desiredState.configuration.stations.map((station) => ({
            ...station,
            engineSettings: { ...station.engineSettings, accountId: "codex:other" },
          })),
        },
      },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      observed: { ...input.observed, checkouts: [] },
    })).toMatchObject({ eligible: true, repositories: new Set() });
  });

  it("rejects stale, draining, unsupported, and policy-disabled stations", () => {
    const input = eligibleInput();
    expect(evaluateDeveloperAssignment({
      ...input,
      now: Date.parse(input.observed.observedAt) + 45_001,
    })).toMatchObject({ eligible: false, statusCode: 503 });
    // A live broker-stamped heartbeat proves the station is connected even
    // when the event-driven observed state has not changed for minutes.
    expect(evaluateDeveloperAssignment({
      ...input,
      agent: {
        ...input.agent,
        lastHeartbeatAt: new Date(
          Date.parse(input.observed.observedAt) + 290_000,
        ).toISOString(),
      },
      now: Date.parse(input.observed.observedAt) + 300_000,
    })).toMatchObject({ eligible: true });
    // A stale heartbeat does not rescue a stale observed state.
    expect(evaluateDeveloperAssignment({
      ...input,
      agent: {
        ...input.agent,
        lastHeartbeatAt: new Date(
          Date.parse(input.observed.observedAt) + 100_000,
        ).toISOString(),
      },
      now: Date.parse(input.observed.observedAt) + 300_000,
    })).toMatchObject({ eligible: false, statusCode: 503 });
    expect(evaluateDeveloperAssignment({
      ...input,
      agent: { ...input.agent, lifecycleState: "decommission_pending" },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      agent: {
        ...input.agent,
        capabilities: input.agent.capabilities.filter((capability) => capability.id !== "developer.investigation"),
      },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      agent: {
        ...input.agent,
        capabilities: input.agent.capabilities.filter((capability) => capability.id !== "engine.codex"),
      },
    })).toMatchObject({ eligible: false, statusCode: 409 });
    expect(evaluateDeveloperAssignment({
      ...input,
      desiredState: {
        ...input.desiredState,
        configuration: {
          ...input.desiredState.configuration,
          stations: input.desiredState.configuration.stations.map((station) => ({
            ...station,
            enabledCapabilities: ["developer.status"],
          })),
        },
      },
    })).toMatchObject({ eligible: false, statusCode: 409 });
  });

  it("intersects station, adapter, checkout, and reported repository eligibility", () => {
    const input = eligibleInput();
    const requested = evaluateDeveloperAssignment({
      ...input,
      requestedRepositories: ["acme/other", "attacker/injected"],
    });
    expect(requested.eligible && [...requested.repositories]).toEqual(["acme/other"]);

    const wrongStation = evaluateDeveloperAssignment({
      ...input,
      desiredState: {
        ...input.desiredState,
        configuration: {
          ...input.desiredState.configuration,
          repositories: input.desiredState.configuration.repositories.map((policy) =>
            policy.slug === "acme/api" ? { ...policy, eligibleStationIds: ["dev_other"] } : policy),
        },
      },
    });
    expect(wrongStation.eligible && [...wrongStation.repositories]).toEqual(["acme/other"]);

    const providerDisabled = evaluateDeveloperAssignment({
      ...input,
      desiredState: {
        ...input.desiredState,
        configuration: {
          ...input.desiredState.configuration,
          stations: input.desiredState.configuration.stations.map((station) => ({
            ...station,
            enabledCapabilities: [
              "developer.investigation",
              "engine.codex",
              "tracker.github",
            ],
          })),
        },
      },
    });
    expect(providerDisabled.eligible && [...providerDisabled.repositories]).toEqual([]);
  });

  it("requires the station to report an authenticated Jira tracker before assignment", () => {
    const input = eligibleInput();
    const jiraDesiredState = {
      ...input.desiredState,
      configuration: {
        ...input.desiredState.configuration,
        repositories: input.desiredState.configuration.repositories.map((policy) =>
          policy.slug === "acme/api"
            ? {
                ...policy,
                tracker: {
                  adapterId: "jira" as const,
                  projectKey: "OPS",
                  baseUrl: "https://example.atlassian.net",
                },
              }
            : policy),
      },
    };
    const jiraAgent = {
      ...input.agent,
      capabilities: [
        ...input.agent.capabilities,
        { id: "tracker.jira", version: 1 },
      ],
    };
    const unauthenticated = evaluateDeveloperAssignment({
      ...input,
      agent: jiraAgent,
      desiredState: jiraDesiredState,
      requestedRepositories: ["acme/api"],
      observed: {
        ...input.observed,
        providerAuthentication: [
          ...(input.observed.providerAuthentication ?? []),
          {
            adapterId: "jira" as const,
            capabilities: [],
            authenticated: false,
            detail: "Run acli jira auth login.",
          },
        ],
      },
    });
    expect(unauthenticated.eligible && [...unauthenticated.repositories])
      .toEqual([]);

    const authenticated = evaluateDeveloperAssignment({
      ...input,
      agent: jiraAgent,
      desiredState: jiraDesiredState,
      requestedRepositories: ["acme/api"],
      observed: {
        ...input.observed,
        providerAuthentication: [
          ...(input.observed.providerAuthentication ?? []),
          {
            adapterId: "jira" as const,
            capabilities: [
              "duplicate-search" as const,
              "issue-operations" as const,
              "reference-status" as const,
              "authentication-probe" as const,
            ],
            authenticated: true,
            accountLabel: "fixture@example.invalid",
            detail: "Connected",
          },
        ],
      },
    });
    expect(authenticated.eligible && [...authenticated.repositories])
      .toEqual(["acme/api"]);
  });

  it("matches authentication and capabilities to the exact provider registration", () => {
    const input = eligibleInput();
    const registration = {
      id: "prg_acme_github",
      organizationId: "org_test",
      adapterId: "github" as const,
      label: "Acme GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "acme",
      enabled: true,
      createdAt: input.observed.observedAt,
      updatedAt: input.observed.observedAt,
    };
    const desiredState = RepositoryDesiredStateSchema.parse({
      ...input.desiredState,
      configuration: {
        ...input.desiredState.configuration,
        providerRegistrations: [registration],
        repositories: input.desiredState.configuration.repositories.map(
          (policy) => ({
            ...policy,
            scm: {
              adapterId: "github",
              registrationId: registration.id,
            },
            tracker: {
              adapterId: "github",
              registrationId: registration.id,
            },
          }),
        ),
      },
    });
    const genericOnly = evaluateDeveloperAssignment({
      ...input,
      desiredState,
    });
    expect(genericOnly.eligible && [...genericOnly.repositories]).toEqual([]);

    const exact = evaluateDeveloperAssignment({
      ...input,
      desiredState,
      observed: {
        ...input.observed,
        providerAuthentication: [{
          adapterId: "github",
          registrationId: registration.id,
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
      },
    });
    expect(exact.eligible && [...exact.repositories]).toEqual([
      "acme/api",
      "acme/other",
    ]);
    const missingScmCapability = evaluateDeveloperAssignment({
      ...input,
      desiredState,
      observed: {
        ...input.observed,
        providerAuthentication: [{
          adapterId: "github",
          registrationId: registration.id,
          capabilities: [
            "duplicate-search",
            "issue-operations",
            "reference-status",
            "authentication-probe",
          ],
          authenticated: true,
          detail: "Tracker-only fixture",
        }],
      },
    });
    expect(
      missingScmCapability.eligible
      && [...missingScmCapability.repositories],
    ).toEqual([]);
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
      repositories: [{ slug: "acme/api" }, { slug: "acme/other" }],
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
    checkouts: desiredState.configuration.repositories.map((policy) => ({
      stationId: agent.id,
      repositorySlug: policy.slug,
      status: "available",
      sourceFolders: ["/src"],
      path: `/src/${policy.slug.split("/")[1]}`,
      observedAt,
    })),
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
        modelCount: 2,
      }],
      effectiveRoutes: [{
        taskKind: "simple-fix",
        adapterId: "codex",
        accountId: "codex:test",
        modelId: "gpt-5.3-codex-spark",
        usagePoolId: "codex.spark",
        reason: "Spark is the least-expensive eligible simple-fix route.",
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
      github: { authenticated: true, account: "fixture-user", detail: "Connected" },
      repositories: [],
      processes: [],
    },
  });
  return { agent, desiredState, observed, now: Date.parse(observedAt) };
}
