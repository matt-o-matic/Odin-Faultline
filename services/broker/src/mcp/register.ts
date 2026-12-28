import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PortalPermission } from "@faultline/contracts";
import type { PortalAuthenticator } from "../auth.js";
import { OidcPortalAuth } from "../oidc-auth.js";
import { ClientMetadataResolver } from "../oauth/client-metadata.js";
import {
  LocalMcpIdentityProvider,
  memberFromMembership,
  OidcMcpIdentityProvider,
  type McpIdentityProvider,
} from "../oauth/member-identity.js";
import { registerMcpOAuthRoutes } from "../oauth/oauth-routes.js";
import { mcpOAuthSettings, McpOAuthService } from "../oauth/oauth-service.js";
import { MemoryMcpOAuthStore, type McpOAuthStore } from "../oauth/oauth-store.js";
import { PostgresMcpOAuthStore } from "../oauth/oauth-store-postgres.js";
import { registerConnectedAppsRoutes } from "../routes/connected-apps-routes.js";
import type { BrokerStore } from "../store.js";
import { McpRouteBridge } from "./bridge.js";
import { McpToolRegistry, registerMcpRoute } from "./mcp-server.js";
import type { McpPrincipalHandles } from "./principal.js";
import type { McpToolDefinition } from "./tool-kit.js";
import { incidentTools } from "./tools-incidents.js";
import { intakeTools } from "./tools-intake.js";
import { readTools } from "./tools-read.js";
import { runTools } from "./tools-runs.js";

type PortalPreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

/** The complete tool table. Adding a tool for a new route is one entry. */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  ...readTools,
  ...runTools,
  ...incidentTools,
  ...intakeTools,
];

export interface McpServerOptions {
  app: FastifyInstance;
  store: BrokerStore;
  portalAuth: PortalAuthenticator;
  principals: McpPrincipalHandles;
  requirePortalPermission(...allowed: PortalPermission[]): PortalPreHandler;
  requirePortalMutation(...allowed: PortalPermission[]): PortalPreHandler;
  portalOrganization(request: FastifyRequest): string;
  publicUrl?: string;
  brokerPort: number;
  databaseUrl?: string;
  /** Test seams; production derives these from the broker configuration. */
  oauthStore?: McpOAuthStore;
  identity?: McpIdentityProvider;
  clients?: ClientMetadataResolver;
  now?: () => Date;
}

/**
 * Registers the broker's MCP surface: OAuth metadata and endpoints, the
 * consent page, `/mcp`, and the console's Connected apps routes.
 */
export async function registerMcpServer(options: McpServerOptions) {
  const { app, store, portalAuth } = options;
  const settings = mcpOAuthSettings(options.publicUrl, options.brokerPort);
  const oauthStore = options.oauthStore
    ?? (options.databaseUrl ? new PostgresMcpOAuthStore(options.databaseUrl) : new MemoryMcpOAuthStore());
  await oauthStore.initialize();
  const identity = options.identity ?? (portalAuth instanceof OidcPortalAuth
    ? new OidcMcpIdentityProvider(store, portalAuth)
    : new LocalMcpIdentityProvider(() => portalAuth.configured()));
  const service = new McpOAuthService({
    store: oauthStore,
    settings,
    clients: options.clients ?? new ClientMetadataResolver(),
    identity,
    now: options.now,
    async audit(event) {
      await store.recordAudit({
        organizationId: event.organizationId,
        actor: event.actor,
        action: event.action,
        targetType: "mcp-grant",
        targetId: event.targetId,
        reason: event.reason,
        outcome: event.outcome,
      });
    },
  });
  if (portalAuth instanceof OidcPortalAuth) {
    portalAuth.onUpstreamLink(async (link) => {
      try {
        return await service.completeUpstreamLink({
          linkId: link.linkId,
          member: memberFromMembership(link.membership),
          protectedUpstreamToken: link.protectedRefreshToken,
        });
      } catch {
        return "/oauth/error";
      }
    });
  }
  await registerMcpOAuthRoutes(app, { service, portalAuth });
  const bridge = new McpRouteBridge(app, options.principals, settings.issuer);
  const resourceMetadataUrl = `${settings.issuer}/.well-known/oauth-protected-resource/mcp`;
  const registry = new McpToolRegistry(MCP_TOOLS, bridge, resourceMetadataUrl);
  registerMcpRoute(app, { service, registry, bridge, store, resourceMetadataUrl });
  registerConnectedAppsRoutes({
    app,
    service,
    portalAuth,
    requirePortalPermission: options.requirePortalPermission,
    requirePortalMutation: options.requirePortalMutation,
    portalOrganization: options.portalOrganization,
  });
  const prune = () => void service.prune().catch((error: unknown) => {
    app.log.warn({ errorType: error instanceof Error ? error.name : typeof error }, "MCP OAuth record pruning failed");
  });
  const pruneTimer = setInterval(prune, 60 * 60_000);
  pruneTimer.unref();
  prune();
  return {
    service,
    registry,
    async close() {
      clearInterval(pruneTimer);
      await oauthStore.close();
    },
  };
}
