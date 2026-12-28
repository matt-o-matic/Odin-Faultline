import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AUTHENTICATION_ORGANIZATION_ID } from "@faultline/contracts";
import type { McpPrincipal } from "../mcp/principal.js";
import { ClientMetadataError, clientIdUrl, type ClientMetadataResolver } from "./client-metadata.js";
import {
  memberFromSession,
  sameRoles,
  type McpIdentityProvider,
} from "./member-identity.js";
import type {
  McpApprovedMember,
  McpGrantDocument,
  McpGrantRevocationReason,
  McpOAuthRecord,
  McpOAuthStore,
  McpRequestDocument,
} from "./oauth-store.js";
import { parseScopes, permissionCeiling, type McpScope } from "./scopes.js";
import type { PortalSession } from "../auth.js";

export interface McpOAuthSettings {
  /** Public origin; also the authorization server issuer identifier. */
  issuer: string;
  /** Whether the origin was configured (FAULTLINE_PUBLIC_URL) rather than assumed locally. */
  configuredOrigin: boolean;
  /** The one protected resource tokens are bound to. */
  resource: string;
  accessTokenSeconds: number;
  grantSeconds: number;
  codeSeconds: number;
  requestSeconds: number;
}

/** Odin's lifetimes: 1-hour access, fixed 30-day grant, 60-second codes. */
export function mcpOAuthSettings(publicUrl: string | undefined, brokerPort: number): McpOAuthSettings {
  const issuer = publicUrl?.trim()
    ? new URL(publicUrl.trim()).origin
    : `http://127.0.0.1:${brokerPort}`;
  return {
    issuer,
    configuredOrigin: Boolean(publicUrl?.trim()),
    resource: `${issuer}/mcp`,
    accessTokenSeconds: 60 * 60,
    grantSeconds: 30 * 86_400,
    codeSeconds: 60,
    requestSeconds: 10 * 60,
  };
}

export class OAuthProtocolError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly description: string,
  ) {
    super(description);
  }
}

/** An authorize request whose client and redirect are already trusted. */
export type AuthorizeOutcome =
  | { kind: "consent"; requestToken: string }
  | { kind: "page-error"; message: string }
  | { kind: "redirect"; location: string };

