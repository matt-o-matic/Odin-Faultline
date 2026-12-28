import type {
  FastifyReply,
  FastifyRequest,
} from "fastify";
import type { JWTPayload } from "jose";
import {
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  ClientSecretPost,
  discovery,
  randomNonce,
  randomPKCECodeVerifier,
  refreshTokenGrant,
  type Configuration,
  type IDToken,
} from "openid-client";
import {
  AUTHENTICATION_ORGANIZATION_ID,
  OrganizationIdSchema,
  PortalRoleSchema,
  type PortalRole,
  type PortalSessionRecord,
  type TenantMembership,
} from "@faultline/contracts";
import type {
  PortalAuthenticator,
  PortalSession,
} from "./auth.js";
import { openToken, sealToken } from "./sealed-token.js";
import type { BrokerStore } from "./store.js";
import { OidcBearerAuthenticator } from "./oidc-bearer.js";

const sessionCookie = "faultline_session";
const defaultIdleTimeoutSeconds = 30 * 60;
const defaultAbsoluteLifetimeSeconds = 12 * 60 * 60;
const defaultRefreshLifetimeSeconds = 30 * 86_400;
const refreshReplayGraceMilliseconds = 30_000;

interface ProtectedAuthorization {
  kind: "oidc-pkce";
  codeVerifier: string;
  nonce: string;
  upstreamLinkId?: string;
}

/**
 * A provider login that links a delegated (MCP) grant to its own upstream
 * refresh credential instead of starting a portal session.
 */
export interface OidcUpstreamLink {
  linkId: string;
  membership: TenantMembership;
  protectedRefreshToken: string;
}

interface ProtectedRefreshToken {
  kind: "oidc-refresh";
  issuer: string;
  clientId: string;
  refreshToken: string;
}

export interface OidcPortalAuthOptions {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes?: string;
  mobileScopes?: string;
  mobileClientId?: string;
  audience?: string;
  introspectionClientId?: string;
  introspectionClientSecret?: string;
  sessionSecret?: string;
  sessionIdleTimeoutSeconds?: number;
  sessionAbsoluteLifetimeSeconds?: number;
  sessionRefreshLifetimeSeconds?: number;
  jwksCooldownMilliseconds?: number;
  now?: () => Date;
}

export class OidcPortalAuth implements PortalAuthenticator {
  readonly mode = "oidc" as const;
  private readonly requestSessions =
    new WeakMap<FastifyRequest, PortalSession>();
  // A refresh rotates the cookie mid-request, so long-lived requests such as
  // SSE streams must revalidate against the renewed token, not the original.
  private readonly renewedTokens =
    new WeakMap<FastifyRequest, string>();
  private configuration?: Promise<Configuration>;
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly clientSecret: string | undefined;
  private readonly redirectUri: string;
  private readonly scopes: string;
  private readonly mobileScopes: string;
  private readonly mobileClientId: string;
  private readonly audience: string;
  private readonly sessionSecret: string;
  private readonly sessionIdleTimeoutSeconds: number;
  private readonly sessionAbsoluteLifetimeSeconds: number;
  private readonly sessionRefreshLifetimeSeconds: number;
  private readonly now: () => Date;
  private readonly bearerAuthenticator: OidcBearerAuthenticator;
  private upstreamLinkHandler?: (link: OidcUpstreamLink) => Promise<string>;
  private readonly browserRefreshes = new Map<
    string,
    Promise<{
      token: string;
      session: PortalSession;
      record: PortalSessionRecord;
    } | undefined>
  >();

