import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PortalAuthenticator, PortalSession } from "../auth.js";
import { OidcPortalAuth } from "../oidc-auth.js";
import { mutationOriginAllowed } from "../request-security.js";
import { firstHeader } from "../routes/route-utils.js";
import {
  CONSENT_PAGE_HEADERS,
  renderConsentPage,
  renderContinuePage,
  renderErrorPage,
} from "./consent-page.js";
import { OAuthProtocolError, type McpOAuthService } from "./oauth-service.js";
import { MCP_SCOPES } from "./scopes.js";

/**
 * The broker's OAuth authorization server for MCP clients. Keycloak remains
 * the only place members sign in; these endpoints issue broker-owned,
 * scope-limited tokens bound to the `/mcp` resource.
 *
 * Request logging is lowered to warnings on these routes so authorization
 * query strings, codes, and tokens never reach the access log.
 */
export async function registerMcpOAuthRoutes(
  app: FastifyInstance,
  input: { service: McpOAuthService; portalAuth: PortalAuthenticator },
): Promise<void> {
  const { service, portalAuth } = input;
  const { issuer, resource } = service.settings;
  const quiet = { logLevel: "warn" as const };

  await app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string", bodyLimit: 16 * 1024 },
      (_request, body, done) => done(null, formFields(String(body))),
    );

    scope.get("/.well-known/oauth-authorization-server", async (_request, reply) => {
      reply.header("cache-control", "public, max-age=300");
      return {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [...MCP_SCOPES],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      };
    });

    const protectedResource = async (_request: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "public, max-age=300");
      return {
        resource,
        authorization_servers: [issuer],
        scopes_supported: [...MCP_SCOPES],
        bearer_methods_supported: ["header"],
        resource_name: "Faultline",
      };
    };
    scope.get("/.well-known/oauth-protected-resource", protectedResource);
    scope.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

    scope.get("/oauth/authorize", quiet, async (request, reply) => {
      const outcome = await service.beginAuthorization(request.query as Record<string, unknown>);
      if (outcome.kind === "page-error") return htmlPage(reply, 400, renderErrorPage(outcome.message));
      if (outcome.kind === "redirect") return reply.redirect(outcome.location);
      return reply.redirect(`/oauth/consent?request=${encodeURIComponent(outcome.requestToken)}`);
    });

    scope.get("/oauth/consent", quiet, async (request, reply) => {
      const query = request.query as { request?: unknown; step?: unknown };
      const requestToken = typeof query.request === "string" ? query.request : "";
      const pending = await service.pendingAuthorization(requestToken);
      if (!pending) {
        return htmlPage(reply, 400, renderErrorPage("This authorization request has expired or was already used."));
      }
      const client = {
        clientName: pending.record.document.clientName,
        clientHost: pending.clientHost,
        redirectHost: new URL(pending.record.document.redirectUri).host,
      };
      const session = await browserSession(portalAuth, request, reply);
      if (!session) {
        const signInAvailable = portalAuth instanceof OidcPortalAuth;
        if (signInAvailable && query.step === "review") {
          const returnTo = `/oauth/consent?request=${encodeURIComponent(requestToken)}&step=signed-in`;
          return reply.redirect(`/api/auth/oidc/start?returnTo=${encodeURIComponent(returnTo)}`);
        }
        return htmlPage(reply, 200, renderContinuePage({ client, requestToken, signInAvailable }));
      }
      return htmlPage(reply, 200, renderConsentPage({
        client,
        requestToken,
        scopes: pending.record.document.scopes,
        member: session,
      }));
    });

    scope.post("/oauth/consent", quiet, async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const decision = body.decision === "approve" || body.decision === "deny" ? body.decision : undefined;
      if (!mutationOriginAllowed({
        origin: firstHeader(request.headers.origin),
        host: firstHeader(request.headers.host),
        forwardedHost: firstHeader(request.headers["x-forwarded-host"]),
        forwardedProtocol: firstHeader(request.headers["x-forwarded-proto"]),
        publicUrl: service.settings.configuredOrigin ? issuer : undefined,
      }) || typeof body.request !== "string" || !decision) {
        return htmlPage(reply, 400, renderErrorPage("This consent submission is not valid."));
      }
      const session = await browserSession(portalAuth, request, reply);
      if (!session) {
        return htmlPage(reply, 401, renderErrorPage("Your Faultline session ended. Return to the app and connect again."));
      }
      try {
        return reply.redirect(await service.decide(body.request, session, decision), 303);
      } catch (error) {
        return htmlPage(reply, 400, renderErrorPage(error instanceof OAuthProtocolError
          ? error.description
          : "The authorization could not be completed."));
      }
    });

    scope.get("/oauth/error", quiet, async (_request, reply) =>
      htmlPage(reply, 400, renderErrorPage("The authorization could not be completed.")));

    scope.post("/oauth/token", quiet, async (request, reply) => {
      reply.header("cache-control", "no-store").header("pragma", "no-cache");
      const body = (request.body ?? {}) as Record<string, unknown>;
      try {
        if (body.client_secret !== undefined || request.headers.authorization) {
          throw new OAuthProtocolError(401, "invalid_client", "Only public clients without credentials are supported.");
        }
        if (body.grant_type === "authorization_code") return await service.exchangeCode(body);
        if (body.grant_type === "refresh_token") return await service.refresh(body);
        throw new OAuthProtocolError(400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
      } catch (error) {
        return oauthError(reply, error);
      }
    });

    scope.post("/oauth/revoke", quiet, async (request, reply) => {
      reply.header("cache-control", "no-store");
      try {
        await service.revokeToken((request.body ?? {}) as Record<string, unknown>);
      } catch (error) {
        request.log.warn({ errorType: error instanceof Error ? error.name : typeof error }, "MCP token revocation failed");
        return reply.code(503).send({ error: "temporarily_unavailable" });
      }
      return reply.code(200).send({});
    });
  });
}

async function browserSession(
  portalAuth: PortalAuthenticator,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<PortalSession | undefined> {
  const session = portalAuth instanceof OidcPortalAuth
    ? await portalAuth.authenticateBrowser(request, reply)
    : await portalAuth.authenticate(request);
  return session?.permissionCeiling ? undefined : session;
}

function htmlPage(reply: FastifyReply, status: number, html: string) {
  return reply.code(status).headers(CONSENT_PAGE_HEADERS).send(html);
}

function oauthError(reply: FastifyReply, error: unknown) {
  if (error instanceof OAuthProtocolError) {
    return reply.code(error.status).send({ error: error.error, error_description: error.description });
  }
  reply.log.warn({ errorType: error instanceof Error ? error.name : typeof error }, "MCP token request failed");
  return reply.code(500).send({ error: "server_error", error_description: "The token request could not be completed." });
}

/** Form fields; a repeated field becomes an array so it can be rejected. */
function formFields(body: string): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  for (const [name, value] of new URLSearchParams(body)) {
    const existing = fields[name];
    fields[name] = existing === undefined ? value : ([] as string[]).concat(existing, value);
  }
  return fields;
}
