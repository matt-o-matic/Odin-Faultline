import { AgentInventorySchema, RepositoryDesiredStateSchema } from "@faultline/contracts";
import type { FastifyRequest } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { repositoryCatalogForPortal } from "./repository-catalog.js";

describe("repository catalog readiness", () => {
  it("projects assignment failures for assigned repositories without treating missing observations as ready", async () => {
    const desiredState = RepositoryDesiredStateSchema.parse({ contractVersion: 1, organizationId: "org_test", revisionId: "rev_one", authoredAt: "2026-09-09T12:00:00Z", authoredBy: "test", configuration: { repositories: [{ slug: "acme/api" }, { slug: "other/api", eligibleStationIds: ["dev_other"] }] } });
    const agent = AgentInventorySchema.parse({ id: "dev_station", organizationId: "org_test", type: "developer", role: "developer", displayName: "Station", platform: { os: "linux", architecture: "x64", version: "test" }, capabilities: [], status: "active", lifecycleState: "active", readinessState: "ready", enrolledAt: "2026-09-09T12:00:00Z" });
    const listAgents = vi.fn(async () => [agent]);
    const context = {
      portalOrganization: () => "org_test",
      compatibilityMode: false,
      internalFetch: vi.fn(),
      revisionSummary: (state: typeof desiredState) => ({ revisionId: state.revisionId }),
      store: { getRepositoryDesiredState: async () => desiredState, listAgents, listObservedStates: async () => [], listCommands: async () => [], listRepositoryDesiredStateRevisions: async () => [desiredState] },
    } as unknown as Parameters<typeof repositoryCatalogForPortal>[1];
    const result = await repositoryCatalogForPortal({ query: {} } as FastifyRequest, context) as { stations: Array<{ repositoryReadiness: Array<{ repositorySlug: string; eligible: boolean; reason: string }> }> };
    expect(listAgents).toHaveBeenCalledWith("org_test");
    expect(result.stations[0]!.repositoryReadiness).toEqual([{ repositorySlug: "acme/api", stationId: "dev_station", label: "Station", eligible: false, reason: "Developer station does not advertise investigation capability." }]);
    expect(context.internalFetch).not.toHaveBeenCalled();
  });
});
