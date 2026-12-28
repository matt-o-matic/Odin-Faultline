import { afterEach, describe, expect, it } from "vitest";
import {
  createMcpHarness,
  TEST_CLIENT_ID,
  TEST_ORIGIN,
  TEST_REDIRECT_URI,
  TEST_RESOURCE,
} from "../mcp/mcp-test-harness.js";

const sameOrigin = { origin: TEST_ORIGIN, host: "faultline.test", "x-forwarded-proto": "https" };
const harnesses: Array<Awaited<ReturnType<typeof createMcpHarness>>> = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

async function harness() {
  const created = await createMcpHarness();
  harnesses.push(created);
  return created;
}

describe("MCP OAuth authorization server", () => {
  it("publishes metadata that advertises only what it implements", async () => {
    const { app } = await harness();
    const server = (await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" })).json();
    expect(server).toEqual({
      issuer: TEST_ORIGIN,
      authorization_endpoint: `${TEST_ORIGIN}/oauth/authorize`,
      token_endpoint: `${TEST_ORIGIN}/oauth/token`,
      revocation_endpoint: `${TEST_ORIGIN}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["faultline.read", "faultline.write"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(server).not.toHaveProperty("registration_endpoint");
    for (const url of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect((await app.inject({ method: "GET", url })).json()).toEqual({
        resource: TEST_RESOURCE,
        authorization_servers: [TEST_ORIGIN],
        scopes_supported: ["faultline.read", "faultline.write"],
        bearer_methods_supported: ["header"],
        resource_name: "Faultline",
      });
    }
    const unauthenticated = await app.inject({ method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers["www-authenticate"])
      .toBe(`Bearer resource_metadata="${TEST_ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const badToken = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: "Bearer fmcp_at_unknown" },
      payload: { jsonrpc: "2.0", id: 1, method: "ping" },
    });
    expect(badToken.headers["www-authenticate"]).toContain('error="invalid_token"');
  });

  it("validates client metadata documents before trusting a redirect", async () => {
    const { app, authorizeQuery, clientDocuments } = await harness();
    const page = async (overrides: Record<string, string | undefined>) => {
      const response = await app.inject({ method: "GET", url: authorizeQuery(overrides).url });
      return { status: response.statusCode, location: response.headers.location, body: response.body };
    };
    for (const clientId of [
      "http://client.example/oauth/client.json",
      "https://client.example/",
      "https://client.example/oauth/client.json?x=1",
      "https://user@client.example/oauth/client.json",
    ]) {
      expect(await page({ client_id: clientId })).toMatchObject({ status: 400, location: undefined });
    }
    const mismatchedUrl = "https://client.example/oauth/mismatch.json";
    clientDocuments.set(mismatchedUrl, { ...clientDocuments.get(TEST_CLIENT_ID), client_id: TEST_CLIENT_ID });
    const mismatch = await page({ client_id: mismatchedUrl });
    expect(mismatch).toMatchObject({ status: 400, location: undefined });
    expect(mismatch.body).toContain("client_id must equal its URL");
    const confidentialUrl = "https://client.example/oauth/confidential.json";
    clientDocuments.set(confidentialUrl, {
      ...clientDocuments.get(TEST_CLIENT_ID),
      client_id: confidentialUrl,
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect((await page({ client_id: confidentialUrl })).body).toContain("token_endpoint_auth_method");
    const inexact = await page({ redirect_uri: `${TEST_REDIRECT_URI}/extra` });
    expect(inexact).toMatchObject({ status: 400, location: undefined });
    expect(inexact.body).toContain("not registered");
    expect(inexact.body).not.toContain("/extra");
  });

  it("requires S256 PKCE and the exact resource, and tolerates optional parameters", async () => {
    const { app, authorizeQuery } = await harness();
    const redirectError = async (overrides: Record<string, string | undefined>) => {
      const response = await app.inject({ method: "GET", url: authorizeQuery(overrides).url });
      expect(response.statusCode).toBe(302);
      const location = new URL(response.headers.location!);
      expect(location.origin + location.pathname).toBe(TEST_REDIRECT_URI);
      expect(location.searchParams.get("state")).toBe("client-state-1");
      expect(location.searchParams.get("iss")).toBe(TEST_ORIGIN);
      return location.searchParams.get("error");
    };
    expect(await redirectError({ code_challenge_method: "plain" })).toBe("invalid_request");
    expect(await redirectError({ code_challenge_method: undefined })).toBe("invalid_request");
    expect(await redirectError({ resource: `${TEST_ORIGIN}/mcp/` })).toBe("invalid_target");
    expect(await redirectError({ resource: undefined })).toBe("invalid_target");
    expect(await redirectError({ scope: "faultline.read faultline.admin" })).toBe("invalid_scope");
    expect(await redirectError({ response_type: "token" })).toBe("unsupported_response_type");

    const tolerated = await app.inject({
      method: "GET",
      url: authorizeQuery({ ui_locales: "en-US", prompt: "consent", login_hint: "matt", unknown_extension: "x" }).url,
    });
    expect(tolerated.statusCode).toBe(302);
    expect(tolerated.headers.location).toMatch(/^\/oauth\/consent\?request=fmcp_rq_/);
  });

  it("creates nothing until consent, and continues same-site without the cross-site cookie", async () => {
    const { app, authorizeQuery, member, oauthStore } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const authorize = await app.inject({ method: "GET", url: authorizeQuery().url });
    const consentPath = authorize.headers.location!;
    const crossSite = await app.inject({ method: "GET", url: consentPath });
    expect(crossSite.statusCode).toBe(200);
    expect(crossSite.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(crossSite.body).toContain("Continue");
    expect(crossSite.body).toContain("client.example");
    expect(crossSite.body).toContain('name="step" value="review"');
    const review = await app.inject({ method: "GET", url: `${consentPath}&step=review`, headers: { cookie: matt.cookie } });
    expect(review.statusCode).toBe(200);
    expect(review.body).toContain("Allow access to Faultline?");
    expect(review.body).toContain("faultline.write");
    expect(review.body).toContain("Test Assistant");
    expect(await oauthStore.list("grant", "org_alpha")).toEqual([]);

    const forged = await app.inject({
      method: "POST",
      url: "/oauth/consent",
      headers: { cookie: matt.cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ request: new URL(consentPath, TEST_ORIGIN).searchParams.get("request")!, decision: "approve" }).toString(),
    });
    expect(forged.statusCode).toBe(400);
    expect(await oauthStore.list("grant", "org_alpha")).toEqual([]);
  });

  it("issues single-use, short-lived codes bound to the client, redirect, and verifier", async () => {
    const { approve, token, member, clock, callTool, rpc } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const first = await approve(matt);
    expect(first.callback.searchParams.get("state")).toBe("client-state-1");
    expect(first.callback.searchParams.get("iss")).toBe(TEST_ORIGIN);
    const code = first.callback.searchParams.get("code")!;
    const exchange = (overrides: Record<string, string> = {}) => token({
      grant_type: "authorization_code",
      code,
      code_verifier: first.verifier,
      client_id: TEST_CLIENT_ID,
      redirect_uri: TEST_REDIRECT_URI,
      ...overrides,
    });
    expect((await exchange({ code_verifier: "x".repeat(43) })).json().error).toBe("invalid_grant");
    expect((await exchange({ redirect_uri: `${TEST_REDIRECT_URI}2` })).json().error).toBe("invalid_grant");
    expect((await exchange({ resource: "https://other.example/mcp" })).json().error).toBe("invalid_target");
    const issued = await exchange();
    expect(issued.statusCode).toBe(200);
    expect(issued.headers["cache-control"]).toBe("no-store");
    const tokens = issued.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "faultline.read faultline.write" });
    expect((await callTool(tokens.access_token, "whoami")).body?.userId).toBe(`oidc:${matt.membership.membershipId}`);
    // Replaying a used code revokes everything issued from it.
    expect((await exchange()).json().error).toBe("invalid_grant");
    expect((await rpc(tokens.access_token, "ping")).statusCode).toBe(401);

    const second = await approve(matt);
    clock.now = new Date(clock.now.getTime() + 61_000);
    const expired = await token({
      grant_type: "authorization_code",
      code: second.callback.searchParams.get("code")!,
      code_verifier: second.verifier,
      client_id: TEST_CLIENT_ID,
      redirect_uri: TEST_REDIRECT_URI,
    });
    expect(expired.json().error).toBe("invalid_grant");
  });

  it("rotates refresh tokens, revalidates upstream, and revokes the grant on replay", async () => {
    const { connect, token, member, rpc, upstream } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const first = await connect(matt);
    const refresh = (refreshToken: string) => token({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: TEST_CLIENT_ID,
    });
    const rotated = await refresh(first.refresh_token);
    expect(rotated.statusCode).toBe(200);
    expect(upstream.refreshes).toBe(1);
    const second = rotated.json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await rpc(second.access_token, "ping")).statusCode).toBe(200);
    expect((await refresh(first.refresh_token)).json().error).toBe("invalid_grant");
    expect((await rpc(second.access_token, "ping")).statusCode).toBe(401);
    expect((await refresh(second.refresh_token)).json().error).toBe("invalid_grant");
  });

  it("keeps the grant through an identity provider outage and revokes it when the provider refuses", async () => {
    const { connect, token, member, rpc, upstream } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const tokens = await connect(matt);
    upstream.refreshOutcome = "unavailable";
    const outage = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: TEST_CLIENT_ID });
    expect(outage.statusCode).toBe(503);
    expect((await rpc(tokens.access_token, "ping")).statusCode).toBe(200);
    upstream.refreshOutcome = "revoked";
    const refused = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: TEST_CLIENT_ID });
    expect(refused.json().error).toBe("invalid_grant");
    expect((await rpc(tokens.access_token, "ping")).statusCode).toBe(401);
  });

  it("revokes through the revocation endpoint and from Connected apps", async () => {
    const { app, connect, member, rpc } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    const viewer = await member("org_alpha", "vera", ["viewer"]);
    const first = await connect(matt);
    const revoke = await app.inject({
      method: "POST",
      url: "/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ token: first.refresh_token, client_id: TEST_CLIENT_ID }).toString(),
    });
    expect(revoke.statusCode).toBe(200);
    expect((await rpc(first.access_token, "ping")).statusCode).toBe(401);

    const second = await connect(matt);
    const listed = await app.inject({ method: "GET", url: "/api/connected-apps", headers: { cookie: matt.cookie } });
    const active = listed.json().grants.find((grant: { status: string }) => grant.status === "active");
    expect(active).toMatchObject({ clientHost: "client.example", clientName: "Test Assistant", scopes: ["faultline.read", "faultline.write"] });
    const otherMember = await app.inject({
      method: "POST",
      url: `/api/connected-apps/${active.grantId}/revoke`,
      headers: { cookie: viewer.cookie, ...sameOrigin, "idempotency-key": "revoke-other-1" },
    });
    expect(otherMember.statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/connected-apps", headers: { cookie: viewer.cookie } })).json().grants).toEqual([]);
    const own = await app.inject({
      method: "POST",
      url: `/api/connected-apps/${active.grantId}/revoke`,
      headers: { cookie: matt.cookie, ...sameOrigin, "idempotency-key": "revoke-own-1" },
    });
    expect(own.json()).toEqual({ revoked: true });
    expect((await rpc(second.access_token, "ping")).statusCode).toBe(401);
  });

  it("ends access when the membership is disabled or its roles change", async () => {
    const { connect, member, rpc, store } = await harness();
    const matt = await member("org_alpha", "matt", ["tenant-admin"]);
    await member("org_alpha", "backup-admin", ["tenant-admin"]);
    const tokens = await connect(matt);
    expect((await rpc(tokens.access_token, "ping")).statusCode).toBe(200);
    await store.setTenantMembershipRoles("org_alpha", matt.membership.membershipId, ["operator"], "test");
    expect((await rpc(tokens.access_token, "ping")).statusCode).toBe(401);

    const operator = await member("org_alpha", "olga", ["operator"]);
    const operatorTokens = await connect(operator);
    await store.disableTenantMembership("org_alpha", operator.membership.membershipId, "test");
    expect((await rpc(operatorTokens.access_token, "ping")).statusCode).toBe(401);
  });
});
