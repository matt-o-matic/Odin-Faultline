import {
  AuditPageQuerySchema,
} from "@faultline/contracts";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import type { PortalPermission } from "@faultline/contracts";
import { prometheusMetrics } from "../observability.js";
import type { BrokerStore } from "../store.js";

export interface ObservabilityRouteOptions {
  app: FastifyInstance;
  store: BrokerStore;
  requireInternal: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<unknown>;
  requirePortalPermission: (
    ...permissions: PortalPermission[]
  ) => (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  portalOrganization: (request: FastifyRequest) => string;
}

export function registerObservabilityRoutes(
  options: ObservabilityRouteOptions,
): void {
  const {
    app,
    store,
    requireInternal,
    requirePortalPermission,
    portalOrganization,
  } = options;

  app.get("/metrics", { preHandler: requireInternal }, async (_request, reply) => {
    const metrics = await store.metricsSnapshot();
    return reply
      .type("text/plain; version=0.0.4")
      .send(prometheusMetrics(metrics));
  });

  app.get(
    "/api/system/metrics",
    { preHandler: requirePortalPermission("operations:observe") },
    async (request) => store.metricsSnapshot(portalOrganization(request)),
  );

  app.get(
    "/api/incidents/:id/activity",
    { preHandler: [requirePortalPermission("audit:view"), requirePortalPermission("incidents:view")] },
    async (request, reply) => {
      const incidentId = (request.params as { id: string }).id;
      const query = AuditPageQuerySchema.safeParse({
        ...(request.query as Record<string, unknown>), incidentId,
      });
      if (!query.success) return reply.code(400).send({ error: "Invalid incident activity query" });
      const organizationId = portalOrganization(request);
      const incident = await store.getIncident(incidentId, organizationId);
      if (!incident) return reply.code(404).send({ error: "Incident not found" });
      return store.listAuditPage(organizationId, query.data);
    },
  );

  app.get(
    "/api/system/audit",
    { preHandler: requirePortalPermission("operations:observe") },
    async (request, reply) => {
      const query = AuditPageQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({
          error: "Invalid audit query",
          issues: query.error.issues,
        });
      }
      return store.listAuditPage(portalOrganization(request), query.data);
    },
  );
}
