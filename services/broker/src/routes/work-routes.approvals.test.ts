import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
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

describe("approval operation routes", () => {
  it("shows authoritative context and permits the requesting user to approve", async () => {
    const { agent, app, store } = await harness();
    const { approval, job } = await approvalFixture(
      store,
      agent,
      "change-request-publication",
    );

    const pending = await app.inject({
      method: "GET",
      url: `/api/approvals/${approval.id}`,
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject({
      approval: {
        id: approval.id,
        status: "pending",
        type: "change-request-publication",
        requestedBy: agent.id,
      },
      job: { id: job.id, state: "awaiting-publication-approval" },
      actions: {
        approve: {
          allowed: true,
          reason: expect.stringMatching(/never merges/i),
        },
        reject: { allowed: true },
      },
    });

    const approved = await app.inject({
      method: "PATCH",
      url: `/api/approvals/${approval.id}`,
      payload: {
        decision: "approved",
        reason: "Ready for provider review.",
      },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      status: "approved",
      decidedBy: "oidc:test:admin",
      decisionReason: "Ready for provider review.",
    });

    const consumed = await app.inject({
      method: "POST",
      url: `/api/agent/jobs/${job.id}/approvals/${approval.id}/consume`,
    });
    expect(consumed.statusCode).toBe(200);
    expect(consumed.json()).toMatchObject({ status: "consumed" });
    const final = await app.inject({
      method: "GET",
      url: `/api/approvals/${approval.id}`,
    });
    expect(final.json()).toMatchObject({
      approval: { status: "consumed" },
      actions: {
        approve: { allowed: false },
        reject: { allowed: false },
      },
    });
  });

  it("invalidates pending approval when the investigation is cancelled", async () => {
    const { agent, app, store } = await harness();
    const { approval, job } = await approvalFixture(
      store,
      agent,
      "issue-publication",
    );
    const cancelled = await app.inject({
      method: "POST",
      url: `/api/jobs/${job.id}/cancel`,
    });
    expect(cancelled.statusCode).toBe(202);

    const detail = await app.inject({
      method: "GET",
      url: `/api/approvals/${approval.id}`,
    });
    expect(detail.json()).toMatchObject({
      approval: {
        status: "cancelled",
        decidedBy: "oidc:test:admin",
        decisionReason: expect.stringMatching(/cancellation invalidated/i),
      },
      actions: {
        approve: { allowed: false },
        reject: { allowed: false },
      },
    });
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).some((audit) =>
      audit.action === "approval.cancelled"
      && audit.targetId === approval.id)).toBe(true);
  });

  it("tells capable stations when an approval wait was durably parked", async () => {
    const { agent, app, store } = await harness(true);
    const recorded = await store.recordError(observedError());
    const queued = await store.createJob(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    );
    const job = await store.claimNextJob(
      agent.id,
      new Set(["acme/payments"]),
      agent.organizationId,
      45,
      10,
      { jobId: queued!.id },
    );
    await store.updateJob(job!.id, {
      state: "awaiting-issue-approval",
      message: "Waiting for tenant issue approval.",
    });

    const requested = await app.inject({
      method: "POST",
      url: `/api/agent/jobs/${job!.id}/approvals`,
      payload: {
        type: "issue-publication",
        summary: "Create the provider issue.",
      },
    });

    expect(requested.statusCode).toBe(201);
    expect(requested.headers["x-faultline-approval-parked"]).toBe("true");
    expect((await store.getJob(job!.id, agent.organizationId))?.claimedBy)
      .toBeUndefined();
  });
});

async function approvalFixture(
  store: BrokerStore,
  agent: AgentInventory,
  type: "issue-publication" | "change-request-publication",
) {
  const recorded = await store.recordError(observedError({
    service: `payments-${type}`,
    message: `Settlement failure ${type}`,
  }));
  const queued = await store.createJob(
    recorded.incident.id,
    DEFAULT_ORGANIZATION_ID,
  );
  const job = await store.claimNextJob(
    agent.id,
    new Set(["acme/payments"]),
    agent.organizationId,
    45,
    10,
    { jobId: queued!.id },
  );
  await store.updateJob(job!.id, {
    state: type === "issue-publication"
      ? "awaiting-issue-approval"
      : "awaiting-publication-approval",
    message: "Waiting for tenant publication approval.",
    manifest: {
      capturedAt: "2026-08-01T12:00:00.000Z",
      files: [{ path: "src/settlement.ts", state: "modified" }],
      preexistingFiles: [],
      diffSummary: "1 file changed",
    },
    verification: {
      tier: "full-suite",
      commands: [["npm", "run", "ci"]],
      commandResults: [],
      startedAt: "2026-08-01T12:01:00.000Z",
      completedAt: "2026-08-01T12:05:00.000Z",
      passed: true,
      summary: "All suites passed.",
    },
  });
  const approval = await store.createApproval(
    agent,
    job!.id,
    type,
    type === "issue-publication"
      ? "Create the provider issue."
      : "Open the verified pull request.",
  );
  return { approval: approval!, job: job! };
}

async function harness(approvalParking = false) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-approval-routes-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  const agent = await activeTestAgent(store, approvalParking);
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
    authenticatedDeveloper: async () => agent,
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

async function activeTestAgent(
  store: BrokerStore,
  approvalParking = false,
): Promise<AgentInventory> {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const agent = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Approval station",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [
      { id: "developer.status", version: 1 },
      { id: "provider.github", version: 1 },
      { id: "tracker.github", version: 1 },
      ...(approvalParking
        ? [{ id: "developer.investigation.approval-parking", version: 1 }]
        : []),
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