export interface PendingAuthorization {
  record: McpOAuthRecord<"request">;
  clientHost: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface McpGrantSummary {
  grantId: string;
  clientId: string;
  clientName?: string;
  clientHost: string;
  userId: string;
  displayName: string;
  scopes: McpScope[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  status: "active" | "revoked" | "expired";
  revokedAt?: string;
  revocationReason?: McpGrantRevocationReason;
}

export interface McpAuditEvent {
  organizationId: string;
  actor: string;
  action: string;
  targetId: string;
  reason?: string;
  outcome: "succeeded" | "rejected";
}

const ignoredAuthorizeParameters = new Set([
  "ui_locales", "prompt", "login_hint", "nonce", "max_age", "display",
  "claims_locales", "acr_values", "id_token_hint", "response_mode",
]);
const authorizeParameters = new Set([
  "response_type", "client_id", "redirect_uri", "code_challenge",
  "code_challenge_method", "state", "scope", "resource",
  ...ignoredAuthorizeParameters,
]);
const touchIntervalMilliseconds = 5 * 60_000;

export class McpOAuthService {
  private readonly refreshLocks = new Map<string, Promise<unknown>>();
  private readonly lastTouched = new Map<string, number>();
  private readonly now: () => Date;

  constructor(private readonly dependencies: {
    store: McpOAuthStore;
    settings: McpOAuthSettings;
    clients: ClientMetadataResolver;
    identity: McpIdentityProvider;
    audit(event: McpAuditEvent): Promise<void>;
    now?: () => Date;
  }) {
    this.now = dependencies.now ?? (() => new Date());
  }

  get settings(): McpOAuthSettings {
    return this.dependencies.settings;
  }

  /**
   * Validates an authorization request. The client and redirect URI are
   * checked first and failures there render a page, never a redirect; only
   * once the redirect is trusted are other errors returned to the client.
   */
  async beginAuthorization(query: Record<string, unknown>): Promise<AuthorizeOutcome> {
    const { store, settings, clients } = this.dependencies;
    const single = (name: string): string | undefined | null => {
      const value = query[name];
      if (value === undefined) return undefined;
      return typeof value === "string" && value.length <= 2_048 ? value : null;
    };
    const clientId = single("client_id");
    const redirectUri = single("redirect_uri");
    if (!clientId || !clientIdUrl(clientId)) {
      return { kind: "page-error", message: "The client_id must be an HTTPS client metadata document URL." };
    }
    if (!redirectUri) return { kind: "page-error", message: "A redirect_uri is required." };
    let client;
    try {
      client = await clients.resolve(clientId);
    } catch (error) {
      return {
        kind: "page-error",
        message: error instanceof ClientMetadataError ? error.message : "The client could not be verified.",
      };
    }
    if (!client.redirectUris.includes(redirectUri)) {
      return { kind: "page-error", message: "The redirect_uri is not registered by this client." };
    }
    const state = single("state");
    const fail = (error: string, description: string): AuthorizeOutcome => ({
      kind: "redirect",
      location: this.redirectLocation(redirectUri, {
        error,
        error_description: description,
        ...(typeof state === "string" ? { state } : {}),
      }),
    });
    for (const [name, value] of Object.entries(query)) {
      if (authorizeParameters.has(name) && (typeof value !== "string" || value.length > 2_048)) {
        return fail("invalid_request", "A request parameter is repeated or too long.");
      }
    }
    if (state === null || (typeof state === "string"
      && (state.length > 1_024 || /[\u0000-\u001f\u007f]/.test(state)))) {
      return fail("invalid_request", "The state parameter is invalid.");
    }
    if (single("response_type") !== "code") {
      return fail("unsupported_response_type", "Only the authorization code flow is supported.");
    }
    const responseMode = single("response_mode");
    if (responseMode !== undefined && responseMode !== "query") {
      return fail("invalid_request", "Only the query response mode is supported.");
    }
    if (single("code_challenge_method") !== "S256") {
      return fail("invalid_request", "PKCE with code_challenge_method S256 is required.");
    }
    const codeChallenge = single("code_challenge");
    if (!codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
      return fail("invalid_request", "A valid S256 code_challenge is required.");
    }
    if (single("resource") !== settings.resource) {
      return fail("invalid_target", "The resource must be this Faultline MCP server.");
    }
    const scopeParameter = single("scope");
    const scopes = parseScopes(scopeParameter ?? undefined);
    if (scopeParameter === null || !scopes) {
      return fail("invalid_scope", "Requested scopes are not supported.");
    }
    const requestToken = secret("fmcp_rq_");
    const now = this.now();
    await store.put({
      kind: "client",
      id: hash(client.clientId),
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      version: 1,
      expiresAt: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
      document: { ...client, fetchedAt: now.toISOString() },
    });
    await store.insert({
      kind: "request",
      id: `mcpreq_${randomUUID()}`,
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      lookupHash: hash(requestToken),
      version: 1,
      expiresAt: new Date(now.getTime() + settings.requestSeconds * 1_000).toISOString(),
      document: {
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri,
        ...(typeof state === "string" ? { state } : {}),
        codeChallenge,
        scopes,
        resource: settings.resource,
        status: "pending",
        createdAt: now.toISOString(),
      },
    });
    return { kind: "consent", requestToken };
  }

  async pendingAuthorization(requestToken: string): Promise<PendingAuthorization | undefined> {
    if (!/^fmcp_rq_[A-Za-z0-9_-]{43}$/.test(requestToken)) return undefined;
    const record = await this.dependencies.store.findByHash("request", hash(requestToken));
    if (!record
      || record.document.status !== "pending"
      || Date.parse(record.expiresAt) <= this.now().getTime()) {
      return undefined;
    }
    return { record, clientHost: new URL(record.document.clientId).host };
  }

  /**
   * Records the member's consent. Showing consent created nothing; this is
   * the first point at which a grant can come into existence. With an
   * identity provider the browser next obtains an upstream credential owned
   * by this grant; otherwise the grant and code are issued immediately.
   */
  async decide(
    requestToken: string,
    session: PortalSession,
    decision: "approve" | "deny",
  ): Promise<string> {
    const pending = await this.pendingAuthorization(requestToken);
    if (!pending) throw new OAuthProtocolError(400, "invalid_request", "This authorization request has expired.");
    const { record } = pending;
    const member = memberFromSession(session);
    if (decision === "deny") {
      await this.transitionRequest(record, { status: "denied" });
      return this.redirectLocation(record.document.redirectUri, {
        error: "access_denied",
        error_description: "The member declined access.",
        ...(record.document.state ? { state: record.document.state } : {}),
      });
    }
    const approved = await this.transitionRequest(record, { status: "approved", approvedBy: member });
    const { identity } = this.dependencies;
    if (identity.upstreamLinkUrl && identity.mode === "oidc") {
      return identity.upstreamLinkUrl(approved.id);
    }
    return this.issueGrant(approved, member, undefined);
  }

  /** Completes an approved request once the identity provider proved the same member. */
  async completeUpstreamLink(link: {
    linkId: string;
    member: McpApprovedMember;
    protectedUpstreamToken: string;
  }): Promise<string> {
    const record = await this.dependencies.store.get("request", link.linkId);
    const approvedBy = record?.document.approvedBy;
    if (!record
      || record.document.status !== "approved"
      || Date.parse(record.expiresAt) <= this.now().getTime()
      || !approvedBy) {
      throw new OAuthProtocolError(400, "invalid_request", "This authorization request has expired.");
    }
    if (approvedBy.membershipId !== link.member.membershipId
      || approvedBy.organizationId !== link.member.organizationId) {
      await this.transitionRequest(record, { status: "denied" });
      return this.redirectLocation(record.document.redirectUri, {
        error: "access_denied",
        error_description: "A different account completed sign-in.",
        ...(record.document.state ? { state: record.document.state } : {}),
      });
    }
    return this.issueGrant(record, link.member, link.protectedUpstreamToken);
  }

  async exchangeCode(input: Record<string, unknown>): Promise<TokenResponse> {
    const { store, settings } = this.dependencies;
    const code = text(input.code);
    const verifier = text(input.code_verifier);
    const clientId = text(input.client_id);
    const redirectUri = text(input.redirect_uri);
    if (!code || !verifier || !clientId || !redirectUri) {
      throw new OAuthProtocolError(400, "invalid_request", "code, code_verifier, client_id, and redirect_uri are required.");
    }
    if (input.resource !== undefined && input.resource !== settings.resource) {
      throw new OAuthProtocolError(400, "invalid_target", "The resource must be this Faultline MCP server.");
    }
    const record = /^fmcp_ac_[A-Za-z0-9_-]{43}$/.test(code)
      ? await store.findByHash("code", hash(code))
      : undefined;
    if (!record) throw invalidGrant();
    const now = this.now();
    if (record.document.consumedAt) {
      // A replayed code means it leaked; nothing issued from it may survive.
      await this.revokeGrant(record.organizationId, record.document.grantId, "mcp-oauth", "code-replayed");
      throw invalidGrant();
    }
    if (Date.parse(record.expiresAt) <= now.getTime()
      || record.document.clientId !== clientId
      || record.document.redirectUri !== redirectUri
      || !pkceMatches(verifier, record.document.codeChallenge)) {
      throw invalidGrant();
    }
    const consumed = await store.replace({
      ...record,
      version: record.version + 1,
      document: { ...record.document, consumedAt: now.toISOString() },
    });
    if (!consumed) {
      await this.revokeGrant(record.organizationId, record.document.grantId, "mcp-oauth", "code-replayed");
      throw invalidGrant();
    }
    const grant = await this.activeGrant(record.organizationId, record.document.grantId);
    if (!grant) throw invalidGrant();
    return this.issueTokens(grant.document, record.document.scopes);
  }

  async refresh(input: Record<string, unknown>): Promise<TokenResponse> {
    const refreshToken = text(input.refresh_token);
    const clientId = text(input.client_id);
    if (!refreshToken || !clientId) {
      throw new OAuthProtocolError(400, "invalid_request", "refresh_token and client_id are required.");
    }
    if (input.resource !== undefined && input.resource !== this.dependencies.settings.resource) {
      throw new OAuthProtocolError(400, "invalid_target", "The resource must be this Faultline MCP server.");
    }
    const record = /^fmcp_rt_[A-Za-z0-9_-]{43}$/.test(refreshToken)
      ? await this.dependencies.store.findByHash("token", hash(refreshToken))
      : undefined;
    if (!record || record.document.tokenKind !== "refresh") throw invalidGrant();
    return this.serialized(record.document.grantId, () => this.rotate(record.lookupHash!, clientId, text(input.scope)));
  }

  /** RFC 7009: refresh tokens end the grant; access tokens end themselves. */
  async revokeToken(input: Record<string, unknown>): Promise<void> {
    const token = text(input.token);
    const clientId = text(input.client_id);
    if (!token || !/^fmcp_(?:at|rt)_[A-Za-z0-9_-]{43}$/.test(token)) return;
    const record = await this.dependencies.store.findByHash("token", hash(token));
    if (!record || (clientId && record.document.clientId !== clientId)) return;
    if (record.document.tokenKind === "refresh") {
      await this.revokeGrant(record.organizationId, record.document.grantId, "mcp-oauth", "user");
      return;
    }
    if (!record.document.consumedAt) {
      await this.dependencies.store.replace({
        ...record,
        version: record.version + 1,
        document: { ...record.document, consumedAt: this.now().toISOString() },
      });
    }
  }

  /**
   * Resolves a bearer token to a principal. The member is re-resolved on
   * every call, so a disabled membership or changed role ends access at once.
   */
  async authenticate(accessToken: string): Promise<McpPrincipal | undefined> {
    if (!/^fmcp_at_[A-Za-z0-9_-]{43}$/.test(accessToken)) return undefined;
    const record = await this.dependencies.store.findByHash("token", hash(accessToken));
    const now = this.now();
    if (!record
      || record.document.tokenKind !== "access"
      || record.document.consumedAt
      || Date.parse(record.expiresAt) <= now.getTime()) {
      return undefined;
    }
    const grant = await this.activeGrant(record.organizationId, record.document.grantId);
    if (!grant || grant.document.resource !== this.dependencies.settings.resource) return undefined;
    const member = await this.currentMemberOrRevoke(grant);
    if (!member) return undefined;
    void this.touch(grant).catch(() => undefined);
    const scopes = record.document.scopes;
    return {
      grantId: grant.id,
      clientId: grant.document.clientId,
      scopes,
      session: {
        userId: member.userId,
        displayName: member.displayName,
        organizationId: member.organizationId,
        roles: member.roles,
        authMethod: this.dependencies.identity.mode,
        expiresAt: Date.parse(record.expiresAt),
        permissionCeiling: permissionCeiling(scopes),
      },
    };
  }

  async listGrants(organizationId: string, userId?: string): Promise<McpGrantSummary[]> {
    const now = this.now().getTime();
    return (await this.dependencies.store.list("grant", organizationId))
      .filter((record) => !userId || record.document.userId === userId)
      .map(({ document }) => ({
        grantId: document.grantId,
        clientId: document.clientId,
        clientName: document.clientName,
        clientHost: new URL(document.clientId).host,
        userId: document.userId,
        displayName: document.displayName,
        scopes: document.scopes,
        createdAt: document.createdAt,
        expiresAt: document.expiresAt,
        lastUsedAt: document.lastUsedAt,
        status: document.revokedAt
          ? "revoked" as const
          : Date.parse(document.expiresAt) <= now ? "expired" as const : "active" as const,
        revokedAt: document.revokedAt,
        revocationReason: document.revocationReason,
      }))
      .sort((left, right) => Number(left.status !== "active") - Number(right.status !== "active")
        || right.createdAt.localeCompare(left.createdAt));
  }

  async grantOwner(organizationId: string, grantId: string): Promise<string | undefined> {
    const record = await this.dependencies.store.get("grant", grantId);
    return record?.organizationId === organizationId ? record.document.userId : undefined;
  }

  async revokeGrant(
    organizationId: string,
    grantId: string,
    actor: string,
    reason: McpGrantRevocationReason,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const record = await this.dependencies.store.get("grant", grantId);
      if (!record || record.organizationId !== organizationId) return false;
      if (record.document.revokedAt) return true;
      const revoked = await this.dependencies.store.replace({
        ...record,
        version: record.version + 1,
        document: {
          ...record.document,
          revokedAt: this.now().toISOString(),
          revokedBy: actor,
          revocationReason: reason,
          protectedUpstreamToken: undefined,
        },
      });
      if (revoked) {
        await this.dependencies.audit({
          organizationId,
          actor,
          action: "mcp-grant.revoked",
          targetId: grantId,
          reason: `Connected app access revoked (${reason}).`,
          outcome: "succeeded",
        });
        return true;
      }
    }
    return false;
  }

  /** Deletes records more than a week past expiry; replay evidence outlives its secret. */
  prune(): Promise<number> {
    return this.dependencies.store.prune(new Date(this.now().getTime() - 7 * 86_400_000));
  }

  redirectLocation(redirectUri: string, parameters: Record<string, string>): string {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
    url.searchParams.set("iss", this.dependencies.settings.issuer);
    return url.href;
  }

  private async rotate(lookupHash: string, clientId: string, scope: string | undefined): Promise<TokenResponse> {
    const { store, identity } = this.dependencies;
    const record = await store.findByHash("token", lookupHash);
    if (!record || record.document.tokenKind !== "refresh") throw invalidGrant();
    const grantId = record.document.grantId;
    if (record.document.consumedAt) {
      await this.revokeGrant(record.organizationId, grantId, "mcp-oauth", "refresh-replayed");
      throw invalidGrant();
    }
    if (record.document.clientId !== clientId || Date.parse(record.expiresAt) <= this.now().getTime()) {
      throw invalidGrant();
    }
    const requested = scope === undefined ? record.document.scopes : parseScopes(scope);
    if (!requested || !requested.every((item) => record.document.scopes.includes(item))) {
      throw new OAuthProtocolError(400, "invalid_scope", "A refresh cannot add scopes.");
    }
    let grant = await this.activeGrant(record.organizationId, grantId);
    if (!grant) throw invalidGrant();
    if (!await this.currentMemberOrRevoke(grant)) throw invalidGrant();
    let protectedUpstreamToken = grant.document.protectedUpstreamToken;
    if (identity.refreshUpstream && identity.mode === "oidc") {
      const refreshed = await identity.refreshUpstream(grant.document);
      if (refreshed === "unavailable") {
        throw new OAuthProtocolError(503, "temporarily_unavailable", "The identity provider is unavailable; retry shortly.");
      }
      if (refreshed === "revoked") {
        await this.revokeGrant(record.organizationId, grantId, "mcp-oauth", "upstream-revoked");
        throw invalidGrant();
      }
      if (!sameRoles(refreshed.member.roles, grant.document.rolesAtGrant)) {
        await this.revokeGrant(record.organizationId, grantId, "mcp-oauth", "membership-changed");
        throw invalidGrant();
      }
      protectedUpstreamToken = refreshed.protectedUpstreamToken;
    }
    const now = this.now().toISOString();
    const consumed = await store.replace({
      ...record,
      version: record.version + 1,
      document: { ...record.document, consumedAt: now },
    });
    if (!consumed) {
      await this.revokeGrant(record.organizationId, grantId, "mcp-oauth", "refresh-replayed");
      throw invalidGrant();
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const updated = await store.replace({
        ...grant,
        version: grant.version + 1,
        document: { ...grant.document, protectedUpstreamToken, lastRefreshedAt: now, lastUsedAt: now },
      });
      if (updated) break;
      grant = await this.activeGrant(record.organizationId, grantId);
      if (!grant) throw invalidGrant();
    }
    return this.issueTokens(grant.document, requested);
  }

  private async issueGrant(
    request: McpOAuthRecord<"request">,
    member: McpApprovedMember,
    protectedUpstreamToken: string | undefined,
  ): Promise<string> {
    const { store, settings } = this.dependencies;
    const now = this.now();
    const completed = await this.transitionRequest(request, { status: "completed" });
    const grantId = `mcpg_${randomUUID()}`;
    const grant: McpGrantDocument = {
      grantId,
      organizationId: member.organizationId,
      userId: member.userId,
      membershipId: member.membershipId,
      displayName: member.displayName,
      clientId: completed.document.clientId,
      clientName: completed.document.clientName,
      redirectUri: completed.document.redirectUri,
      resource: completed.document.resource,
      scopes: completed.document.scopes,
      rolesAtGrant: member.roles,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + settings.grantSeconds * 1_000).toISOString(),
      ...(protectedUpstreamToken ? { protectedUpstreamToken } : {}),
    };
    await store.insert({
      kind: "grant",
      id: grantId,
      organizationId: member.organizationId,
      version: 1,
      expiresAt: grant.expiresAt,
      document: grant,
    });
    const code = secret("fmcp_ac_");
    await store.insert({
      kind: "code",
      id: `mcpcode_${randomUUID()}`,
      organizationId: member.organizationId,
      lookupHash: hash(code),
      version: 1,
      expiresAt: new Date(now.getTime() + settings.codeSeconds * 1_000).toISOString(),
      document: {
        grantId,
        clientId: grant.clientId,
        redirectUri: grant.redirectUri,
        codeChallenge: completed.document.codeChallenge,
        resource: grant.resource,
        scopes: grant.scopes,
      },
    });
    await this.dependencies.audit({
      organizationId: member.organizationId,
      actor: member.userId,
      action: "mcp-grant.created",
      targetId: grantId,
      reason: `Connected app ${new URL(grant.clientId).host} approved for ${grant.scopes.join(" ")}.`,
      outcome: "succeeded",
    });
    return this.redirectLocation(grant.redirectUri, {
      code,
      ...(completed.document.state ? { state: completed.document.state } : {}),
    });
  }

