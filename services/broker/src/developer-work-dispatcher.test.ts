import {
  AgentInventorySchema,
  AgentObservedStateSchema,
  RepositoryDesiredStateSchema,
  type CommandEnvelope,
  type CommandRecord,
} from "@faultline/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeveloperWorkDispatcher } from "./developer-work-dispatcher.js";
import type { BrokerStore } from "./store.js";

describe("DeveloperWorkDispatcher", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    { label: "rejected", state: "rejected" as const },
    { label: "dead-letter", state: "dead-letter" as const },
    {
      label: "past its lease expiry",
      state: "leased" as const,
      leaseExpiresAt: "2026-08-18T00:00:00.000Z",
    },
  ])(
    "redispatches queued work after its prior command is $label",
    async (priorCommand) => {
    const observedAt = new Date().toISOString();
    const agent = AgentInventorySchema.parse({
      id: "dev_dispatch",
      organizationId: "org_dispatch",
      type: "developer",
      role: "developer",
      displayName: "Dispatch station",
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [
        "developer.investigation",
        "developer.investigation.route-override",
        "engine.classification.nano",
        "engine.classification.duplicate",
        "provider.github",
        "tracker.github",
        "engine.codex",
      ].map((id) => ({ id, version: 1 })),
      status: "active",
      lifecycleState: "active",
      readinessState: "ready",
      enrolledAt: observedAt,
    });
    const otherAgent = AgentInventorySchema.parse({
      ...agent,
      id: "dev_dispatch_other",
      displayName: "Other dispatch station",
    });
    const desiredState = RepositoryDesiredStateSchema.parse({
      contractVersion: 1,
      organizationId: agent.organizationId,
      revisionId: "rev_dispatch",
      authoredAt: observedAt,
      authoredBy: "oidc:admin",
      configuration: {
        stations: [
          {
            stationId: otherAgent.id,
            displayName: otherAgent.displayName,
            maxConcurrentInvestigations: 1,
            engineSettings: { adapterId: "codex" },
          },
          {
            stationId: agent.id,
            displayName: agent.displayName,
            maxConcurrentInvestigations: 1,
            engineSettings: { adapterId: "codex" },
          },
        ],
        repositories: [{ slug: "acme/api" }],
      },
    });
    const observed = AgentObservedStateSchema.parse({
      organizationId: agent.organizationId,
      agentId: agent.id,
      observedAt,
      appliedRevisionId: desiredState.revisionId,
      appliedRevisionAuthor: desiredState.authoredBy,
      activeCommands: [],
      capacity: { active: 0, maximum: 1 },
      checkouts: [{
        stationId: agent.id,
        repositorySlug: "acme/api",
        status: "available",
        sourceFolders: ["/src"],
        path: "/src/api",
        observedAt,
      }],
      engineAccounts: engineAccounts(observedAt),
      engineRouting: {
        observedAt,
        catalogs: [{
          adapterId: "codex",
          accountId: "codex:test",
          availability: "available",
          modelCount: 1,
          models: [{
            adapterId: "codex",
            accountId: "codex:test",
            modelId: "gpt-test",
            available: true,
            inputModalities: ["text"],
            tools: ["repository.read", "repository.edit", "shell"],
            plugins: [],
            maximumComplexity: "standard",
            costClass: "standard",
            latencyClass: "standard",
          }],
        }],
        effectiveRoutes: [{
          taskKind: "simple-fix",
          adapterId: "codex",
          accountId: "codex:test",
          modelId: "gpt-test",
          usagePoolId: "codex.test",
          reason: "Fixture route",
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
        detail: "Connected",
      }],
      repositoryCatalog: {
        github: { authenticated: true, detail: "Connected" },
        repositories: [],
        processes: [],
      },
    });
    const otherObserved = AgentObservedStateSchema.parse({
      ...observed,
      agentId: otherAgent.id,
      checkouts: (observed.checkouts ?? []).map((checkout) => ({
        ...checkout,
        stationId: otherAgent.id,
      })),
    });
    const commands: CommandRecord[] = [];
    const createdEnvelopes: CommandEnvelope[] = [];
    const calls: string[] = [];
    let listener: ((organizationId: string) => void) | undefined;
    const store = {
      onDeveloperWorkAvailable: (
        next: (organizationId: string) => void,
      ) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      recoverExpiredJobLeases: async () => {
        calls.push("recover");
        return [];
      },
      reconcileApprovedParkedApprovals: async () => {
        calls.push("reconcile-approvals");
        return 0;
      },
      recoverStrandedEngineFollowUps: async () => {
        calls.push("recover-stranded-follow-ups");
        return [];
      },
      recoverExpiredTriageTaskLeases: async () => {
        calls.push("recover-triage");
        return [];
      },
      developerDispatchSnapshot: async () => {
        calls.push("snapshot");
        return {
          agents: [otherAgent, agent],
          observedStates: [otherObserved, observed],
          desiredState,
          desiredStateRevisions: [desiredState],
          sessions: [
            { agentId: otherAgent.id, state: "active" },
            { agentId: agent.id, state: "active" },
          ],
          commands,
          triageTasks: [{
            id: "tri_dispatch",
            organizationId: agent.organizationId,
            incidentId: "inc_triage",
            state: "queued",
            error: {
              organizationId: agent.organizationId,
              source: "flat-file",
              service: "api",
              environment: "production",
              severity: "error",
              message: "request failed",
              occurredAt: observedAt,
            },
            includeMini: false,
            duplicateCandidates: [{
              incidentId: "inc_prior",
              fingerprint: "fp_prior",
              title: "Prior request failure",
              occurrences: 2,
              lastSeenAt: observedAt,
              error: {
                organizationId: agent.organizationId,
                source: "flat-file",
                service: "api",
                environment: "production",
                severity: "error",
                message: "request failed",
                occurredAt: observedAt,
              },
            }],
            createdAt: observedAt,
            updatedAt: observedAt,
            attempts: 0,
          }],
          jobs: [{
            job: {
              id: "job_dispatch",
              organizationId: agent.organizationId,
              incidentId: "inc_dispatch",
              correlationId: "cor_dispatch",
              traceId: "trace_dispatch",
              state: "queued",
              attempts: 4,
              engineRouteOverride: {
                adapterId: "codex",
                modelId: "gpt-test",
              },
              pendingEngineFollowUp: {
                id: "followup_recovery_fixture",
                message: "Resume retained task.",
                requestedBy: "system:lease-recovery",
                requestedAt: observedAt,
                stationId: agent.id,
              },
            },
            incident: {
              id: "inc_dispatch",
              organizationId: agent.organizationId,
              error: { repository: { slug: "acme/api" } },
            },
          }],
        };
      },
      createCommand: async (envelope: CommandEnvelope) => {
        createdEnvelopes.push(envelope);
        if (
          envelope.payload.type === "developer.triage.start"
          && createdEnvelopes.filter((candidate) =>
              candidate.payload.type === "developer.triage.start"
            ).length === 1
        ) {
          return {
            organizationId: envelope.organizationId,
            envelope: { ...envelope, commandId: "cmd_terminal" },
            state: priorCommand.state,
            attempts: priorCommand.state === "dead-letter" ? 5 : 1,
            leaseExpiresAt: priorCommand.leaseExpiresAt,
            updatedAt: new Date().toISOString(),
          };
        }
        return {
          organizationId: envelope.organizationId,
          envelope,
          state: "queued" as const,
          attempts: 0,
          updatedAt: new Date().toISOString(),
        };
      },
    } as unknown as BrokerStore;
    const dispatcher = new DeveloperWorkDispatcher(store);

    await dispatcher.dispatchNow(agent.organizationId);

    expect(calls).toEqual([
      "reconcile-approvals",
      "recover-stranded-follow-ups",
      "recover-triage",
      "recover",
      "snapshot",
    ]);
    expect(createdEnvelopes.map((envelope) => ({
      type: envelope.type,
      idempotencyKey: envelope.idempotencyKey,
    }))).toEqual([
      {
        type: "developer.triage.start",
        idempotencyKey: "developer-triage-tri_dispatch-1",
      },
      {
        type: "developer.triage.start",
        idempotencyKey: "developer-triage-redispatch-cmd_terminal",
      },
      {
        type: "developer.investigation.start",
        idempotencyKey: "developer-investigation-job_dispatch-5",
      },
    ]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatchObject({
      state: "queued",
      envelope: {
        idempotencyKey: "developer-triage-redispatch-cmd_terminal",
        target: { kind: "agent", agentId: otherAgent.id },
        payload: {
          type: "developer.triage.start",
          data: { taskId: "tri_dispatch" },
        },
      },
    });
    expect(commands[1]).toMatchObject({
      envelope: {
        idempotencyKey: "developer-investigation-job_dispatch-5",
        target: { kind: "agent", agentId: agent.id },
        payload: {
          type: "developer.investigation.start",
          data: {
            runId: "job_dispatch",
            incidentId: "inc_dispatch",
            repositorySlug: "acme/api",
            policyRevisionId: desiredState.revisionId,
          },
        },
      },
    });
    expect(listener).toBeTypeOf("function");
    dispatcher.close();
    expect(listener).toBeUndefined();
    },
  );

  it("retries a failed organization without waiting for another store signal", async () => {
    vi.useFakeTimers();
    let snapshotAttempts = 0;
    let listener: ((organizationId: string) => void) | undefined;
    const errors: unknown[] = [];
    const store = {
      onDeveloperWorkAvailable: (
        next: (organizationId: string) => void,
      ) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
      reconcileApprovedParkedApprovals: async () => 0,
      recoverStrandedEngineFollowUps: async () => [],
      recoverExpiredTriageTaskLeases: async () => [],
      recoverExpiredJobLeases: async () => [],
      developerDispatchSnapshot: async () => {
        snapshotAttempts += 1;
        if (snapshotAttempts === 1) throw new Error("temporary database failure");
        return {
          agents: [],
          observedStates: [],
          desiredStateRevisions: [],
          sessions: [],
          commands: [],
          triageTasks: [],
          jobs: [],
        };
      },
    } as unknown as BrokerStore;
    const dispatcher = new DeveloperWorkDispatcher(store, (error) => {
      errors.push(error);
    });

    listener?.("org_retry");
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshotAttempts).toBe(1);
    expect(errors).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshotAttempts).toBe(2);

    dispatcher.close();
  });

  it("discovers persisted organizations when the broker starts", async () => {
    let snapshotCount = 0;
    const store = {
      backend: {
        listOrganizationIds: async () => {
          throw new Error("Broad tenant discovery must not run at startup.");
        },
        listDeveloperDispatchOrganizationIds: async () => ["org_persisted"],
      },
      onDeveloperWorkAvailable: () => () => undefined,
      reconcileApprovedParkedApprovals: async () => 0,
      recoverStrandedEngineFollowUps: async () => [],
      recoverExpiredTriageTaskLeases: async () => [],
      recoverExpiredJobLeases: async () => [],
      developerDispatchSnapshot: async (organizationId: string) => {
        expect(organizationId).toBe("org_persisted");
        snapshotCount += 1;
        return {
          agents: [],
          observedStates: [],
          desiredStateRevisions: [],
          sessions: [],
          commands: [],
          triageTasks: [],
          jobs: [],
        };
      },
    } as unknown as BrokerStore;
    const dispatcher = new DeveloperWorkDispatcher(store);

    await dispatcher.initialize();
    await vi.waitFor(() => expect(snapshotCount).toBe(1));

    dispatcher.close();
  });
});

function engineAccounts(observedAt: string) {
  return {
    adapterId: "codex",
    adapterLabel: "Codex",
    supportsLimitReporting: true,
    observedAt,
    accounts: [{
      id: "codex:test",
      provider: "codex",
      label: "fixture",
      active: true,
      authenticated: true,
      limits: {
        availability: "unavailable" as const,
        source: "unavailable" as const,
        collectedAt: observedAt,
        windows: [],
        reason: "Fixture",
      },
    }],
  };
}
