import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ObservedError, PortalRole, TenantMembership } from "@faultline/contracts";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { PortalAuthenticator, PortalSession } from "../auth.js";
import { LocalArtifactStorage } from "../artifact-storage.js";
import type { OidcPortalAuth } from "../oidc-auth.js";
import { ClientMetadataResolver, type FetchedDocument } from "../oauth/client-metadata.js";
import { OidcMcpIdentityProvider } from "../oauth/member-identity.js";
import { MemoryMcpOAuthStore } from "../oauth/oauth-store.js";
import { createPortalGuards, installMutationReceiptCompletion } from "../portal-guards.js";
import { registerObservabilityRoutes } from "../routes/observability-routes.js";
import type { BrokerRouteContext } from "../routes/route-context.js";
import { registerWorkRoutes } from "../routes/work-routes.js";
import { BrokerStore } from "../store.js";
import { decoratePortalAuthWithMcpPrincipals, McpPrincipalHandles } from "./principal.js";
import { registerMcpServer } from "./register.js";

/**
 * Test harness for the MCP server: a real broker store and the real portal
 * guards and `/api` routes behind them, an in-memory OAuth store, a scripted
 * client metadata host, and a controllable clock and identity provider.
 */
export const TEST_ORIGIN = "https://faultline.test";
export const TEST_CLIENT_ID = "https://client.example/oauth/client.json";
export const TEST_REDIRECT_URI = "https://client.example/connector/oauth/callback";
export const TEST_RESOURCE = `${TEST_ORIGIN}/mcp`;

export interface HarnessMember {
  membership: TenantMembership;
  cookie: string;
}