  private async issueTokens(grant: McpGrantDocument, scopes: McpScope[]): Promise<TokenResponse> {
    const { store, settings } = this.dependencies;
    const now = this.now();
    const grantExpiry = Date.parse(grant.expiresAt);
    const accessExpiry = Math.min(grantExpiry, now.getTime() + settings.accessTokenSeconds * 1_000);
    const accessToken = secret("fmcp_at_");
    const refreshToken = secret("fmcp_rt_");
    for (const [token, tokenKind, expiresAt] of [
      [accessToken, "access", accessExpiry],
      [refreshToken, "refresh", grantExpiry],
    ] as const) {
      await store.insert({
        kind: "token",
        id: `mcptok_${randomUUID()}`,
        organizationId: grant.organizationId,
        lookupHash: hash(token),
        version: 1,
        expiresAt: new Date(expiresAt).toISOString(),
        document: {
          tokenKind,
          grantId: grant.grantId,
          clientId: grant.clientId,
          scopes,
          issuedAt: now.toISOString(),
        },
      });
    }
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((accessExpiry - now.getTime()) / 1_000)),
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }

  private async activeGrant(organizationId: string, grantId: string): Promise<McpOAuthRecord<"grant"> | undefined> {
    const record = await this.dependencies.store.get("grant", grantId);
    return record
      && record.organizationId === organizationId
      && !record.document.revokedAt
      && Date.parse(record.document.expiresAt) > this.now().getTime()
      ? record
      : undefined;
  }

  private async currentMemberOrRevoke(grant: McpOAuthRecord<"grant">): Promise<McpApprovedMember | undefined> {
    const member = await this.dependencies.identity.currentMember(grant.document);
    if (!member || member.organizationId !== grant.organizationId) {
      await this.revokeGrant(grant.organizationId, grant.id, "mcp-oauth", "membership-disabled");
      return undefined;
    }
    if (!sameRoles(member.roles, grant.document.rolesAtGrant)) {
      await this.revokeGrant(grant.organizationId, grant.id, "mcp-oauth", "membership-changed");
      return undefined;
    }
    return member;
  }

  private async transitionRequest(
    record: McpOAuthRecord<"request">,
    change: Partial<McpRequestDocument>,
  ): Promise<McpOAuthRecord<"request">> {
    const next = { ...record, version: record.version + 1, document: { ...record.document, ...change } };
    if (!await this.dependencies.store.replace(next)) {
      throw new OAuthProtocolError(400, "invalid_request", "This authorization request was already used.");
    }
    return next;
  }

  private async touch(grant: McpOAuthRecord<"grant">): Promise<void> {
    const now = this.now().getTime();
    if (now - (this.lastTouched.get(grant.id) ?? 0) < touchIntervalMilliseconds) return;
    this.lastTouched.set(grant.id, now);
    if (this.lastTouched.size > 5_000) this.lastTouched.clear();
    await this.dependencies.store.replace({
      ...grant,
      version: grant.version + 1,
      document: { ...grant.document, lastUsedAt: new Date(now).toISOString() },
    });
  }

  /** Serializes refreshes of one grant within this process. */
  private async serialized<T>(grantId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.refreshLocks.get(grantId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.refreshLocks.set(grantId, next);
    try {
      return await next;
    } finally {
      if (this.refreshLocks.get(grantId) === next) this.refreshLocks.delete(grantId);
    }
  }
}

export function hash(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function secret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 4_096 ? value : undefined;
}

function invalidGrant(): OAuthProtocolError {
  return new OAuthProtocolError(400, "invalid_grant", "The grant is invalid, expired, or revoked.");
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}
