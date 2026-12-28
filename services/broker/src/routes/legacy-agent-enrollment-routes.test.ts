import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import type { BrokerRouteContext } from "./route-context.js";
import { registerLegacyAgentEnrollmentRoutes } from "./legacy-agent-enrollment-routes.js";

describe("legacy Agent enrollment routes", () => {
  it("does not register one-step enrollment when compatibility is disabled", async () => {
    const app = Fastify();
    const createEnrollmentToken = vi.fn();
    const enrollAgent = vi.fn();
    registerLegacyAgentEnrollmentRoutes(context({
      app,
      compatibilityMode: false,
      createEnrollmentToken,
      enrollAgent,
    }));

    expect((await app.inject({
      method: "POST",
      url: "/api/agents/enrollment-tokens",
      payload: { agentType: "developer" },
    })).statusCode).toBe(404);
    expect((await app.inject({
      method: "POST",
      url: "/api/agent-enrollment",
      payload: {},
    })).statusCode).toBe(404);
    expect(createEnrollmentToken).not.toHaveBeenCalled();
    expect(enrollAgent).not.toHaveBeenCalled();
    await app.close();
  });
});

function context(input: {
  app: ReturnType<typeof Fastify>;
  compatibilityMode: boolean;
  createEnrollmentToken: ReturnType<typeof vi.fn>;
  enrollAgent: ReturnType<typeof vi.fn>;
}): Pick<
  BrokerRouteContext,
  | "app"
  | "store"
  | "compatibilityMode"
  | "requirePortalMutation"
  | "portalAuthor"
  | "portalOrganization"
  | "safeError"
> {
  return {
    app: input.app,
    compatibilityMode: input.compatibilityMode,
    store: {
      createEnrollmentToken: input.createEnrollmentToken,
      enrollAgent: input.enrollAgent,
    } as unknown as BrokerRouteContext["store"],
    requirePortalMutation: () => async () => undefined,
    portalAuthor: () => "portal:test",
    portalOrganization: () => "org_test",
    safeError: (error, fallback) =>
      error instanceof Error ? error.message : fallback,
  };
}
