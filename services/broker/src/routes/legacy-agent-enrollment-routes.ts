import {
  AgentTypeSchema,
  EnrollmentRequestSchema,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";

type LegacyEnrollmentRouteContext = Pick<
  BrokerRouteContext,
  | "app"
  | "store"
  | "compatibilityMode"
  | "requirePortalMutation"
  | "portalAuthor"
  | "portalOrganization"
  | "safeError"
>;

export function registerLegacyAgentEnrollmentRoutes(
  context: LegacyEnrollmentRouteContext,
): void {
  if (!context.compatibilityMode) return;
  const {
    app,
    store,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    safeError,
  } = context;

  app.post(
    "/api/agents/enrollment-tokens",
    { preHandler: requirePortalMutation("agents:manage") },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        agentType?: unknown;
        lifetimeMinutes?: unknown;
      };
      const agentType = AgentTypeSchema.safeParse(body.agentType);
      const lifetimeMinutes = Number(body.lifetimeMinutes ?? 10);
      if (
        !agentType.success
        || !Number.isInteger(lifetimeMinutes)
        || lifetimeMinutes < 1
        || lifetimeMinutes > 60
      ) {
        return reply.code(400).send({
          error:
            "agentType and a lifetime from 1 to 60 minutes are required",
        });
      }
      return reply.code(201).send(await store.createEnrollmentToken({
        organizationId: portalOrganization(request),
        agentType: agentType.data,
        lifetimeMinutes,
        actor: portalAuthor(request),
      }));
    },
  );

  app.post("/api/agent-enrollment", async (request, reply) => {
    const parsed = EnrollmentRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid enrollment request",
        issues: parsed.error.issues,
      });
    }
    try {
      return reply.code(201).send({
        agent: await store.enrollAgent(parsed.data),
      });
    } catch (error) {
      return reply.code(401).send({
        error: safeError(error, "Agent enrollment failed"),
      });
    }
  });
}
