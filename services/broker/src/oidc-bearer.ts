import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
} from "jose";

export interface OidcBearerOptions {
  issuer: string;
  audience: string;
  introspectionClientId: string;
  introspectionClientSecret?: string;
  introspectionEndpoint?: string;
  jwksCooldownMilliseconds: number;
  now: () => Date;
}

export class OidcBearerAuthenticator {
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  private discoveryDocument?: Promise<{
    jwksUri?: string;
    introspectionEndpoint?: string;
  }>;

  constructor(private readonly options: OidcBearerOptions) {}

  async verify(token: string): Promise<JWTPayload> {
    const document = await this.discovery();
    if (token.split(".").length === 3 && document.jwksUri) {
      try {
        this.jwks ??= createRemoteJWKSet(
          new URL(document.jwksUri),
          {
            cooldownDuration:
              this.options.jwksCooldownMilliseconds,
          },
        );
        const { payload } = await jwtVerify(token, this.jwks, {
          issuer: this.options.issuer,
          audience: this.options.audience,
          currentDate: this.options.now(),
        });
        validateAccessTokenClaims(
          payload,
          this.options.issuer,
          this.options.audience,
          this.nowSeconds(),
        );
        return payload;
      } catch (error) {
        if (!document.introspectionEndpoint) throw error;
      }
    }
    return this.introspect(token, document.introspectionEndpoint);
  }

  private async introspect(
    token: string,
    endpointValue: string | undefined,
  ): Promise<JWTPayload> {
    if (!endpointValue) {
      throw new Error(
        "OIDC provider exposes neither a verifiable JWT nor token introspection.",
      );
    }
    if (!this.options.introspectionClientSecret) {
      throw new Error(
        "OIDC token introspection requires broker client authentication.",
      );
    }
    const endpoint = new URL(endpointValue);
    const basic = Buffer.from(
      `${encodeURIComponent(this.options.introspectionClientId)}:${encodeURIComponent(this.options.introspectionClientSecret)}`,
      "utf8",
    ).toString("base64");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token,
        token_type_hint: "access_token",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(
        `OIDC token introspection failed (${response.status}).`,
      );
    }
    const claims = await readBoundedJson(response) as JWTPayload & {
      active?: boolean;
    };
    validateIntrospectionClaims(
      claims,
      this.options.issuer,
      this.options.audience,
      this.nowSeconds(),
    );
    return claims;
  }

  private discovery(): Promise<{
    jwksUri?: string;
    introspectionEndpoint?: string;
  }> {
    if (this.discoveryDocument) return this.discoveryDocument;
    const attempt = fetch(
      new URL(
        ".well-known/openid-configuration",
        this.options.issuer.endsWith("/")
          ? this.options.issuer
          : `${this.options.issuer}/`,
      ),
      { signal: AbortSignal.timeout(10_000) },
    ).then(async (response) => {
      if (!response.ok) {
        throw new Error(
          `OIDC discovery failed (${response.status})`,
        );
      }
      const value = await readBoundedJson(response);
      if (value.issuer !== this.options.issuer) {
        throw new Error(
          "OIDC discovery issuer does not match the configured issuer.",
        );
      }
      return {
        jwksUri: optionalSecureProviderEndpoint(
          value.jwks_uri,
          "OIDC JWKS endpoint",
        ),
        introspectionEndpoint: optionalSecureProviderEndpoint(
          typeof value.introspection_endpoint === "string"
            ? value.introspection_endpoint
            : this.options.introspectionEndpoint,
          "OIDC introspection endpoint",
        ),
      };
    });
    this.discoveryDocument = attempt;
    void attempt.catch(() => {
      if (this.discoveryDocument === attempt) {
        this.discoveryDocument = undefined;
      }
    });
    return attempt;
  }

  private nowSeconds(): number {
    return Math.floor(this.options.now().getTime() / 1_000);
  }
}

export function validateIntrospectionClaims(
  claims: JWTPayload & { active?: boolean },
  issuer: string,
  audience: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): void {
  if (!claims.active) {
    throw new Error("OIDC access token is inactive.");
  }
  validateAccessTokenClaims(claims, issuer, audience, nowSeconds);
}

export function validateAccessTokenClaims(
  claims: JWTPayload,
  issuer: string,
  audience: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): void {
  if (claims.iss !== issuer) {
    throw new Error("OIDC token issuer mismatch.");
  }
  const audiences = Array.isArray(claims.aud)
    ? claims.aud
    : claims.aud
      ? [claims.aud]
      : [];
  if (!audiences.includes(audience)) {
    throw new Error("OIDC token audience mismatch.");
  }
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) {
    throw new Error(
      "OIDC access token is expired or has no expiry.",
    );
  }
  if (!claims.sub) {
    throw new Error("OIDC access token has no subject.");
  }
}

function optionalSecureProviderEndpoint(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${label} is invalid.`);
  }
  requireSecureUrl(value, label);
  return new URL(value).href;
}

function requireSecureUrl(value: string, label: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:"
    && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error(`${label} must use HTTPS outside localhost.`);
  }
}

async function readBoundedJson(
  response: Response,
  maximumBytes = 256 * 1_024,
): Promise<Record<string, unknown>> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength)
    && declaredLength > maximumBytes) {
    throw new Error("OIDC provider response exceeds the size limit.");
  }
  if (!response.body) {
    throw new Error("OIDC provider returned an empty response.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    length += item.value.byteLength;
    if (length > maximumBytes) {
      await reader.cancel();
      throw new Error("OIDC provider response exceeds the size limit.");
    }
    chunks.push(item.value);
  }
  const serialized = Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
  ).toString("utf8");
  const value = JSON.parse(serialized) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OIDC provider returned an invalid JSON object.");
  }
  return value as Record<string, unknown>;
}
