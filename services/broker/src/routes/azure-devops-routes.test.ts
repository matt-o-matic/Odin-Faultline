import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PortalPermission } from "@faultline/contracts";
import { ConfigurationRevisionConflictError } from "../store-configuration.js";
import { registerAzureDevOpsRoutes } from "./azure-devops-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
});

function register(
  store: Record<string, unknown>,
  permissionCalls: string[][] = [],
  overrides: Record<string, unknown> = {},
) {
  const app = Fastify();
  applications.push(app);
  registerAzureDevOpsRoutes({
    app,
    store,
    requirePortalPermission: (...permissions: PortalPermission[]) => {
      permissionCalls.push(permissions);
      return async () => undefined;
    },
    requirePortalMutation: (...permissions: PortalPermission[]) => {
      permissionCalls.push(permissions);
      return async () => undefined;
    },
    portalAuthor: () => "oidc:test:tenant-admin",
    portalOrganization: () => "org_test",
    authenticatedDeveloper: vi.fn(),
    safeError: (error: unknown) => error instanceof Error ? error.message : "safe error",
    broadcast: vi.fn(),
    ...overrides,
  } as unknown as BrokerRouteContext);
  return app;
}

const account = {
  id: "azure_devops_account_primary",
  label: "Product engineering",
  organization: "acme",
  credentialId: "azure_devops_credential_primary",
  providerRegistrationId: "prg_azure_primary",
  enabled: true,
};

const filter = {
  id: "azure_devops_filter_faultline",
  label: "Faultline work",
  enabled: true,
  environment: "production",
  workItemTypes: ["Bug"],
  states: ["New", "Active"],
  assignees: ["developer@example.com"],
  tags: ["faultline"],
  titlePattern: "timeout",
  bodyPattern: "lease expired",
  target: { kind: "repository", repositorySlug: "acme/api" },
};

const source = {
  id: "azure_devops_source_api",
  label: "API project",
  accountId: account.id,
  project: "API",
  filterIds: [filter.id],
  outboundWorkItemType: "Bug",
  stateMapping: { open: "New", active: "Active", blocked: "Active", closed: "Closed" },
  pollIntervalSeconds: 60,
  enabled: true,
};

