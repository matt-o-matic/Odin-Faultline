import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
} from "jose";

export interface IdentityOverrides {
  issuer?: string;
  audience?: string;
  subject?: string | null;
  nonce?: string;
  organizationId?: string | null;
  expiresAt?: number | null;
}

interface AuthorizationCode {
  nonce: string;
  challenge: string;
  identity: IdentityOverrides;
}

export class OidcTestProvider {
  readonly clientId = "faultline-test-browser";
  readonly clientSecret = "faultline-test-client-secret";
  keyId = "faultline-test-key-1";
  issuer = "";
  tokenRequests = 0;
  refreshRequests = 0;
  introspectionRequests = 0;
  private available = true;
  private readonly codes = new Map<string, AuthorizationCode>();
  private readonly opaqueTokens =
    new Map<string, Record<string, unknown>>();
  private readonly refreshTokens =
    new Map<string, IdentityOverrides>();
  private server?: Server;
  private privateKey?: CryptoKey;
  private publicJwk?: Record<string, unknown>;

  async start(): Promise<void> {
    this.available = true;
    await this.rotateSigningKey();
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address() as AddressInfo;
    this.issuer = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((error) => error ? reject(error) : resolve());
    });
    this.server = undefined;
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  async rotateSigningKey(): Promise<void> {
    const pair = await generateKeyPair("RS256");
    this.keyId = `faultline-test-key-${randomUUID()}`;
    this.privateKey = pair.privateKey;
    this.publicJwk = {
      ...await exportJWK(pair.publicKey),
      alg: "RS256",
      kid: this.keyId,
      use: "sig",
    };
  }

  async signAccessToken(
    audience: string,
    identity: IdentityOverrides = {},
  ): Promise<string> {
    return this.signToken(audience, identity);
  }

  registerOpaqueToken(
    audience: string,
    identity: IdentityOverrides = {},
  ): string {
    const token = `opaque_${randomUUID()}`;
    this.opaqueTokens.set(token, identityClaims(
      this.issuer,
      audience,
      identity,
    ));
    return token;
  }

  issueAuthorization(
    authorizationUrl: string,
    identity: IdentityOverrides = {},
  ): Record<string, string> {
    const url = new URL(authorizationUrl);
    const state = requiredParameter(url, "state");
    const nonce = requiredParameter(url, "nonce");
    const challenge = requiredParameter(url, "code_challenge");
    if (url.searchParams.get("code_challenge_method") !== "S256") {
      throw new Error("Faultline did not request S256 PKCE.");
    }
    if (url.searchParams.get("response_type") !== "code") {
      throw new Error("Faultline did not request an authorization code.");
    }
    if (!url.searchParams.get("scope")
      ?.split(/\s+/).includes("offline_access")) {
      throw new Error("Faultline did not request offline access.");
    }
    const code = `test_code_${randomUUID()}`;
    this.codes.set(code, { nonce, challenge, identity });
    return { code, state };
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      if (!this.available) {
        return json(response, 503, {
          error: "provider_temporarily_unavailable",
        });
      }
      const url = new URL(request.url ?? "/", this.issuer);
      if (request.method === "GET"
        && url.pathname === "/.well-known/openid-configuration") {
        return json(response, 200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          introspection_endpoint: `${this.issuer}/introspect`,
          response_types_supported: ["code"],
          grant_types_supported: [
            "authorization_code",
            "refresh_token",
          ],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (request.method === "GET" && url.pathname === "/jwks") {
        return json(response, 200, { keys: [this.publicJwk] });
      }
      if (request.method === "POST" && url.pathname === "/token") {
        return await this.token(request, response);
      }
      if (request.method === "POST"
        && url.pathname === "/introspect") {
        return await this.introspect(request, response);
      }
      json(response, 404, { error: "not_found" });
    } catch {
      json(response, 500, { error: "provider_test_failure" });
    }
  }

  private async token(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    this.tokenRequests += 1;
    const body = new URLSearchParams(await readBody(request));
    if (body.get("grant_type") === "refresh_token") {
      return this.refresh(body, response);
    }
    const code = body.get("code") ?? "";
    const authorization = this.codes.get(code);
    this.codes.delete(code);
    if (!authorization
      || body.get("grant_type") !== "authorization_code"
      || body.get("client_id") !== this.clientId
      || body.get("client_secret") !== this.clientSecret
      || pkceChallenge(body.get("code_verifier") ?? "")
        !== authorization.challenge) {
      return json(response, 400, { error: "invalid_grant" });
    }
    const idToken = await this.signToken(
      this.clientId,
      {
        ...authorization.identity,
        nonce: authorization.identity.nonce
          ?? authorization.nonce,
      },
    );
    const refreshToken = `refresh_${randomUUID()}`;
    this.refreshTokens.set(refreshToken, authorization.identity);
    json(response, 200, {
      access_token: `access_${randomUUID()}`,
      token_type: "Bearer",
      expires_in: 300,
      id_token: idToken,
      refresh_token: refreshToken,
    });
  }

  private async refresh(
    body: URLSearchParams,
    response: ServerResponse,
  ): Promise<void> {
    this.refreshRequests += 1;
    const refreshToken = body.get("refresh_token") ?? "";
    const identity = this.refreshTokens.get(refreshToken);
    this.refreshTokens.delete(refreshToken);
    if (!identity
      || body.get("client_id") !== this.clientId
      || body.get("client_secret") !== this.clientSecret) {
      return json(response, 400, { error: "invalid_grant" });
    }
    const nextRefreshToken = `refresh_${randomUUID()}`;
    this.refreshTokens.set(nextRefreshToken, identity);
    json(response, 200, {
      access_token: `access_${randomUUID()}`,
      token_type: "Bearer",
      expires_in: 300,
      refresh_token: nextRefreshToken,
    });
  }

  private async introspect(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    this.introspectionRequests += 1;
    const authorization = request.headers.authorization ?? "";
    const expected = Buffer.from(
      `${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`,
      "utf8",
    ).toString("base64");
    if (authorization !== `Basic ${expected}`) {
      return json(response, 401, { error: "invalid_client" });
    }
    const body = new URLSearchParams(await readBody(request));
    const claims = this.opaqueTokens.get(body.get("token") ?? "");
    json(response, 200, claims
      ? { active: true, ...claims, unknown_provider_field: true }
      : { active: false, unknown_provider_field: true });
  }

  private async signToken(
    audience: string,
    identity: IdentityOverrides,
  ): Promise<string> {
    const claims = identityClaims(this.issuer, audience, identity);
    const {
      iss,
      aud,
      sub,
      exp,
      ...payload
    } = claims;
    let token = new SignJWT(payload)
      .setProtectedHeader({
        alg: "RS256",
        kid: this.keyId,
        typ: "JWT",
      })
      .setIssuer(String(iss))
      .setAudience(String(aud))
      .setIssuedAt();
    if (sub !== undefined) token = token.setSubject(String(sub));
    if (exp !== undefined) token = token.setExpirationTime(Number(exp));
    return token.sign(this.privateKey!);
  }
}

function identityClaims(
  issuer: string,
  audience: string,
  identity: IdentityOverrides,
): Record<string, unknown> {
  const claims: Record<string, unknown> = {
    iss: identity.issuer ?? issuer,
    aud: identity.audience ?? audience,
    name: "Faultline Test Admin",
    email: "admin@example.test",
    faultline_roles: ["tenant-admin", "operator"],
  };
  if (identity.subject !== null) {
    claims.sub = identity.subject ?? "user-1";
  }
  if (identity.organizationId !== null) {
    claims.faultline_organization_id =
      identity.organizationId ?? "acme";
  }
  if (identity.nonce) claims.nonce = identity.nonce;
  if (identity.expiresAt !== null) {
    claims.exp = identity.expiresAt
      ?? Math.floor(Date.now() / 1_000) + 300;
  }
  return claims;
}

function requiredParameter(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (!value) throw new Error(`Authorization URL is missing ${name}.`);
  return value;
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(
  response: ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}