  constructor(
    private readonly store: BrokerStore,
    options: OidcPortalAuthOptions = {},
  ) {
    this.issuer = options.issuer ?? required("FAULTLINE_OIDC_ISSUER");
    this.clientId = options.clientId
      ?? required("FAULTLINE_OIDC_CLIENT_ID");
    this.clientSecret = options.clientSecret
      ?? process.env.FAULTLINE_OIDC_CLIENT_SECRET;
    this.redirectUri = options.redirectUri
      ?? process.env.FAULTLINE_OIDC_REDIRECT_URI
      ?? "http://127.0.0.1:9680/api/auth/oidc/callback";
    this.scopes = withRequiredScopes(
      options.scopes
        ?? process.env.FAULTLINE_OIDC_SCOPES
        ?? "openid profile email",
      ["openid", "offline_access"],
    );
    this.mobileScopes = options.mobileScopes
      ?? process.env.FAULTLINE_OIDC_MOBILE_SCOPES
      ?? `${this.scopes} offline_access`;
    this.mobileClientId = options.mobileClientId
      ?? process.env.FAULTLINE_OIDC_MOBILE_CLIENT_ID
      ?? this.clientId;
    this.audience = options.audience
      ?? process.env.FAULTLINE_OIDC_AUDIENCE
      ?? this.mobileClientId;
    const introspectionClientId = options.introspectionClientId
      ?? process.env.FAULTLINE_OIDC_INTROSPECTION_CLIENT_ID
      ?? this.clientId;
    const introspectionClientSecret =
      options.introspectionClientSecret
      ?? process.env.FAULTLINE_OIDC_INTROSPECTION_CLIENT_SECRET
      ?? this.clientSecret;
    this.sessionSecret = options.sessionSecret
      ?? required("FAULTLINE_SESSION_SECRET");
    this.sessionIdleTimeoutSeconds = boundedInteger(
      options.sessionIdleTimeoutSeconds
        ?? Number(process.env.FAULTLINE_PORTAL_SESSION_IDLE_SECONDS
          ?? defaultIdleTimeoutSeconds),
      60,
      86_400,
      "Portal session idle timeout",
    );
    this.sessionAbsoluteLifetimeSeconds = boundedInteger(
      options.sessionAbsoluteLifetimeSeconds
        ?? Number(process.env.FAULTLINE_PORTAL_SESSION_ABSOLUTE_SECONDS
          ?? defaultAbsoluteLifetimeSeconds),
      5 * 60,
      7 * 86_400,
      "Portal session absolute lifetime",
    );
    this.sessionRefreshLifetimeSeconds = boundedInteger(
      options.sessionRefreshLifetimeSeconds
        ?? Number(process.env.FAULTLINE_PORTAL_REFRESH_SECONDS
          ?? defaultRefreshLifetimeSeconds),
      60 * 60,
      365 * 86_400,
      "Portal refresh lifetime",
    );
    const jwksCooldownMilliseconds = boundedInteger(
      options.jwksCooldownMilliseconds
        ?? Number(process.env.FAULTLINE_OIDC_JWKS_COOLDOWN_MS
          ?? 5_000),
      0,
      60_000,
      "OIDC JWKS refresh cooldown",
    );
    this.now = options.now ?? (() => new Date());
    this.bearerAuthenticator = new OidcBearerAuthenticator({
      issuer: this.issuer,
      audience: this.audience,
      introspectionClientId,
      introspectionClientSecret,
      introspectionEndpoint:
        process.env.FAULTLINE_OIDC_INTROSPECTION_ENDPOINT,
      jwksCooldownMilliseconds,
      now: this.now,
    });
    requireSecureUrl(this.issuer, "OIDC issuer");
    requireSecureUrl(this.redirectUri, "OIDC redirect URI");
    if (process.env.NODE_ENV === "production"
      && !options.redirectUri
      && !process.env.FAULTLINE_OIDC_REDIRECT_URI) {
      throw new Error(
        "FAULTLINE_OIDC_REDIRECT_URI is required in production.",
      );
    }
  }

  async configured(): Promise<boolean> {
    return true;
  }

  /** Receives completed upstream links; it returns the browser's next URL. */
  onUpstreamLink(handler: (link: OidcUpstreamLink) => Promise<string>): void {
    this.upstreamLinkHandler = handler;
  }

  upstreamLinkAuthorizationUrl(linkId: string): Promise<string> {
    return this.authorizationUrl("/incidents", linkId);
  }

