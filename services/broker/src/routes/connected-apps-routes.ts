import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PortalPermission } from "@faultline/contracts";
import type { PortalAuthenticator } from "../auth.js";
import { portalSessionAllows } from "../mcp/principal.js";
import type { McpOAuthService } from "../oauth/oauth-service.js";

type PortalPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export interface ConnectedAppsRouteContext {
  app: FastifyInstance;
  service: McpOAuthService;
  portalAuth: PortalAuthenticator;
  requirePortalPermission(...allowed: PortalPermission[]): PortalPreHandler;
  requirePortalMutation(...allowed: PortalPermission[]): PortalPreHandler;
  portalOrganization(request: FastifyRequest): string;
}

/**
 * Connected apps: the MCP grants a member has approved. Every member manages
 * their own (the self-service permission every role holds); memberships:manage
 * can see and revoke anyone's. Delegated MCP principals cannot reach these.
 */
export function registerConnectedAppsRoutes(context: ConnectedAppsRouteContext): void {
  const { app, service, portalAuth, requirePortalPermission, requirePortalMutation, portalOrganization } = context;
  const member = (request: FastifyRequest) => {
    const session = portalAuth.session(request);
    return session && !session.permissionCeiling
      ? { userId: session.userId, manageAll: portalSessionAllows(session, ["memberships:manage"]) }
      : undefined;
  };

  app.get("/api/connected-apps", {
    preHandler: requirePortalPermission("notifications:manage"),
  }, async (request, reply) => {
    const caller = member(request);
    if (!caller) return reply.code(403).send({ error: "Connected apps are managed from the console." });
    const all = (request.query as { scope?: string }).scope === "all" && caller.manageAll;
    reply.header("cache-control", "private, no-store");
    return {
      grants: await service.listGrants(portalOrganization(request), all ? undefined : caller.userId),
      scope: all ? "all" : "mine",
      canManageAll: caller.manageAll,
      currentUserId: caller.userId,
    };
  });

  app.post<{ Params: { grantId: string } }>("/api/connected-apps/:grantId/revoke", {
    preHandler: requirePortalMutation("notifications:manage"),
  }, async (request, reply) => {
    const caller = member(request);
    if (!caller) return reply.code(403).send({ error: "Connected apps are managed from the console." });
    const organizationId = portalOrganization(request);
    const owner = await service.grantOwner(organizationId, request.params.grantId);
    if (!owner || (owner !== caller.userId && !caller.manageAll)) {
      return reply.code(404).send({ error: "Connected app not found" });
    }
    await service.revokeGrant(
      organizationId,
      request.params.grantId,
      caller.userId,
      owner === caller.userId ? "user" : "administrator",
    );
    return { revoked: true };
  });
}
