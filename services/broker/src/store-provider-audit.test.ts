import { describe, expect, it, vi } from "vitest";
import type { AgentInventory, InvestigationJob, ProviderObjectReference } from "@faultline/contracts";
import type { StoreContext } from "./store-context.js";
import { WorkStore } from "./store-work.js";
import Fastify from "fastify";
import { registerWorkRoutes } from "./routes/work-routes.js";
import type { BrokerRouteContext } from "./routes/route-context.js";

const reference: ProviderObjectReference = {
  organizationId: "org_test", adapterId: "github", kind: "issue", externalId: "23",
  url: "https://github.com/acme/api/issues/23", status: "OPEN",
};

function fixture() {
  const agent = { id: "dev_test", organizationId: "org_test" } as AgentInventory;
  const job = { id: "job_current", organizationId: agent.organizationId, incidentId: "inc_current",
    claimedBy: agent.id, leaseExpiresAt: "2099-01-01T00:00:00.000Z", repositorySlug: "acme/api",
    providerReferences: [] } as unknown as InvestigationJob;
  const other = { ...job, id: "job_concurrent", incidentId: "inc_other", providerReferences: [reference] };
  const data = { jobs: [job, other], incidents: [
    { id: "inc_current", organizationId: agent.organizationId, error: { repository: { slug: "acme/reporter" } } },
    { id: "inc_other", organizationId: agent.organizationId, error: { repository: { slug: "acme/api" } } },
  ] };
  const read = vi.fn(async () => data);
  const store = new WorkStore({ read } as unknown as StoreContext);
  return { agent, job, other, data, read, store };
}

describe("provider audit attribution", () => {
  it("validates the agent route and delegates attribution using the authenticated claim", async () => {
    const f = fixture();
    const app = Fastify();
    registerWorkRoutes({ app, store: f.store, authenticatedDeveloper: async () => f.agent,
      requirePortalPermission: () => async () => undefined,
      requirePortalMutation: () => async () => undefined,
    } as unknown as BrokerRouteContext);
    try {
      const url = `/api/agent/jobs/${f.job.id}/provider-audit/references`;
      const result = await app.inject({ method: "POST", url, payload: { references: [reference] } });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual([reference]);
      const invalid = await app.inject({ method: "POST", url, payload: { references: [{ url: reference.url }] } });
      expect(invalid.statusCode).toBe(400);
      f.agent.id = "dev_foreign";
      const denied = await app.inject({ method: "POST", url, payload: { references: [reference] } });
      expect(denied.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("attributes a concurrent issue using the selected run repository and durable references", async () => {
    const f = fixture();
    expect(await f.store.recordedProviderAuditReferences(f.agent, f.job.id, [reference])).toEqual([reference]);
    expect(f.read).toHaveBeenCalledWith({ organizationId: "org_test", collections: ["jobs", "incidents"] });
  });

  it("uses the incident repository for older jobs without a selected repository", async () => {
    const f = fixture();
    delete f.other.repositorySlug;
    expect(await f.store.recordedProviderAuditReferences(f.agent, f.job.id, [reference])).toEqual([reference]);
  });

  it.each(["organization", "repository", "url", "kind", "externalId", "adapterId", "unrecorded"])(
    "does not exempt a reference with mismatched %s", async (field) => {
      const f = fixture();
      if (field === "organization") f.other.organizationId = "org_other";
      else if (field === "repository") f.other.repositorySlug = "acme/other";
      else if (field === "unrecorded") f.other.providerReferences = [];
      else f.other.providerReferences = [{ ...reference, [field]: "other" } as ProviderObjectReference];
      expect(await f.store.recordedProviderAuditReferences(f.agent, f.job.id, [reference])).toEqual([]);
    },
  );

  it.each(["station", "organization", "expired"])("rejects a %s claim mismatch", async (field) => {
    const f = fixture();
    if (field === "station") f.agent.id = "dev_other";
    if (field === "organization") f.agent.organizationId = "org_other";
    if (field === "expired") f.job.leaseExpiresAt = "2020-01-01T00:00:00.000Z";
    expect(await f.store.recordedProviderAuditReferences(f.agent, f.job.id, [reference])).toBeUndefined();
  });

  it("does not use the current job or another organization's reference as independent attribution", async () => {
    const f = fixture();
    f.job.providerReferences = [reference];
    f.other.providerReferences = [{ ...reference, organizationId: "org_other" }];
    expect(await f.store.recordedProviderAuditReferences(f.agent, f.job.id, [reference])).toEqual([]);
  });
});