export async function createMcpHarness() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-mcp-"));
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  const artifactStorage = new LocalArtifactStorage(join(directory, "artifacts"));
  const app = Fastify({ logger: false });
  const clock = { now: new Date("2026-10-02T12:00:00.000Z") };
  const sessions = new Map<string, PortalSession>();
  const requestSessions = new WeakMap<FastifyRequest, PortalSession>();
  const cookieSession = (request: FastifyRequest) => {
    const token = /(?:^|;\s*)faultline_session=([^;]+)/.exec(request.headers.cookie ?? "")?.[1];
    const session = token ? sessions.get(token) : undefined;
    if (session) requestSessions.set(request, session);
    return session;
  };
  const portalAuth: PortalAuthenticator = {
    mode: "local",
    configured: async () => true,
    authenticate: async (request) => cookieSession(request),
    revalidate: async (request) => cookieSession(request),
    session: (request) => requestSessions.get(request),
    logout: async () => undefined,
    setCookie: () => undefined,
    clearCookie: () => undefined,
    requirePortal: async (request: FastifyRequest, reply: FastifyReply) => {
      if (!cookieSession(request)) return reply.code(401).send({ error: "Authentication required" });
    },
  };
  const principals = new McpPrincipalHandles();
  decoratePortalAuthWithMcpPrincipals(portalAuth, principals);
  const mutationContexts = new WeakMap<FastifyRequest, { organizationId: string; key: string }>();
  const portalAuthor = (request: FastifyRequest) => portalAuth.session(request)?.userId ?? "portal:unknown";
  const portalOrganization = (request: FastifyRequest) => portalAuth.session(request)?.organizationId ?? "org_local";
  const guards = createPortalGuards({ portalAuth, store, mutationContexts, portalAuthor, portalOrganization });
  installMutationReceiptCompletion(app, store, mutationContexts);
  registerWorkRoutes({
    app,
    store,
    portalAuth,
    tenantLimits: { pendingCommands: 100, openInvestigations: 100, artifacts: 100, pendingTriage: 100 },
    compatibilityMode: false,
    compatibilityMonitorAgentId: "mon_test",
    broadcast: () => undefined,
    authenticatedDeveloper: async () => undefined,
    requirePortalPermission: guards.requirePortalPermission,
    requirePortalMutation: guards.requirePortalMutation,
    requireCompatibilityInternal: async (_request: FastifyRequest, reply: FastifyReply) => reply.code(404).send(),
    portalAuthor,
    portalOrganization,
    safeError: (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback,
    aggregateHealth: async () => ({ overall: "healthy" }),
    internalFetch: async () => new Response(null, { status: 503 }),
    repositoryCatalogForPortal: async () => ({}),
    artifactStorage,
  } as unknown as BrokerRouteContext);
  registerObservabilityRoutes({
    app,
    store,
    requireInternal: async (_request: FastifyRequest, reply: FastifyReply) => reply.code(404).send(),
    requirePortalPermission: guards.requirePortalPermission,
    portalOrganization,
  });

  const clientDocuments = new Map<string, Record<string, unknown>>([[TEST_CLIENT_ID, {
    client_id: TEST_CLIENT_ID,
    client_name: "Test Assistant",
    redirect_uris: [TEST_REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }]]);
  const metadataFetches: string[] = [];
  const clients = new ClientMetadataResolver({
    now: () => clock.now.getTime(),
    fetcher: async (url): Promise<FetchedDocument> => {
      metadataFetches.push(url.href);
      const document = clientDocuments.get(url.href);
      return document
        ? { status: 200, contentType: "application/json", body: JSON.stringify(document) }
        : { status: 404, body: "" };
    },
  });
  const upstream = {
    links: [] as string[],
    refreshes: 0,
    refreshOutcome: "ok" as "ok" | "revoked" | "unavailable",
  };
  const identity = new OidcMcpIdentityProvider(store, {
    upstreamLinkAuthorizationUrl: async (linkId: string) => {
      upstream.links.push(linkId);
      return `https://idp.test/authorize?link=${encodeURIComponent(linkId)}`;
    },
    refreshDelegatedIdentity: async (sealed: string, organizationId: string, membershipId: string) => {
      upstream.refreshes += 1;
      if (upstream.refreshOutcome === "unavailable") throw new TypeError("fetch failed");
      if (upstream.refreshOutcome === "revoked") throw Object.assign(new Error("refused"), { error: "invalid_grant" });
      const membership = (await store.listTenantMemberships(organizationId))
        .find((candidate) => candidate.membershipId === membershipId && candidate.status === "active");
      return membership ? { membership, protectedRefreshToken: `${sealed}+` } : undefined;
    },
  } as unknown as OidcPortalAuth);
  const oauthStore = new MemoryMcpOAuthStore();
  const mcpServer = await registerMcpServer({
    app,
    store,
    portalAuth,
    principals,
    requirePortalPermission: guards.requirePortalPermission,
    requirePortalMutation: guards.requirePortalMutation,
    portalOrganization,
    publicUrl: TEST_ORIGIN,
    brokerPort: 9681,
    oauthStore,
    identity,
    clients,
    now: () => clock.now,
  });
  await app.ready();

  async function member(organizationId: string, subject: string, roles: PortalRole[]): Promise<HarnessMember> {
    const membership = await store.establishTenantMembership({
      organizationId,
      issuer: "https://idp.test",
      subject,
      displayName: `Member ${subject}`,
      providerRoles: roles,
    });
    const cookie = `fps_test_${randomBytes(16).toString("hex")}`;
    sessions.set(cookie, {
      userId: `oidc:${membership.membershipId}`,
      displayName: membership.displayName,
      organizationId,
      roles: membership.roles,
      authMethod: "oidc",
      expiresAt: Date.now() + 3_600_000,
    });
    return { membership, cookie: `faultline_session=${cookie}` };
  }

  function authorizeQuery(overrides: Record<string, string | undefined> = {}, verifier = pkceVerifier()) {
    const query: Record<string, string | undefined> = {
      response_type: "code",
      client_id: TEST_CLIENT_ID,
      redirect_uri: TEST_REDIRECT_URI,
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
      state: "client-state-1",
      scope: "faultline.read faultline.write",
      resource: TEST_RESOURCE,
      ...overrides,
    };
    const search = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value !== undefined) search.set(name, value);
    return { url: `/oauth/authorize?${search}`, verifier };
  }

  /** Runs the browser half of the flow and returns the client's callback URL. */
  async function approve(who: HarnessMember, overrides: Record<string, string | undefined> = {}) {
    const { url, verifier } = authorizeQuery(overrides);
    const authorize = await app.inject({ method: "GET", url });
    if (authorize.statusCode !== 302) throw new Error(`authorize ${authorize.statusCode}: ${authorize.body}`);
    const consentUrl = new URL(authorize.headers.location!, TEST_ORIGIN);
    const requestToken = consentUrl.searchParams.get("request")!;
    const decision = await app.inject({
      method: "POST",
      url: "/oauth/consent",
      headers: { cookie: who.cookie, origin: TEST_ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ request: requestToken, decision: "approve" }).toString(),
    });
    if (decision.statusCode !== 303) throw new Error(`consent ${decision.statusCode}: ${decision.body}`);
    const linkId = new URL(decision.headers.location!).searchParams.get("link")!;
    const callback = await mcpServer.service.completeUpstreamLink({
      linkId,
      member: {
        userId: `oidc:${who.membership.membershipId}`,
        membershipId: who.membership.membershipId,
        organizationId: who.membership.organizationId,
        displayName: who.membership.displayName,
        roles: who.membership.roles,
      },
      protectedUpstreamToken: "sealed-upstream-token",
    });
    return { callback: new URL(callback), verifier, requestToken };
  }

  async function token(body: Record<string, string>) {
    return app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(body).toString(),
    });
  }

  /** Completes authorization and the code exchange; returns the token response. */
  async function connect(who: HarnessMember, overrides: Record<string, string | undefined> = {}) {
    const { callback, verifier } = await approve(who, overrides);
    const response = await token({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      code_verifier: verifier,
      client_id: TEST_CLIENT_ID,
      redirect_uri: TEST_REDIRECT_URI,
      resource: TEST_RESOURCE,
    });
    if (response.statusCode !== 200) throw new Error(`token ${response.statusCode}: ${response.body}`);
    return response.json<{ access_token: string; refresh_token: string; scope: string; expires_in: number }>();
  }

  let rpcId = 0;
  async function rpc(accessToken: string, method: string, params: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      payload: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    });
  }

  async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}) {
    const response = await rpc(accessToken, "tools/call", { name, arguments: args });
    const result = response.json<{ result: { content: Array<{ type: string; text?: string }>; isError?: boolean; _meta?: Record<string, unknown> } }>().result;
    const text = result.content.find((item) => item.type === "text")?.text;
    return { ...result, body: text ? JSON.parse(text) as Record<string, any> : undefined };
  }

  async function incident(organizationId: string, overrides: Partial<ObservedError> = {}) {
    return (await store.recordError({
      organizationId,
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "error",
      message: `Settlement timed out ${randomBytes(4).toString("hex")}`,
      occurredAt: "2026-10-02T11:00:00.000Z",
      repository: { slug: "acme/payments" },
      attributes: {},
      ...overrides,
    })).incident;
  }

  return {
    app,
    store,
    artifactStorage,
    clock,
    principals,
    clientDocuments,
    metadataFetches,
    upstream,
    oauthStore,
    service: mcpServer.service,
    member,
    authorizeQuery,
    approve,
    token,
    connect,
    rpc,
    callTool,
    incident,
    async close() {
      await mcpServer.close();
      await app.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export function pkceVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}
