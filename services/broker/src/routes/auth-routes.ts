import type { FastifyInstance } from "fastify";
import {
  PortalAuth,
  type PortalAuthenticator,
} from "../auth.js";
import { OidcPortalAuth } from "../oidc-auth.js";
import type { BrokerStore } from "../store.js";

export interface AuthRouteContext {
  app: FastifyInstance;
  store: BrokerStore;
  portalAuth: PortalAuthenticator;
  localPortalAuth?: PortalAuth;
}

export function registerAuthRoutes(context: AuthRouteContext): void {
  const {
    app,
    store,
    portalAuth,
    localPortalAuth,
  } = context;

  app.get("/api/auth/session", async (request, reply) => {
    if (!(await portalAuth.configured())) return { state: "setup" };
    const session = portalAuth instanceof OidcPortalAuth
      ? await portalAuth.authenticateBrowser(request, reply)
      : await portalAuth.authenticate(request);
    // An anonymous browser is an expected authentication state. Protected
    // resources still return 401 through requirePortal.
    if (!session) return { state: "login", method: portalAuth.mode };
    return {
      state: "authenticated",
      method: portalAuth.mode,
      user: {
        displayName: session.displayName,
        organizationId: session.organizationId,
        roles: session.roles,
      },
    };
  });

  app.get("/api/mobile/auth/config", async (_request, reply) => {
    if (!(portalAuth instanceof OidcPortalAuth)) {
      return reply.code(503).send({
        error: "Mobile sign-in requires broker OIDC configuration",
      });
    }
    return portalAuth.mobileConfiguration();
  });

  if (portalAuth.mode === "local" && localPortalAuth) {
    app.post("/api/auth/setup", async (request, reply) => {
      const { displayName, password } = (request.body ?? {}) as {
        displayName?: string;
        password?: string;
      };
      try {
        const result = await localPortalAuth.setup(
          displayName ?? "",
          password ?? "",
        );
        portalAuth.setCookie(reply, result.token);
        await store.recordAudit({
          organizationId: result.session.organizationId,
          actor: result.session.userId,
          action: "authentication.setup",
          targetType: "session",
          targetId: result.session.userId,
          outcome: "succeeded",
        });
        return reply.code(201).send({
          state: "authenticated",
          method: portalAuth.mode,
          user: { displayName: result.displayName },
        });
      } catch (error) {
        return reply.code(400).send({
          error: error instanceof Error
            ? error.message
            : "Unable to configure authentication",
        });
      }
    });

    app.post("/api/auth/login", async (request, reply) => {
      const { password } = (request.body ?? {}) as {
        password?: string;
      };
      const result = await localPortalAuth.login(password ?? "");
      if (!result) {
        return reply.code(401).send({ error: "Incorrect password" });
      }
      portalAuth.setCookie(reply, result.token);
      await store.recordAudit({
        organizationId: result.session.organizationId,
        actor: result.session.userId,
        action: "authentication.login",
        targetType: "session",
        targetId: result.session.userId,
        outcome: "succeeded",
      });
      return {
        state: "authenticated",
        method: portalAuth.mode,
        user: { displayName: result.displayName },
      };
    });
  }

  app.get("/api/auth/oidc/start", async (request, reply) => {
    if (!(portalAuth instanceof OidcPortalAuth)) {
      return reply.code(404).send({
        error: "OIDC authentication is not configured",
      });
    }
    const { returnTo } = request.query as { returnTo?: string };
    try {
      return reply.redirect(
        await portalAuth.authorizationUrl(returnTo),
      );
    } catch (error) {
      app.log.warn({
        errorType: error instanceof Error
          ? error.name
          : "UnknownError",
      }, "OIDC authorization could not start");
      return reply.code(503).send({
        error: "Identity provider is unavailable",
      });
    }
  });

  app.get("/api/auth/oidc/callback", async (request, reply) => {
    if (!(portalAuth instanceof OidcPortalAuth)) {
      return reply.code(404).send({
        error: "OIDC authentication is not configured",
      });
    }
    try {
      const result = await portalAuth.completeAuthorization(
        request.query as Record<string, unknown>,
      );
      // A provider login that linked a delegated MCP grant continues that
      // authorization flow; it starts no portal session.
      if ("redirectTo" in result) return reply.redirect(result.redirectTo);
      portalAuth.setCookie(
        reply,
        result.token,
        result.maxAgeSeconds,
      );
      await store.recordAudit({
        organizationId: result.session.organizationId,
        actor: result.session.userId,
        action: "authentication.login",
        targetType: "session",
        targetId: result.session.userId,
        outcome: "succeeded",
      });
      return reply.redirect(result.returnTo);
    } catch (error) {
      // Provider callback values can contain credentials or authorization
      // codes. Record only the error class, never the provider's message.
      app.log.warn(
        {
          errorType: error instanceof Error
            ? error.name
            : "UnknownError",
        },
        "OIDC authentication failed",
      );
      return reply.code(401).send({
        error: "Identity provider authentication failed",
      });
    }
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const session = await portalAuth.authenticate(request);
    if (session) {
      await store.recordAudit({
        organizationId: session.organizationId,
        actor: session.userId,
        action: "authentication.logout",
        targetType: "session",
        targetId: session.userId,
        outcome: "succeeded",
      });
    }
    await portalAuth.logout(request);
    portalAuth.clearCookie(reply);
    return reply.code(204).send();
  });
}
