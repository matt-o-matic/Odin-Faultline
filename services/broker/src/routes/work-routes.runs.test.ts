import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
  CONTRACT_VERSION,
  type AgentInventory,
  type ObservedError,
} from "@faultline/contracts";
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrokerStore } from "../store.js";
import type { BrokerRouteContext } from "./route-context.js";
import { registerWorkRoutes } from "./work-routes.js";

const applications: Array<ReturnType<typeof Fastify>> = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("run operation routes", () => {
  it("cancels safely, accepts a repeated cancel, and requeues a retry", async () => {
    const { app, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );

    const cancelled = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/cancel`,
    });
    expect(cancelled.statusCode).toBe(202);
    expect(cancelled.json()).toMatchObject({ state: "cancelled" });

    const repeated = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/cancel`,
    });
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json()).toMatchObject({
      state: "cancelled",
      cancellationRequestedAt:
        cancelled.json<{ cancellationRequestedAt: string }>()
          .cancellationRequestedAt,
    });

    const closed = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/close`,
      payload: { code: "already-addressed" },
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ state: "closed" });

    const retried = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/retry`,
      payload: {
        preSteeringInstructions: "  Recheck the original assumption.  ",
      },
    });
    expect(retried.statusCode).toBe(202);
    expect(retried.json()).toMatchObject({
      id: queued!.id,
      state: "queued",
      preSteeringInstructions: "Recheck the original assumption.",
    });
    expect(retried.json()).not.toHaveProperty("claimedBy");
    const reopenedIncident = await store.getIncident(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    expect(reopenedIncident).toMatchObject({ state: "open", status: "queued" });
    expect(reopenedIncident?.closure).toBeUndefined();
    const detail = await app.inject({
      method: "GET",
      url: `/api/jobs/${queued!.id}`,
    });
    expect(detail.json()).toMatchObject({
      queue: { position: 1, total: 1 },
      actions: {
        cancel: { allowed: true },
        retry: { allowed: false },
      },
    });
  });

  it("lets an operator investigate a pre-session tracker duplicate anyway", async () => {
    const { app, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "duplicate",
      message: "Matched an existing open tracker item.",
    });

    const incident = await app.inject({
      method: "GET",
      url: `/api/incidents/${recorded.incident.id}`,
    });
    expect(incident.json()).toMatchObject({
      investigation: { id: queued!.id, state: "duplicate" },
      manualStart: { allowed: true, code: "eligible" },
    });

    const restarted = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
      payload: {
        preSteeringInstructions: "Investigate beyond the tracker match.",
      },
    });
    expect(restarted.statusCode).toBe(202);
    expect(restarted.json()).toMatchObject({
      id: queued!.id,
      state: "queued",
      preSteeringInstructions: "Investigate beyond the tracker match.",
      duplicateResolution: { decision: "novel" },
    });
    expect(await store.getIncident(recorded.incident.id)).toMatchObject({
      status: "queued",
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).total).toBe(0);
  });

  it("dispatches bounded steering only to an active claimed engine turn", async () => {
    const { app, agent, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const claimed = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      DEFAULT_ORGANIZATION_ID,
      60,
      1,
    );
    for (const state of [
      "checking-duplicates",
      "preparing-worktree",
      "running-engine",
    ] as const) {
      await store.updateJob(queued!.id, {
        state,
        engineSessionId: state === "running-engine"
          ? "thread_fixture"
          : undefined,
      }, {
        organizationId: agent.organizationId,
        workerId: agent.id,
        claimAttempt: claimed!.attempts,
      });
    }

    const response = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/steer`,
      payload: { message: "Check the timeout boundary first." },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ accepted: true });
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toContainEqual(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: "developer.investigation.steer",
          target: { kind: "agent", agentId: agent.id },
          payload: {
            type: "developer.investigation.steer",
            data: {
              runId: queued!.id,
              message: "Check the timeout boundary first.",
            },
          },
        }),
      }),
    );
  });

  it("queues a same-thread follow-up on the owning station", async () => {
    const { app, agent, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
      },
    });

    const response = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/follow-up`,
      payload: { message: "Fix the remaining timeout regression." },
    });

    expect(response.statusCode).toBe(202);
    expect(await store.getJob(queued!.id)).toMatchObject({
      state: "queued",
      pendingEngineFollowUp: {
        message: "Fix the remaining timeout regression.",
        stationId: agent.id,
      },
    });
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toContainEqual(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: "developer.investigation.follow-up",
          target: { kind: "agent", agentId: agent.id },
          payload: {
            type: "developer.investigation.follow-up",
            data: { runId: queued!.id },
          },
        }),
      }),
    );
  });

  it("queues verification-only recovery without accepting commands or paths", async () => {
    const { app, agent, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "failed",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineSessionResumable: true,
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
        baselineRevision: "a".repeat(40),
      },
      failureCheckpoint: {
        stage: "verification",
        recoverableFrom: "verification",
        failedAt: "2026-07-27T12:10:00.000Z",
        detail: "npm ci failed",
      },
    });

    const rejected = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/revalidate`,
      payload: { command: ["npm", "test"], worktreePath: "/tmp/repo" },
    });
    expect(rejected.statusCode).toBe(400);

    const response = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/revalidate`,
      payload: { mode: "accept" },
    });

    expect(response.statusCode).toBe(202);
    expect(await store.getJob(queued!.id)).toMatchObject({
      state: "queued",
      engineSessionId: "thread_fixture",
      pendingVerificationResume: {
        stationId: agent.id,
        mode: "accept",
      },
    });
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toContainEqual(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: "developer.investigation.revalidate",
          target: { kind: "agent", agentId: agent.id },
          payload: {
            type: "developer.investigation.revalidate",
            data: { runId: queued!.id, mode: "accept" },
          },
        }),
      }),
    );
  });

  it("dispatches exact retained-workspace cleanup without a path", async () => {
    const { app, agent, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    await store.updateJob(queued!.id, {
      state: "complete",
      engineId: "codex",
      engineSessionId: "thread_fixture",
      engineWorkspace: {
        status: "retained",
        stationId: agent.id,
        retainedAt: "2026-07-27T12:00:00.000Z",
      },
    });

    const before = (await app.inject({ method: "GET", url: `/api/jobs?ids=${queued!.id}&workspace=retained` })).json();
    expect(before.items).toHaveLength(1);
    expect(before.items[0].workspaceOwner).toMatchObject({ stationId: agent.id, label: agent.displayName });
    const activityAt = before.items[0].lastActivityAt;
    expect(activityAt).toBeTruthy();
    const response = await app.inject({
      method: "POST",
      url: `/api/jobs/${queued!.id}/workspace/cleanup`,
      payload: {},
    });

    expect(response.statusCode).toBe(202);
    const pending = (await app.inject({ method: "GET", url: `/api/jobs?ids=${queued!.id}&workspace=cleanup-pending` })).json();
    expect(pending.items[0].lastActivityAt).toBe(activityAt);
    expect((await app.inject({ method: "GET", url: `/api/jobs?ids=${queued!.id}&workspace=retained` })).json().total).toBe(0);
    expect(await store.getJob(queued!.id)).toMatchObject({
      engineWorkspace: {
        status: "cleanup-pending",
        stationId: agent.id,
      },
    });
    expect(await store.listCommands(DEFAULT_ORGANIZATION_ID)).toContainEqual(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: "developer.investigation.workspace.cleanup",
          payload: {
            type: "developer.investigation.workspace.cleanup",
            data: { runId: queued!.id },
          },
        }),
      }),
    );
  });

  it("keeps the workspace retained if its cleanup transaction cannot commit", async () => {
    const { app, agent, store } = await harness();
    const recorded = await store.recordError(observedError());
    const job = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    await store.updateJob(job!.id, {
      state: "complete",
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString() },
    });
    const write = store.backend.write.bind(store.backend);
    store.backend.write = async (document, scope) => {
      if (scope?.locks?.some((lock) => lock.collection === "commands")) throw new Error("Synthetic transaction failure");
      await write(document, scope);
    };
    const response = await app.inject({ method: "POST", url: `/api/jobs/${job!.id}/workspace/cleanup`, payload: {} });
    expect(response.statusCode).toBe(409);
    expect((await store.getJob(job!.id))?.engineWorkspace?.status).toBe("retained");
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID)).filter((command) => command.envelope.type === "developer.investigation.workspace.cleanup")).toHaveLength(0);
  });
});

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-run-routes-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  const agent = await activeTestAgent(store);
  const app = Fastify({ logger: false });
  const pass = async (_request: FastifyRequest, _reply: FastifyReply) =>
    undefined;
  registerWorkRoutes({
    app,
    store,
    tenantLimits: {
      pendingCommands: 100,
      openInvestigations: 100,
      artifacts: 100,
      pendingTriage: 100,
    },
    compatibilityMode: false,
    compatibilityMonitorAgentId: "mon_test",
    broadcast: vi.fn(),
    authenticatedDeveloper: async () => undefined,
    requirePortalPermission: () => pass,
    requirePortalMutation: () => pass,
    requireCompatibilityInternal: pass,
    portalAuthor: () => "oidc:test:admin",
    portalOrganization: () => DEFAULT_ORGANIZATION_ID,
    safeError: (error: unknown, fallback: string) =>
      error instanceof Error ? error.message : fallback,
    aggregateHealth: async () => ({}),
    internalFetch: async () => new Response(null, { status: 503 }),
    repositoryCatalogForPortal: async () => ({}),
  } as unknown as BrokerRouteContext);
  applications.push(app);
  return { agent, app, store };
}

async function activeTestAgent(store: BrokerStore): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Steering station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "engine.codex", version: 1 },
    ],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    agent.id,
    "active",
    "oidc:test:admin",
  ))!;
}

function observedError(
  overrides: Partial<ObservedError> = {},
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: "flat-file",
    service: "payments",
    environment: "production",
    severity: "error",
    message: "Settlement timed out",
    occurredAt: "2026-07-24T18:00:00.000Z",
    repository: { slug: "acme/payments" },
    attributes: {},
    ...overrides,
  };
}
