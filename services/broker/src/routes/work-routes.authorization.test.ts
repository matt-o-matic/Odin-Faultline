import Fastify, {
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { registerWorkRoutes } from "./work-routes.js";
import type { BrokerRouteContext } from "./route-context.js";

const applications: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});

describe("publication approval authorization", () => {
  it.each([
    [
      "issue-publication",
      "approvals:issue-publication",
      "approvals:change-request-publication",
    ],
    [
      "change-request-publication",
      "approvals:change-request-publication",
      "approvals:issue-publication",
    ],
  ] as const)(
    "requires the exact %s permission",
    async (type, requiredPermission, otherPermission) => {
      const denied = await harness(type, [otherPermission]);
      const deniedResponse = await denied.app.inject({
        method: "PATCH",
        url: "/api/approvals/apr_test",
        payload: { decision: "approved" },
      });
      expect(deniedResponse.statusCode).toBe(403);
      expect(denied.decideApproval).not.toHaveBeenCalled();
      await denied.app.close();

      const allowed = await harness(type, [requiredPermission]);
      const allowedResponse = await allowed.app.inject({
        method: "PATCH",
        url: "/api/approvals/apr_test",
        payload: { decision: "approved" },
      });
      expect(allowedResponse.statusCode).toBe(200);
      expect(allowed.decideApproval).toHaveBeenCalledWith(
        "org_alpha",
        "apr_test",
        { decision: "approved" },
        "oidc:approver",
      );
      await allowed.app.close();
    },
  );
});

async function harness(
  type: "issue-publication" | "change-request-publication",
  granted: string[],
) {
  const app = Fastify({ logger: false });
  const decideApproval = vi.fn(async (
    organizationId,
    id,
    decision,
    actor,
  ) => ({
    id,
    organizationId,
    jobId: "job_test",
    incidentId: "incident_test",
    repositorySlug: "owner/repository",
    type,
    status: decision.decision,
    requestedBy: "dev_test",
    requestedAt: "2026-07-24T10:00:00.000Z",
    summary: "Approval summary",
    decidedBy: actor,
    decidedAt: "2026-07-24T10:01:00.000Z",
  }));
  const preHandler = (...permissions: string[]) =>
    async (_request: FastifyRequest, reply: FastifyReply) => {
      if (!permissions.some((permission) => granted.includes(permission))) {
        return reply.code(403).send({ error: "Permission denied" });
      }
    };
  registerWorkRoutes({
    app,
    store: {
      getApproval: async () => ({
        id: "apr_test",
        organizationId: "org_alpha",
        jobId: "job_test",
        incidentId: "incident_test",
        repositorySlug: "owner/repository",
        type,
        status: "pending",
        requestedBy: "dev_test",
        requestedAt: "2026-07-24T10:00:00.000Z",
        summary: "Approval summary",
      }),
      decideApproval,
    },
    tenantLimits: {
      pendingCommands: 100,
      openInvestigations: 100,
      artifacts: 100,
      pendingTriage: 100,
    },
    requirePortalPermission: preHandler,
    requirePortalMutation: preHandler,
    requireCompatibilityInternal: async () => undefined,
    portalAuthor: () => "oidc:approver",
    portalOrganization: () => "org_alpha",
    broadcast: () => undefined,
  } as unknown as BrokerRouteContext);
  applications.push(app);
  return { app, decideApproval };
}
