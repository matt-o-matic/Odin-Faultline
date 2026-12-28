import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ORGANIZATION_ID,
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

describe("incident operation routes", () => {
  it("queues cross-source incidents under the selected primary and exposes bounded children", async () => {
    const { app, store } = await harness(100, true);
    const primary = (await store.recordError(observedError({ service: "primary", message: "Primary report" }))).incident;
    const child = (await store.recordError(observedError({ source: "app-insights", service: "follow-up", message: "Distinct child evidence" }))).incident;
    const queued = await app.inject({ method: "POST", url: `/api/incidents/${primary.id}/jobs`, payload: { combinedIncidentIds: [child.id] } });
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toMatchObject({ incidentId: primary.id, combinedIncidentIds: [child.id] });
    const list = await app.inject({ method: "GET", url: "/api/incidents?page=1&pageSize=1&query=Distinct" });
    expect(list.json()).toMatchObject({ total: 1, items: [{ id: primary.id, combinedIncidentCount: 1 }] });
    expect(list.json().items[0]).not.toHaveProperty("combinedIncidents");
    const children = await app.inject({ method: "GET", url: `/api/incidents/${primary.id}/combined?page=1&pageSize=1` });
    expect(children.json()).toMatchObject({ total: 1, pageSize: 1, items: [{ id: child.id, combinedInvestigation: { primaryIncidentId: primary.id } }] });
    expect(children.json().items[0]).not.toHaveProperty("duplicateOfIncidentId");
    const duplicates = await app.inject({ method: "GET", url: `/api/incidents/${primary.id}/duplicates` });
    expect(duplicates.json().total).toBe(0);
    const unrelated = (await store.recordError(observedError({ service: "unrelated" }))).incident;
    await expect(store.linkIncidentDuplicate(DEFAULT_ORGANIZATION_ID, primary.id, unrelated.id, "operator", "mark-duplicate"))
      .rejects.toThrow(/grouped under/);
    await store.updateJob(queued.json().id, { state: "failed" });
    const independent = await app.inject({ method: "POST", url: `/api/incidents/${child.id}/jobs` });
    expect(independent.statusCode).toBe(202);
    expect(independent.json().incidentId).toBe(child.id);
    expect(independent.json().id).not.toBe(queued.json().id);
    expect((await store.getIncident(child.id, DEFAULT_ORGANIZATION_ID))?.combinedInvestigation).toBeUndefined();
    await store.retryJob(DEFAULT_ORGANIZATION_ID, queued.json().id, "operator");
    expect((await store.getIncidentDetail(child.id, DEFAULT_ORGANIZATION_ID))?.investigation?.id).toBe(independent.json().id);
    const detachedList = await app.inject({ method: "GET", url: "/api/incidents?page=1&pageSize=12" });
    expect(detachedList.json().items.map((item: { id: string }) => item.id)).toContain(child.id);
  });

  it("rejects a combined launch atomically when repositories differ or a child is already running", async () => {
    const { app, store } = await harness(100, true);
    const primary = (await store.recordError(observedError({ service: "primary" }))).incident;
    const foreign = (await store.recordError(observedError({ service: "other", repository: { slug: "acme/other" } }))).incident;
    const child = (await store.recordError(observedError({ service: "busy-child" }))).incident;
    const rejected = await app.inject({ method: "POST", url: `/api/incidents/${primary.id}/jobs`, payload: { combinedIncidentIds: [child.id, foreign.id] } });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().error).toMatch(/different repository/);
    expect((await store.getIncidentDetail(primary.id, DEFAULT_ORGANIZATION_ID))?.investigation).toBeUndefined();
    expect((await store.getIncident(child.id, DEFAULT_ORGANIZATION_ID))?.combinedInvestigation).toBeUndefined();
    await store.createJob(child.id, DEFAULT_ORGANIZATION_ID);
    const busy = await app.inject({ method: "POST", url: `/api/incidents/${primary.id}/jobs`, payload: { combinedIncidentIds: [child.id] } });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/already queued/);
  });

  it("returns linked duplicates through a bounded child page", async () => {
    const { app, store } = await harness();
    const primary = await store.recordError(observedError({
      service: "duplicate-primary",
      message: "Primary failure",
    }));
    const first = await store.recordError(observedError({
      service: "duplicate-first",
      message: "First duplicate",
    }));
    const second = await store.recordError(observedError({
      service: "duplicate-second",
      message: "Second duplicate",
    }));
    for (const duplicate of [first, second]) {
      await store.linkIncidentDuplicate(
        DEFAULT_ORGANIZATION_ID,
        duplicate.incident.id,
        primary.incident.id,
        "oidc:test:admin",
        "mark-duplicate",
      );
    }

    const list = await app.inject({
      method: "GET",
      url: "/api/incidents?page=1&pageSize=12&sort=newest",
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items[0]).toMatchObject({
      id: primary.incident.id,
      linkedDuplicateCount: 2,
    });
    expect(list.json().items[0]).not.toHaveProperty("linkedDuplicates");

    const page = await app.inject({
      method: "GET",
      url: `/api/incidents/${primary.incident.id}/duplicates?page=2&pageSize=1`,
    });
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({ page: 2, pageSize: 1, total: 2 });
    expect(page.json().items).toHaveLength(1);
    expect(page.json().items[0].duplicateOfIncidentId)
      .toBe(primary.incident.id);
  });

  it("applies the final repository selection in the launch transaction", async () => {
    const { app, store } = await harness();
    const providerState = await store.saveProviderRegistration({
      adapterId: "github",
      label: "Test GitHub",
      baseUrl: "https://github.com",
      enabled: true,
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const registrationId = providerState.configuration
      .providerRegistrations[0]!.id;
    await store.saveRepositoryPolicy({
      slug: "acme/checkout",
      defaultBranch: "main",
      testCommands: [],
      scm: { adapterId: "github", registrationId },
      tracker: { adapterId: "github", registrationId },
      associations: { services: [], processes: [], logPaths: [] },
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const recorded = await store.recordError(observedError({
      repository: undefined,
    }));

    const response = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
      payload: {
        repositorySlug: "acme/checkout",
        engineRouteOverride: null,
        preSteeringInstructions: "Check the shared queue first.",
      },
    });

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      repositorySlug: "acme/checkout",
      preSteeringInstructions: "Check the shared queue first.",
    });
    expect((await store.getIncident(
      recorded.incident.id,
      DEFAULT_ORGANIZATION_ID,
    ))?.repositoryOverride).toMatchObject({
      slug: "acme/checkout",
      updatedBy: "oidc:test:admin",
    });
    const claimed = await store.claimNextJob(
      "dev_test",
      new Set(["acme/checkout"]),
      DEFAULT_ORGANIZATION_ID,
      45,
      1,
      { jobId: response.json<{ id: string }>().id },
    );
    expect(claimed).toMatchObject({
      repositorySlug: "acme/checkout",
      incident: {
        error: { repository: { slug: "acme/checkout" } },
      },
    });
  });

  it("overrides an incident repository and routes queued work to it", async () => {
    const { app, store } = await harness();
    const providerState = await store.saveProviderRegistration({
      adapterId: "github",
      label: "Test GitHub",
      baseUrl: "https://github.com",
      enabled: true,
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const registrationId = providerState.configuration.providerRegistrations[0]!.id;
    for (const slug of ["acme/checkout", "acme/platform"]) {
      await store.saveRepositoryPolicy({
        slug,
        defaultBranch: "main",
        testCommands: [],
        scm: { adapterId: "github", registrationId },
        tracker: { adapterId: "github", registrationId },
        associations: { services: [], processes: [], logPaths: [] },
      }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    }
    const recorded = await store.recordError(observedError());

    const changed = await app.inject({
      method: "PATCH",
      url: `/api/incidents/${recorded.incident.id}/repository`,
      payload: { repositorySlug: "acme/checkout" },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({
      repositoryOverride: {
        slug: "acme/checkout",
        updatedBy: "oidc:test:admin",
      },
    });

    const detail = await app.inject({
      method: "GET",
      url: `/api/incidents/${recorded.incident.id}`,
    });
    expect(detail.json()).toMatchObject({
      availableRepositories: ["acme/checkout", "acme/platform"],
      manualStart: { allowed: true },
    });

    const queued = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
    });
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toMatchObject({ repositorySlug: "acme/checkout" });

    const retargeted = await app.inject({
      method: "PATCH",
      url: `/api/incidents/${recorded.incident.id}/repository`,
      payload: { repositorySlug: "acme/platform" },
    });
    expect(retargeted.statusCode).toBe(200);
    expect(await store.getJob(
      queued.json<{ id: string }>().id,
      DEFAULT_ORGANIZATION_ID,
    )).toMatchObject({ repositorySlug: "acme/platform" });

    const claimed = await store.claimNextJob(
      "dev_test",
      new Set(["acme/platform"]),
      DEFAULT_ORGANIZATION_ID,
      45,
      1,
      { jobId: queued.json<{ id: string }>().id },
    );
    expect(claimed).toBeTruthy();
    const rejected = await app.inject({
      method: "PATCH",
      url: `/api/incidents/${recorded.incident.id}/repository`,
      payload: { repositorySlug: "acme/checkout" },
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({
      error: expect.stringMatching(/cannot be changed while investigation/),
    });
  });

  it("returns authoritative detail and rejects unclaimable manual work", async () => {
    const { app, store } = await harness();
    const mapped = await store.recordError(observedError());
    const unmapped = await store.recordError(observedError({
      service: "unmapped-api",
      message: "Unmapped production failure",
      repository: undefined,
    }));

    const detail = await app.inject({
      method: "GET",
      url: `/api/incidents/${mapped.incident.id}`,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      incident: { id: mapped.incident.id },
      manualStart: { allowed: true, code: "eligible" },
    });

    const rejected = await app.inject({
      method: "POST",
      url: `/api/incidents/${unmapped.incident.id}/jobs`,
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({
      code: "repository-unmapped",
    });
    expect((await store.listJobs({
      organizationId: DEFAULT_ORGANIZATION_ID,
      page: 1,
      pageSize: 20,
      sort: "newest",
    })).items).toHaveLength(0);
  });

  it("returns the current investigation and keeps acknowledgement orthogonal", async () => {
    const { app, store } = await harness();
    const recorded = await store.recordError(observedError());
    const queued = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
      payload: {
        preSteeringInstructions: "  Check the shared worker first.  ",
      },
    });
    expect(queued.statusCode).toBe(202);
    const job = queued.json<{ id: string }>();
    expect(queued.json()).toMatchObject({
      preSteeringInstructions: "Check the shared worker first.",
    });

    const acknowledged = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/acknowledge`,
    });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json()).toMatchObject({
      status: "queued",
      acknowledgedBy: "oidc:test:admin",
    });

    const repeated = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
    });
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json()).toMatchObject({
      code: "investigation-exists",
      investigationId: job.id,
    });

    const detail = await app.inject({
      method: "GET",
      url: `/api/incidents/${recorded.incident.id}`,
    });
    expect(detail.json()).toMatchObject({
      incident: {
        id: recorded.incident.id,
        status: "queued",
        acknowledgedBy: "oidc:test:admin",
      },
      investigation: { id: job.id, state: "queued" },
      manualStart: { allowed: false, code: "investigation-exists" },
    });
  });

  it("requires a closing code and returns the authoritative closed incident", async () => {
    const { app, store } = await harness();
    const recorded = await store.recordError(observedError());
    expect((await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/close`,
      payload: {},
    })).statusCode).toBe(400);

    const response = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/close`,
      payload: { code: "irrelevant" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: recorded.incident.id,
      state: "closed",
      status: "new",
      closure: { code: "irrelevant", closedBy: "oidc:test:admin" },
    });
    const launch = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
    });
    expect(launch.statusCode).toBe(409);
    expect(launch.json()).toMatchObject({ code: "incident-closed" });

    const reopened = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/reopen`,
    });
    expect(reopened.statusCode).toBe(200);
    expect(reopened.json()).toMatchObject({
      id: recorded.incident.id,
      state: "open",
      status: "new",
    });
    expect(reopened.json()).not.toHaveProperty("closure");

    const relaunched = await app.inject({
      method: "POST",
      url: `/api/incidents/${recorded.incident.id}/jobs`,
    });
    expect(relaunched.statusCode).toBe(202);
    expect(relaunched.json()).toMatchObject({ state: "queued" });
  });

  it("returns a typed 429 when the transactional tenant quota is full", async () => {
    const { app, store } = await harness(1);
    const first = await store.recordError(observedError({
      service: "quota-first",
      message: "First quota failure",
    }));
    const second = await store.recordError(observedError({
      service: "quota-second",
      message: "Second quota failure",
    }));
    expect((await app.inject({
      method: "POST",
      url: `/api/incidents/${first.incident.id}/jobs`,
    })).statusCode).toBe(202);

    const rejected = await app.inject({
      method: "POST",
      url: `/api/incidents/${second.incident.id}/jobs`,
    });
    expect(rejected.statusCode).toBe(429);
    expect(rejected.json()).toMatchObject({
      code: "FAULTLINE_TENANT_QUOTA",
      message: expect.stringMatching(/wait|tenant administrator/i),
      statusCode: 429,
    });
  });
});

async function harness(openInvestigations = 100, configureRepository = false) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-work-routes-"));
  temporaryDirectories.push(directory);
  const tenantLimits = {
    pendingCommands: 100,
    openInvestigations,
    artifacts: 100,
    pendingTriage: 100,
  };
  const store = new BrokerStore(join(directory, "store.json"), {
    tenantLimits,
  });
  await store.initialize();
  if (configureRepository) {
    const provider = await store.saveProviderRegistration({ adapterId: "github", label: "GitHub", baseUrl: "https://github.com", enabled: true }, "operator", DEFAULT_ORGANIZATION_ID);
    const registrationId = provider.configuration.providerRegistrations[0]!.id;
    await store.saveRepositoryPolicy({ slug: "acme/payments", defaultBranch: "main", testCommands: [],
      scm: { adapterId: "github", registrationId }, tracker: { adapterId: "github", registrationId },
      associations: { services: [], processes: [], logPaths: [] },
    }, "operator", DEFAULT_ORGANIZATION_ID);
  }
  const app = Fastify({ logger: false });
  const pass = async (_request: FastifyRequest, _reply: FastifyReply) =>
    undefined;
  registerWorkRoutes({
    app,
    store,
    tenantLimits,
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
  return { app, store };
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