describe("Azure DevOps routes", () => {
  it("publishes account registrations and reports revision conflicts", async () => {
    const current = {
      revisionId: "rev_current",
      configuration: {
        repositories: [],
        providerRegistrations: [{
          id: "prg_github",
          organizationId: "org_test",
          adapterId: "github",
          label: "GitHub",
          enabled: true,
          createdAt: "2026-08-12T00:00:00.000Z",
          updatedAt: "2026-08-12T00:00:00.000Z",
        }],
      },
    };
    const getRepositoryDesiredState = vi.fn(async () => current);
    const publishRepositoryConfiguration = vi.fn()
      .mockResolvedValueOnce({ revisionId: "rev_next", configuration: current.configuration })
      .mockRejectedValueOnce(new ConfigurationRevisionConflictError("rev_newer"));
    const app = register({ getRepositoryDesiredState, publishRepositoryConfiguration });
    const payload = {
      expectedRevisionId: "rev_current",
      azureDevOpsIngestion: { accounts: [account], sources: [source], filters: [filter] },
    };

    const published = await app.inject({
      method: "PUT",
      url: "/api/azure-devops/configuration",
      payload,
    });
    const stale = await app.inject({
      method: "PUT",
      url: "/api/azure-devops/configuration",
      payload,
    });

    expect(published.statusCode).toBe(200);
    expect(publishRepositoryConfiguration).toHaveBeenCalledWith(expect.objectContaining({
      configuration: expect.objectContaining({
        azureDevOpsIngestion: payload.azureDevOpsIngestion,
        providerRegistrations: expect.arrayContaining([
          expect.objectContaining({
            id: account.providerRegistrationId,
            adapterId: "azure-devops",
            organizationOrProject: account.organization,
          }),
        ]),
      }),
    }), "oidc:test:tenant-admin", "org_test");
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ currentRevisionId: "rev_newer" });
  });

  it("stores PAT input through the write-only credential method", async () => {
    const saveAzureDevOpsCredential = vi.fn(async () => ({
      organizationId: "org_test",
      id: account.credentialId,
      accountId: account.id,
      createdAt: "2026-08-13T00:00:00.000Z",
      updatedAt: "2026-08-13T00:00:00.000Z",
    }));
    const app = register({ saveAzureDevOpsCredential });

    const response = await app.inject({
      method: "POST",
      url: "/api/azure-devops/credentials",
      payload: { id: account.credentialId, accountId: account.id, pat: "test-pat" },
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(response.json())).not.toContain("test-pat");
    expect(saveAzureDevOpsCredential).toHaveBeenCalledWith({
      id: account.credentialId,
      accountId: account.id,
      pat: "test-pat",
    }, "org_test", "oidc:test:tenant-admin");
  });

  it("loads account-scoped users, work item types, and states on demand", async () => {
    const getAzureDevOpsCredential = vi.fn(async () => "test-pat");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes("vssps.dev.azure.com")
        ? { value: [{ displayName: "Ada Lovelace", principalName: "ada@example.com" }] }
        : { value: [{ name: "Bug", states: [{ name: "New" }, { name: "Active" }] }] },
    ), { status: 200 })));
    const app = register({ getAzureDevOpsCredential });

    const response = await app.inject({
      method: "POST",
      url: "/api/azure-devops/metadata",
      payload: {
        organization: "acme",
        credentialId: account.credentialId,
        projects: ["Payments"],
        includeUsers: true,
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      users: [{ displayName: "Ada Lovelace", identity: "ada@example.com" }],
      projects: [{ project: "Payments", workItemTypes: [{ name: "Bug", states: ["New", "Active"] }] }],
    });
    expect(getAzureDevOpsCredential).toHaveBeenCalledWith("org_test", account.credentialId);
  });

  it("merges policy tags onto an existing work item through the tag operation", async () => {
    const workItem = (tags: string) => ({
      id: 70,
      rev: 7,
      url: "https://dev.azure.com/acme/_apis/wit/workItems/70",
      fields: {
        "System.Title": "Portal access",
        "System.WorkItemType": "Bug",
        "System.State": "Active",
        "System.Tags": tags,
        "System.ChangedDate": "2026-08-13T12:00:00.000Z",
        "System.CreatedDate": "2026-08-13T12:00:00.000Z",
      },
    });
    const fetchMock = vi.fn(async (url: unknown, _init?: RequestInit) =>
      String(url).includes("workitemsbatch")
        ? new Response(JSON.stringify({ value: [workItem("portal")] }), { status: 200 })
        : new Response(JSON.stringify(workItem("portal; faultline")), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const app = register({
      listAzureDevOpsConfiguration: vi.fn(async () => ({
        accounts: [account],
        sources: [source],
        filters: [filter],
        repositories: [{
          slug: "acme/api",
          tracker: {
            adapterId: "azure-devops",
            registrationId: account.providerRegistrationId,
            projectKey: source.project,
          },
        }],
      })),
      getAzureDevOpsCredential: vi.fn(async () => "pat"),
    }, [], {
      authenticatedDeveloper: vi.fn(async () => ({ organizationId: "org_test" })),
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/agent/providers/azure-devops",
      payload: {
        operation: "tag",
        registrationId: account.providerRegistrationId,
        project: source.project,
        id: 70,
        tags: ["faultline", "portal"],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().item.tags).toEqual(["portal", "faultline"]);
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(String(patch?.[1]?.body)).toContain("portal; faultline");
  });

  it.each(["authorized", "denied", "unlinked", "wrong-tenant", "wrong-url", "missing-mapping"])(
    "enforces merge authority and exact linked work item for Azure closure: %s", async (scenario) => {
      const reference = {
        organizationId: scenario === "wrong-tenant" ? "org_other" : "org_test",
        adapterId: "azure-devops", kind: "work-item", externalId: "70",
        url: "https://dev.azure.com/acme/API/_workitems/edit/70", status: "Active",
      };
      const workItem = (state: string) => ({
        id: 70, rev: 7, url: reference.url,
        fields: {
          "System.Title": "Failure", "System.WorkItemType": "Bug", "System.State": state,
          "System.ChangedDate": "2026-09-19T00:00:00Z", "System.CreatedDate": "2026-09-19T00:00:00Z",
        },
      });
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => Response.json(
        init?.method === "PATCH" ? workItem("Shipped")
          : { value: [{ ...workItem("Active"), ...(scenario === "wrong-url" ? { url: "https://dev.azure.com/other/API/_workitems/edit/70" } : {}) }] },
      ));
      vi.stubGlobal("fetch", fetchMock);
      const authorizeTicketClosure = vi.fn(async () => ({
        authorized: scenario !== "denied",
        job: { repositorySlug: "acme/api", providerReferences: scenario === "unlinked" ? [] : [reference] },
      }));
      const app = register({
        authorizeTicketClosure,
        getAzureDevOpsCredential: async () => "pat",
        listAzureDevOpsConfiguration: async () => ({
          accounts: [account],
          sources: scenario === "missing-mapping" ? [] : [{ ...source, stateMapping: { ...source.stateMapping, closed: "Shipped" } }],
          repositories: [{ slug: "acme/api", tracker: { adapterId: "azure-devops", registrationId: account.providerRegistrationId, projectKey: "API" } }],
        }),
      }, [], { authenticatedDeveloper: async () => ({ id: "dev_owner", organizationId: "org_test" }) });
      const response = await app.inject({ method: "POST", url: "/api/agent/providers/azure-devops", payload: {
        operation: "close", registrationId: account.providerRegistrationId, project: "API", id: 70,
        jobId: "job_authoritative", reference,
      } });
      const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
      expect(authorizeTicketClosure).toHaveBeenCalledWith({ id: "dev_owner", organizationId: "org_test" }, "job_authoritative");
      if (scenario === "authorized") {
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ closed: true, item: { state: "Shipped" } });
        expect(patches).toHaveLength(1);
        expect(JSON.parse(String(patches[0]![1]!.body))).toEqual([
          { op: "test", path: "/rev", value: 7 },
          { op: "add", path: "/fields/System.State", value: "Shipped" },
        ]);
      } else {
        expect(response.statusCode).toBeGreaterThanOrEqual(400);
        expect(patches).toHaveLength(0);
      }
    },
  );

  it("rejects outbound publication when the submitted incident is not authoritative", async () => {
    const getIncident = vi.fn(async () => undefined);
    const app = register({
      listAzureDevOpsConfiguration: vi.fn(async () => ({
        accounts: [account],
        sources: [source],
        filters: [filter],
        repositories: [{
          slug: "acme/api",
          tracker: {
            adapterId: "azure-devops",
            registrationId: account.providerRegistrationId,
            projectKey: source.project,
          },
        }],
      })),
      getAzureDevOpsCredential: vi.fn(async () => "pat"),
      getIncident,
    }, [], {
      authenticatedDeveloper: vi.fn(async () => ({ organizationId: "org_test" })),
    });
    const incident = {
      id: "inc_missing",
      organizationId: "org_test",
      correlationId: "cor_missing",
      traceId: "trace_missing",
      fingerprint: "fingerprint-missing",
      state: "open",
      status: "new",
      severity: "error",
      title: "Missing incident",
      error: {
        organizationId: "org_test",
        source: "flat-file",
        service: "api",
        environment: "production",
        severity: "error",
        message: "Failure",
        occurredAt: "2026-08-13T00:00:00.000Z",
        repository: { slug: "acme/api" },
        attributes: {},
      },
      occurrences: 1,
      firstSeenAt: "2026-08-13T00:00:00.000Z",
      lastSeenAt: "2026-08-13T00:00:00.000Z",
      timeline: [],
    };

    const response = await app.inject({
      method: "POST",
      url: "/api/agent/providers/azure-devops",
      payload: {
        operation: "create",
        registrationId: account.providerRegistrationId,
        project: source.project,
        operationKey: "job_missing:issue",
        incident,
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/authoritative incident/i);
    expect(getIncident).toHaveBeenCalledWith("inc_missing", "org_test");
  });
});