  async authorizationUrl(returnTo = "/incidents", upstreamLinkId?: string): Promise<string> {
    const nonce = randomNonce();
    const codeVerifier = randomPKCECodeVerifier();
    const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);
    const protectedPayload = sealToken({
      kind: "oidc-pkce",
      codeVerifier,
      nonce,
      ...(upstreamLinkId ? { upstreamLinkId } : {}),
    } satisfies ProtectedAuthorization, this.sessionSecret);
    const authorization = await this.store.beginOidcAuthorization({
      issuer: this.issuer,
      clientId: this.clientId,
      redirectUri: this.redirectUri,
      returnTo: safeReturnTo(returnTo),
      protectedPayload,
      now: this.now(),
    });
    return buildAuthorizationUrl(await this.config(), {
      redirect_uri: this.redirectUri,
      scope: this.scopes,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: authorization.state,
      nonce,
    }).href;
  }

  async completeAuthorization(
    query: Record<string, unknown>,
  ): Promise<{
      token: string;
      returnTo: string;
      session: PortalSession;
      maxAgeSeconds: number;
    } | { redirectTo: string }> {
    const callback = callbackParameters(query, this.redirectUri);
    const consumed = await this.store.consumeOidcAuthorization(
      callback.state,
      this.now(),
    );
    if (consumed.transaction.issuer !== this.issuer
      || consumed.transaction.clientId !== this.clientId
      || consumed.transaction.redirectUri !== this.redirectUri) {
      throw new Error(
        "OIDC authorization configuration changed before callback.",
      );
    }
    const pending = openToken<ProtectedAuthorization>(
      consumed.protectedPayload,
      this.sessionSecret,
    );
    if (!pending
      || pending.kind !== "oidc-pkce"
      || !pending.codeVerifier
      || !pending.nonce) {
      throw new Error("OIDC authorization material is invalid.");
    }
    const tokens = await authorizationCodeGrant(
      await this.config(),
      callback.url,
      {
        pkceCodeVerifier: pending.codeVerifier,
        expectedState: callback.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      },
    );
    const claims = tokens.claims();
    if (!claims) {
      throw new Error("OIDC provider did not return identity claims.");
    }
    const identity = identityFromClaims(
      claims,
      this.issuer,
      this.clientId,
      this.now(),
      pending.nonce,
    );
    if (!tokens.refresh_token) {
      throw new Error(
        "OIDC provider did not return the requested refresh token.",
      );
    }
    const membership = await this.store.establishTenantMembership({
      organizationId: identity.organizationId,
      issuer: this.issuer,
      subject: identity.subject,
      displayName: identity.displayName,
      email: identity.email,
      providerRoles: identity.roles,
      now: this.now(),
    });
    if (pending.upstreamLinkId) {
      if (!this.upstreamLinkHandler) {
        throw new Error("OIDC upstream link handling is not configured.");
      }
      return {
        redirectTo: await this.upstreamLinkHandler({
          linkId: pending.upstreamLinkId,
          membership,
          protectedRefreshToken: this.protectRefreshToken(tokens.refresh_token),
        }),
      };
    }
    const issued = await this.store.createPortalSession({
      organizationId: membership.organizationId,
      membershipId: membership.membershipId,
      now: this.now(),
      idleTimeoutSeconds: this.sessionIdleTimeoutSeconds,
      absoluteLifetimeSeconds: this.sessionAbsoluteLifetimeSeconds,
      protectedRefreshToken: this.protectRefreshToken(
        tokens.refresh_token,
      ),
      refreshExpiresAt: new Date(
        this.now().getTime()
          + this.sessionRefreshLifetimeSeconds * 1_000,
      ).toISOString(),
    });
    return {
      token: issued.token,
      returnTo: consumed.transaction.returnTo,
      session: portalSession(membership, issued.session),
      maxAgeSeconds: maximumCookieAge(issued.session, this.now()),
    };
  }

  async authenticate(
    request: FastifyRequest,
  ): Promise<PortalSession | undefined> {
    const cached = this.session(request);
    if (cached) return cached;
    const token = browserSessionToken(request);
    if (!token) return undefined;
    const identity = await this.store.authenticatePortalSession(
      token,
      this.now(),
    );
    if (!identity) return undefined;
    const session = portalSession(identity.membership, identity.session);
    this.requestSessions.set(request, session);
    return session;
  }

  async authenticateBrowser(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<PortalSession | undefined> {
    const authenticated = await this.authenticate(request);
    if (authenticated) return authenticated;
    const token = browserSessionToken(request);
    if (!token) return undefined;
    let refresh = this.browserRefreshes.get(token);
    if (!refresh) {
      refresh = this.refreshBrowserSession(token).catch((error: unknown) => {
        const providerError = typeof error === "object"
            && error !== null
            && "error" in error
            && typeof error.error === "string"
            && /^[a-z0-9_.-]{1,80}$/i.test(error.error)
          ? error.error
          : undefined;
        const errorCode = typeof error === "object"
            && error !== null
            && "code" in error
            && typeof error.code === "string"
            && /^[A-Z0-9_.-]{1,80}$/i.test(error.code)
          ? error.code
          : undefined;
        request.log.warn({
          errorType: error instanceof Error ? error.name : typeof error,
          providerError,
          errorCode,
        }, "OIDC browser session refresh failed");
        return undefined;
      });
      this.browserRefreshes.set(token, refresh);
      const clear = () => {
        if (this.browserRefreshes.get(token) === refresh) {
          this.browserRefreshes.delete(token);
        }
      };
      void refresh.then((renewed) => {
        if (!renewed) {
          clear();
          return;
        }
        const timeout = setTimeout(clear, refreshReplayGraceMilliseconds);
        timeout.unref();
      }, clear);
    }
    const renewed = await refresh;
    if (!renewed) return undefined;
    this.requestSessions.set(request, renewed.session);
    this.renewedTokens.set(request, renewed.token);
    this.setCookie(
      reply,
      renewed.token,
      maximumCookieAge(renewed.record, this.now()),
    );
    return renewed.session;
  }

  async revalidate(
    request: FastifyRequest,
  ): Promise<PortalSession | undefined> {
    const token = this.renewedTokens.get(request)
      ?? browserSessionToken(request);
    if (!token) {
      this.requestSessions.delete(request);
      return undefined;
    }
    const identity = await this.store.authenticatePortalSession(
      token,
      this.now(),
    );
    if (!identity) {
      this.requestSessions.delete(request);
      return undefined;
    }
    const session = portalSession(identity.membership, identity.session);
    this.requestSessions.set(request, session);
    return session;
  }

  session(request: FastifyRequest): PortalSession | undefined {
    const session = this.requestSessions.get(request);
    return session && session.expiresAt > this.now().getTime()
      ? session
      : undefined;
  }

  async logout(request: FastifyRequest): Promise<void> {
    const session = this.session(request) ?? await this.authenticate(request);
    if (session?.sessionId) {
      await this.store.revokePortalSession(
        session.organizationId,
        session.sessionId,
        session.userId,
        "logout",
        this.now(),
      );
    }
    this.requestSessions.delete(request);
  }

  setCookie(
    reply: FastifyReply,
    token: string,
    maxAgeSeconds = 12 * 60 * 60,
  ): void {
    const secure = this.secureCookie ? "; Secure" : "";
    reply.header(
      "set-cookie",
      `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(0, Math.trunc(maxAgeSeconds))}${secure}`,
    );
  }

  clearCookie(reply: FastifyReply): void {
    const secure = this.secureCookie ? "; Secure" : "";
    reply.header(
      "set-cookie",
      `${sessionCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
    );
  }

  requirePortal = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const browser = await this.authenticateBrowser(request, reply);
    if (browser) return;
    const token = request.headers.authorization
      ?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (token) {
      try {
        const session = await this.verifyAccessToken(token);
        this.requestSessions.set(request, session);
        return;
      } catch {
        return reply.code(401).send({
          error: "OIDC access token is invalid or expired",
        });
      }
    }
    return reply.code(401).send({ error: "Authentication required" });
  };

  mobileConfiguration() {
    return {
      issuer: this.issuer,
      clientId: this.mobileClientId,
      scopes: [...new Set(
        this.mobileScopes.split(/\s+/).filter(Boolean),
      )],
      audience: this.audience,
    };
  }

  private get secureCookie(): boolean {
    return process.env.NODE_ENV === "production"
      || new URL(this.redirectUri).protocol === "https:";
  }

  private async refreshBrowserSession(
    token: string,
  ): Promise<{
    token: string;
    session: PortalSession;
    record: PortalSessionRecord;
  } | undefined> {
    const now = this.now();
    const refreshable = await this.store.findRefreshablePortalSession(
      token,
      now,
    );
    if (!refreshable?.session.protectedRefreshToken) return undefined;
    const protectedToken = openToken<ProtectedRefreshToken>(
      refreshable.session.protectedRefreshToken,
      this.sessionSecret,
    );
    if (!protectedToken
      || protectedToken.kind !== "oidc-refresh"
      || protectedToken.issuer !== this.issuer
      || protectedToken.clientId !== this.clientId
      || !protectedToken.refreshToken) {
      return undefined;
    }
    const tokens = await refreshTokenGrant(
      await this.config(),
      protectedToken.refreshToken,
    );
    let membership = refreshable.membership;
    const claims = tokens.claims();
    if (claims) {
      let identity: ReturnType<typeof identityFromClaims>;
      try {
        identity = identityFromClaims(
          claims,
          this.issuer,
          this.clientId,
          now,
        );
      } catch {
        return undefined;
      }
      if (identity.subject !== membership.subject
        || identity.organizationId !== membership.organizationId
        || membership.issuer !== this.issuer) {
        return undefined;
      }
      membership = await this.store.establishTenantMembership({
        organizationId: identity.organizationId,
        issuer: this.issuer,
        subject: identity.subject,
        displayName: identity.displayName,
        email: identity.email,
        providerRoles: identity.roles,
        now,
      });
    }
    const nextRefreshToken = tokens.refresh_token
      ?? protectedToken.refreshToken;
    const issued = await this.store.renewPortalSession({
      token,
      now,
      idleTimeoutSeconds: this.sessionIdleTimeoutSeconds,
      absoluteLifetimeSeconds: this.sessionAbsoluteLifetimeSeconds,
      refreshLifetimeSeconds: this.sessionRefreshLifetimeSeconds,
      protectedRefreshToken: this.protectRefreshToken(
        nextRefreshToken,
      ),
    });
    return issued
      ? {
          token: issued.token,
          session: portalSession(membership, issued.session),
          record: issued.session,
        }
      : undefined;
  }

  /**
   * Refreshes the upstream credential owned by a delegated (MCP) grant and
   * re-resolves its member. Returns undefined when the credential no longer
   * proves that active member; a provider refusal throws its OAuth error.
   */
  async refreshDelegatedIdentity(
    protectedRefreshToken: string,
    organizationId: string,
    membershipId: string,
  ): Promise<{ membership: TenantMembership; protectedRefreshToken: string } | undefined> {
    const sealed = openToken<ProtectedRefreshToken>(protectedRefreshToken, this.sessionSecret);
    if (!sealed
      || sealed.kind !== "oidc-refresh"
      || sealed.issuer !== this.issuer
      || sealed.clientId !== this.clientId
      || !sealed.refreshToken) {
      return undefined;
    }
    const now = this.now();
    const tokens = await refreshTokenGrant(await this.config(), sealed.refreshToken);
    const claims = tokens.claims();
    let membership: TenantMembership | undefined;
    try {
      if (claims) {
        const identity = identityFromClaims(claims, this.issuer, this.clientId, now);
        membership = await this.store.establishTenantMembership({
          organizationId: identity.organizationId,
          issuer: this.issuer,
          subject: identity.subject,
          displayName: identity.displayName,
          email: identity.email,
          providerRoles: identity.roles,
          now,
        });
      } else {
        membership = (await this.store.listTenantMemberships(organizationId))
          .find((candidate) => candidate.membershipId === membershipId
            && candidate.status === "active");
      }
    } catch {
      return undefined;
    }
    if (!membership || membership.membershipId !== membershipId) return undefined;
    return {
      membership,
      protectedRefreshToken: this.protectRefreshToken(
        tokens.refresh_token ?? sealed.refreshToken,
      ),
    };
  }

  private protectRefreshToken(refreshToken: string): string {
    return sealToken({
      kind: "oidc-refresh",
      issuer: this.issuer,
      clientId: this.clientId,
      refreshToken,
    } satisfies ProtectedRefreshToken, this.sessionSecret);
  }

  private config(): Promise<Configuration> {
    if (this.configuration) return this.configuration;
    const issuer = new URL(this.issuer);
    const localHttp = issuer.protocol === "http:"
      && ["127.0.0.1", "localhost"].includes(issuer.hostname);
    const attempt = discovery(
      issuer,
      this.clientId,
      this.clientSecret
        ? { client_secret: this.clientSecret }
        : undefined,
      this.clientSecret
        ? ClientSecretPost(this.clientSecret)
        : undefined,
      localHttp
        ? { execute: [allowInsecureRequests] }
        : undefined,
    );
    this.configuration = attempt;
    void attempt.catch(() => {
      if (this.configuration === attempt) {
        this.configuration = undefined;
      }
    });
    return attempt;
  }

  private async verifyAccessToken(token: string): Promise<PortalSession> {
    const claims = await this.bearerAuthenticator.verify(token);
    const subject = scalarClaim(claims.sub);
    if (!subject) {
      throw new Error("OIDC identity has no subject claim.");
    }
    const identity = identityClaims(claims);
    const membership = await this.store.establishTenantMembership({
      organizationId: identity.organizationId,
      issuer: this.issuer,
      subject,
      displayName: identity.displayName,
      email: scalarClaim(claims.email),
      providerRoles: identity.roles,
      now: this.now(),
    });
    return {
      userId: `oidc:${membership.membershipId}`,
      displayName: membership.displayName,
      organizationId: membership.organizationId,
      roles: membership.roles,
      authMethod: "oidc",
      expiresAt: (claims.exp as number) * 1_000,
    };
  }
}

function identityFromClaims(
  claims: IDToken,
  issuer: string,
  clientId: string,
  now: Date,
  expectedNonce?: string,
): {
    organizationId: string;
    subject: string;
    displayName: string;
    email?: string;
    roles: PortalRole[];
  } {
  if (claims.iss !== issuer) {
    throw new Error("OIDC ID token issuer mismatch.");
  }
  const audiences = Array.isArray(claims.aud)
    ? claims.aud
    : [claims.aud];
  if (!audiences.includes(clientId)) {
    throw new Error("OIDC ID token audience mismatch.");
  }
  if (typeof claims.exp !== "number"
    || claims.exp * 1_000 <= now.getTime()) {
    throw new Error("OIDC ID token is expired or has no expiry.");
  }
  if (!claims.sub) {
    throw new Error("OIDC identity has no subject claim.");
  }
  if (expectedNonce !== undefined
    && claims.nonce !== expectedNonce) {
    throw new Error("OIDC ID token nonce mismatch.");
  }
  const identity = identityClaims(claims);
  return {
    organizationId: identity.organizationId,
    subject: claims.sub,
    displayName: identity.displayName,
    email: scalarClaim(claims.email),
    roles: identity.roles,
  };
}

function identityClaims(
  claims: IDToken | JWTPayload,
): {
    organizationId: string;
    displayName: string;
    roles: PortalRole[];
  } {
  const organizationClaim =
    process.env.FAULTLINE_OIDC_ORGANIZATION_CLAIM
    ?? "faultline_organization_id";
  const roleClaim = process.env.FAULTLINE_OIDC_ROLE_CLAIM
    ?? "faultline_roles";
  const rawOrganization = scalarClaim(claims[organizationClaim]);
  if (!rawOrganization) {
    throw new Error(
      `OIDC identity is missing required organization claim ${organizationClaim}.`,
    );
  }
  const roles = arrayClaim(claims[roleClaim]).flatMap((role) => {
    const parsed = PortalRoleSchema.safeParse(role);
    return parsed.success ? [parsed.data] : [];
  });
  const configuredDefault = PortalRoleSchema.safeParse(
    process.env.FAULTLINE_OIDC_DEFAULT_ROLE ?? "viewer",
  );
  const effectiveRoles = roles.length
    ? [...new Set(roles)]
    : [configuredDefault.success ? configuredDefault.data : "viewer"];
  const subject = scalarClaim(claims.sub);
  const displayName = scalarClaim(claims.name)
    ?? scalarClaim(claims.preferred_username)
    ?? scalarClaim(claims.email)
    ?? subject
    ?? "OIDC user";
  return {
    organizationId: normalizeOrganizationId(rawOrganization),
    displayName,
    roles: effectiveRoles,
  };
}

function portalSession(
  membership: TenantMembership,
  record: PortalSessionRecord,
): PortalSession {
  return {
    sessionId: record.sessionId,
    userId: `oidc:${membership.membershipId}`,
    displayName: membership.displayName,
    organizationId: membership.organizationId,
    roles: membership.roles,
    authMethod: "oidc",
    issuedAt: Date.parse(record.createdAt),
    expiresAt: Math.min(
      Date.parse(record.idleExpiresAt),
      Date.parse(record.absoluteExpiresAt),
    ),
    absoluteExpiresAt: Date.parse(record.absoluteExpiresAt),
  };
}

export function normalizeOrganizationId(value: string): string {
  if (!/^[\w.-]+$/.test(value)) {
    throw new Error(
      "OIDC organization claim contains unsupported characters.",
    );
  }
  const candidate = value.startsWith("org_") ? value : `org_${value}`;
  const organizationId = OrganizationIdSchema.parse(candidate);
  if (organizationId === AUTHENTICATION_ORGANIZATION_ID) {
    throw new Error(
      "OIDC organization claim uses a reserved broker namespace.",
    );
  }
  return organizationId;
}

function callbackParameters(
  query: Record<string, unknown>,
  redirectUri: string,
): {
  state: string;
  url: URL;
} {
  const state = typeof query.state === "string" ? query.state : "";
  if (!/^oidc_[A-Za-z0-9_-]{43}$/.test(state)) {
    throw new Error("OIDC callback state is invalid.");
  }
  const currentUrl = new URL(redirectUri);
  const allowed = new Set([
    "code",
    "state",
    "iss",
    "error",
    "error_description",
    "error_uri",
    "session_state",
  ]);
  for (const [key, value] of Object.entries(query)) {
    if (!allowed.has(key) || typeof value !== "string") continue;
    if (value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new Error("OIDC callback parameter is invalid.");
    }
    currentUrl.searchParams.set(key, value);
  }
  return { state, url: currentUrl };
}

function scalarClaim(value: unknown): string | undefined {
  return typeof value === "string" && value.trim()
    ? value.trim()
    : undefined;
}

function arrayClaim(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is string => typeof item === "string",
    );
  }
  if (typeof value === "string") {
    return value.split(/[ ,]+/).filter(Boolean);
  }
  return [];
}

function browserSessionToken(
  request: FastifyRequest,
): string | undefined {
  return parseCookie(request.headers.cookie)[sessionCookie];
}

function parseCookie(
  value: string | undefined,
): Record<string, string> {
  return Object.fromEntries(
    (value ?? "").split(";").flatMap((part) => {
      const index = part.indexOf("=");
      return index > 0
        ? [[
            part.slice(0, index).trim(),
            part.slice(index + 1).trim(),
          ]]
        : [];
    }),
  );
}

function safeReturnTo(value: string): string {
  return value.startsWith("/")
      && !value.startsWith("//")
      && !value.includes("\\")
      && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : "/incidents";
}

function maximumCookieAge(
  session: PortalSessionRecord,
  now: Date,
): number {
  const cookieExpiresAt = Math.max(
    Date.parse(session.absoluteExpiresAt),
    Date.parse(session.refreshExpiresAt ?? session.absoluteExpiresAt),
  );
  return Math.max(
    0,
    Math.floor(
      (cookieExpiresAt - now.getTime()) / 1_000,
    ),
  );
}

function withRequiredScopes(
  scopes: string,
  requiredScopes: string[],
): string {
  return [...new Set([
    ...scopes.split(/\s+/).filter(Boolean),
    ...requiredScopes,
  ])].join(" ");
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is required for OIDC portal authentication.`,
    );
  }
  return value;
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value)
    || value < minimum
    || value > maximum) {
    throw new Error(
      `${label} must be from ${minimum} through ${maximum} seconds.`,
    );
  }
  return value;
}

function requireSecureUrl(value: string, label: string): void {
  const url = new URL(value);
  if (url.protocol !== "https:"
    && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error(`${label} must use HTTPS outside localhost.`);
  }
}
