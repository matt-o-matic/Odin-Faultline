import {
  TenantMembershipRoleUpdateSchema,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";

export function registerIdentityRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    requirePortalPermission,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    safeError,
  } = context;

  app.get(
    "/api/memberships",
    { preHandler: requirePortalPermission("memberships:manage") },
    async (request) =>
      store.listTenantMemberships(portalOrganization(request)),
  );

  app.patch<{ Params: { id: string } }>(
    "/api/memberships/:id/roles",
    { preHandler: requirePortalMutation("memberships:manage") },
    async (request, reply) => {
      const parsed = TenantMembershipRoleUpdateSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid membership roles",
          issues: parsed.error.issues,
        });
      }
      try {
        const membership = await store.setTenantMembershipRoles(
          portalOrganization(request),
          request.params.id,
          parsed.data.roles,
          portalAuthor(request),
        );
        if (!membership) {
          return reply.code(404).send({
            error: "Membership not found",
          });
        }
        await auditMembership(context, request, "roles.updated");
        return membership;
      } catch (error) {
        return reply.code(409).send({
          error: safeError(error, "Membership roles were not changed"),
        });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/memberships/:id/roles/restore",
    { preHandler: requirePortalMutation("memberships:manage") },
    async (request, reply) => {
      try {
        const membership =
          await store.restoreTenantMembershipProviderRoles(
            portalOrganization(request),
            request.params.id,
            portalAuthor(request),
          );
        if (!membership) {
          return reply.code(404).send({
            error: "Membership not found",
          });
        }
        await auditMembership(context, request, "roles.restored");
        return membership;
      } catch (error) {
        return reply.code(409).send({
          error: safeError(error, "Provider roles were not restored"),
        });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/memberships/:id/disable",
    { preHandler: requirePortalMutation("memberships:manage") },
    async (request, reply) => {
      try {
        const membership = await store.disableTenantMembership(
          portalOrganization(request),
          request.params.id,
          portalAuthor(request),
        );
        if (!membership) {
          return reply.code(404).send({
            error: "Membership not found",
          });
        }
        await auditMembership(context, request, "disabled");
        return membership;
      } catch (error) {
        return reply.code(409).send({
          error: safeError(error, "Membership was not disabled"),
        });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/memberships/:id/enable",
    { preHandler: requirePortalMutation("memberships:manage") },
    async (request, reply) => {
      const membership = await store.enableTenantMembership(
        portalOrganization(request),
        request.params.id,
        portalAuthor(request),
      );
      if (!membership) {
        return reply.code(404).send({
          error: "Membership not found",
        });
      }
      await auditMembership(context, request, "enabled");
      return membership;
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/memberships/:id/sessions",
    { preHandler: requirePortalPermission("memberships:manage") },
    async (request) => (await store.listPortalSessions(
      portalOrganization(request),
      request.params.id,
    )).map(({
      tokenHash: _tokenHash,
      protectedRefreshToken: _protectedRefreshToken,
      ...session
    }) => session),
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/sessions/:sessionId/revoke",
    { preHandler: requirePortalMutation("memberships:manage") },
    async (request, reply) => {
      const revoked = await store.revokePortalSession(
        portalOrganization(request),
        request.params.sessionId,
        portalAuthor(request),
        "administrator",
      );
      if (!revoked) {
        return reply.code(404).send({
          error: "Active session not found",
        });
      }
      await store.recordAudit({
        organizationId: portalOrganization(request),
        actor: portalAuthor(request),
        action: "membership.session.revoked",
        targetType: "session",
        targetId: request.params.sessionId,
        outcome: "succeeded",
      });
      return reply.code(204).send();
    },
  );
}

async function auditMembership(
  context: BrokerRouteContext,
  request: Parameters<BrokerRouteContext["portalAuthor"]>[0],
  action: string,
): Promise<void> {
  const id = (request.params as { id?: string }).id ?? "unknown";
  await context.store.recordAudit({
    organizationId: context.portalOrganization(request),
    actor: context.portalAuthor(request),
    action: `membership.${action}`,
    targetType: "membership",
    targetId: id,
    outcome: "succeeded",
  });
}
