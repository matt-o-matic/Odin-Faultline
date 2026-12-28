import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyRequest } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { decoratePortalAuthWithMcpPrincipals, McpPrincipalHandles } from "../mcp/principal.js";
import { registerMcpServer } from "../mcp/register.js";
import { OidcPortalAuth } from "../oidc-auth.js";
import { OidcTestProvider } from "../oidc-test-provider.js";
import { createPortalGuards } from "../portal-guards.js";
import { registerAuthRoutes } from "../routes/auth-routes.js";
import { BrokerStore } from "../store.js";
import { ClientMetadataResolver } from "./client-metadata.js";
import { MemoryMcpOAuthStore } from "./oauth-store.js";

const provider = new OidcTestProvider();
const origin = "http://127.0.0.1:9680";
const clientId = "https://client.example/oauth/client.json";
const redirectUri = "https://client.example/callback";
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => provider.start());
afterAll(async () => provider.stop());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-mcp-oidc-"));
  const store = new BrokerStore(join(directory, "broker.json"));
  await store.initialize();
  const portalAuth = new OidcPortalAuth(store, {
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    redirectUri: `${origin}/api/auth/oidc/callback`,
    sessionSecret: "faultline-test-session-secret-is-long-enough",
  });
  const principals = new McpPrincipalHandles();
  decoratePortalAuthWithMcpPrincipals(portalAuth, principals);
  const app = Fastify({ logger: false });
  registerAuthRoutes({ app, store, portalAuth });
  const portalAuthor = (request: FastifyRequest) => portalAuth.session(request)?.userId ?? "portal:unknown";
  const portalOrganization = (request: FastifyRequest) => portalAuth.session(request)?.organizationId ?? "org_local";
  const guards = createPortalGuards({ portalAuth, store, mutationContexts: new WeakMap(), portalAuthor, portalOrganization });
  const mcp = await registerMcpServer({
    app,
    store,
    portalAuth,
    principals,
    ...guards,
    portalOrganization,
    publicUrl: origin,
    brokerPort: 9681,
    oauthStore: new MemoryMcpOAuthStore(),
    clients: new ClientMetadataResolver({
      fetcher: async () => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ client_id: clientId, redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
      }),
    }),
  });
  cleanups.push(async () => {
    await mcp.close();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { app };
}

async function signIn(app: Awaited<ReturnType<typeof harness>>["app"]) {
  const start = await app.inject({ method: "GET", url: "/api/auth/oidc/start" });
  const callback = provider.issueAuthorization(start.headers.location!);
  const completed = await app.inject({ method: "GET", url: `/api/auth/oidc/callback?${new URLSearchParams(callback)}` });
  return completed.headers["set-cookie"]!.toString().split(";")[0]!;
}

async function approve(app: Awaited<ReturnType<typeof harness>>["app"], cookie: string, verifier: string) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "s1",
    scope: "faultline.read faultline.write",
    resource: `${origin}/mcp`,
  });
  const authorize = await app.inject({ method: "GET", url: `/oauth/authorize?${query}` });
  const requestToken = new URL(authorize.headers.location!, origin).searchParams.get("request")!;
  const decision = await app.inject({
    method: "POST",
    url: "/oauth/consent",
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ request: requestToken, decision: "approve" }).toString(),
  });
  expect(decision.statusCode).toBe(303);
  expect(decision.headers.location!.startsWith(provider.issuer)).toBe(true);
  return decision.headers.location!;
}

describe("MCP grant upstream link through Keycloak-style OIDC", () => {
  it("gives the grant its own rotating provider credential without touching the portal session", async () => {
    const { app } = await harness();
    const cookie = await signIn(app);
    const verifier = randomBytes(32).toString("base64url");
    const providerUrl = await approve(app, cookie, verifier);
    const linked = await app.inject({
      method: "GET",
      url: `/api/auth/oidc/callback?${new URLSearchParams(provider.issueAuthorization(providerUrl))}`,
    });
    expect(linked.statusCode).toBe(302);
    expect(linked.headers["set-cookie"]).toBeUndefined();
    const callback = new URL(linked.headers.location!);
    expect(callback.origin + callback.pathname).toBe(redirectUri);
    expect(callback.searchParams.get("iss")).toBe(origin);
    const exchange = await app.inject({
      method: "POST",
      url: "/oauth/token",
      payload: { grant_type: "authorization_code", code: callback.searchParams.get("code"), code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri },
    });
    expect(exchange.statusCode).toBe(200);
    const refreshesBefore = provider.refreshRequests;
    const refreshed = await app.inject({
      method: "POST",
      url: "/oauth/token",
      payload: { grant_type: "refresh_token", refresh_token: exchange.json().refresh_token, client_id: clientId },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(provider.refreshRequests).toBe(refreshesBefore + 1);
    const whoami = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${refreshed.json().access_token}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
    });
    expect(JSON.parse(whoami.json().result.content[0].text)).toMatchObject({ organizationId: "org_acme" });
    const session = await app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } });
    expect(session.json()).toMatchObject({ state: "authenticated" });
  });

  it("refuses the grant when a different account completes the provider sign-in", async () => {
    const { app } = await harness();
    const cookie = await signIn(app);
    const providerUrl = await approve(app, cookie, randomBytes(32).toString("base64url"));
    const linked = await app.inject({
      method: "GET",
      url: `/api/auth/oidc/callback?${new URLSearchParams(provider.issueAuthorization(providerUrl, { subject: "someone-else" }))}`,
    });
    const callback = new URL(linked.headers.location!);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("code")).toBeNull();
  });
});
