import {
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  AUTHENTICATION_ORGANIZATION_ID,
  OidcAuthorizationTransactionSchema,
  OrganizationIdSchema,
  PortalSessionRecordSchema,
  TenantMembershipIdSchema,
  TenantMembershipSchema,
  type OidcAuthorizationTransaction,
  type PortalRole,
  type PortalSessionRecord,
  type TenantMembership,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { secretHash } from "./store-data.js";

const authorizationLifetimeMilliseconds = 10 * 60_000;
const defaultIdleTimeoutSeconds = 30 * 60;
const defaultAbsoluteLifetimeSeconds = 12 * 60 * 60;
const invalidAuthorizationState =
  "OIDC authorization state is invalid or expired.";

export interface BeginOidcAuthorizationInput {
  issuer: string;
  clientId: string;
  redirectUri: string;
  returnTo: string;
  protectedPayload: string;
  now?: Date;
  lifetimeMilliseconds?: number;
}

export interface IssuedOidcAuthorization {
  state: string;
  transaction: OidcAuthorizationTransaction;
}

export interface ConsumedOidcAuthorization {
  protectedPayload: string;
  transaction: OidcAuthorizationTransaction;
}

export interface EstablishTenantMembershipInput {
  organizationId: string;
  issuer: string;
  subject: string;
  displayName: string;
  email?: string;
  providerRoles: PortalRole[];
  now?: Date;
}

export interface CreatePortalSessionInput {
  organizationId: string;
  membershipId: string;
  now?: Date;
  idleTimeoutSeconds?: number;
  absoluteLifetimeSeconds?: number;
  protectedRefreshToken?: string;
  refreshExpiresAt?: string;
}

export interface RenewPortalSessionInput {
  token: string;
  now?: Date;
  idleTimeoutSeconds?: number;
  absoluteLifetimeSeconds?: number;
  refreshLifetimeSeconds: number;
  protectedRefreshToken: string;
}

export interface IssuedPortalSession {
  token: string;
  session: PortalSessionRecord;
}

export interface AuthenticatedPortalIdentity {
  membership: TenantMembership;
  session: PortalSessionRecord;
}

export class IdentityStore {
  constructor(private readonly context: StoreContext) {}

  async beginOidcAuthorization(
    input: BeginOidcAuthorizationInput,
  ): Promise<IssuedOidcAuthorization> {
    const now = input.now ?? new Date();
    const lifetime = boundedInteger(
      input.lifetimeMilliseconds ?? authorizationLifetimeMilliseconds,
      60_000,
      30 * 60_000,
      "OIDC authorization lifetime",
    );
    const state = `oidc_${randomBytes(32).toString("base64url")}`;
    const transaction = OidcAuthorizationTransactionSchema.parse({
      authorizationId: `oat_${randomUUID()}`,
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      stateHash: secretHash(state),
      issuer: input.issuer,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      returnTo: input.returnTo,
      protectedPayload: input.protectedPayload,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + lifetime).toISOString(),
    });
    await this.context.mutate((data) => {
      if (data.oidcAuthorizationTransactions.some(
        (candidate) => candidate.stateHash === transaction.stateHash,
      )) {
        throw new Error("OIDC authorization state collision.");
      }
      data.oidcAuthorizationTransactions.push(transaction);
    }, {
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      collections: ["oidcAuthorizationTransactions"],
      locks: [{ collection: "oidcAuthorizationTransactions" }],
    });
    return { state, transaction };
  }

  async consumeOidcAuthorization(
    state: string,
    now = new Date(),
  ): Promise<ConsumedOidcAuthorization> {
    const stateHash = secretHash(state);
    const result = await this.context.mutate((data) => {
      const transaction = data.oidcAuthorizationTransactions.find(
        (candidate) => candidate.stateHash === stateHash,
      );
      if (!transaction || transaction.consumedAt) return undefined;
      if (Date.parse(transaction.expiresAt) <= now.getTime()) {
        delete transaction.protectedPayload;
        transaction.protectedPayloadPrunedAt = now.toISOString();
        return undefined;
      }
      const protectedPayload = transaction.protectedPayload;
      if (!protectedPayload) return undefined;
      transaction.consumedAt = now.toISOString();
      delete transaction.protectedPayload;
      transaction.protectedPayloadPrunedAt = now.toISOString();
      return {
        protectedPayload,
        transaction: OidcAuthorizationTransactionSchema.parse(transaction),
      };
    }, {
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      collections: ["oidcAuthorizationTransactions"],
      locks: [{ collection: "oidcAuthorizationTransactions" }],
    });
    if (!result) throw new Error(invalidAuthorizationState);
    return result;
  }

  async establishTenantMembership(
    input: EstablishTenantMembershipInput,
  ): Promise<TenantMembership> {
    const organizationId = tenantOrganizationId(input.organizationId);
    const now = (input.now ?? new Date()).toISOString();
    const subject = input.subject.trim();
    const membershipId = membershipIdFor(
      organizationId,
      input.issuer,
      subject,
    );
    const candidate = TenantMembershipSchema.parse({
      membershipId,
      organizationId,
      issuer: input.issuer,
      subject,
      displayName: input.displayName,
      email: normalizedEmail(input.email),
      roles: uniqueRoles(input.providerRoles),
      providerRoles: uniqueRoles(input.providerRoles),
      roleSource: "provider",
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastAuthenticatedAt: now,
    });
    return this.context.mutate((data) => {
      const existing = data.tenantMemberships.find(
        (record) => record.membershipId === membershipId
          || (record.organizationId === organizationId
            && record.issuer === candidate.issuer
            && record.subject === candidate.subject),
      );
      if (existing) {
        assertMembershipIdentity(existing, candidate);
        if (existing.status !== "active") {
          throw new Error("Tenant membership is disabled.");
        }
        existing.displayName = candidate.displayName;
        existing.email = candidate.email;
        existing.providerRoles = candidate.providerRoles;
        if (existing.roleSource === "provider") {
          existing.roles = candidate.roles;
        }
        existing.updatedAt = now;
        existing.lastAuthenticatedAt = now;
        return TenantMembershipSchema.parse(existing);
      }
      data.tenantMemberships.push(candidate);
      return candidate;
    }, {
      organizationId,
      collections: ["tenantMemberships"],
      locks: [{
        collection: "tenantMemberships",
        ids: [membershipId],
      }],
    });
  }

  async createPortalSession(
    input: CreatePortalSessionInput,
  ): Promise<IssuedPortalSession> {
    const organizationId = tenantOrganizationId(input.organizationId);
    const membershipId = TenantMembershipIdSchema.parse(input.membershipId);
    const token = portalSessionToken();
    const sessionId = `pss_${randomUUID()}`;
    const now = input.now ?? new Date();
    const idleTimeoutSeconds = boundedInteger(
      input.idleTimeoutSeconds ?? defaultIdleTimeoutSeconds,
      60,
      86_400,
      "Portal idle timeout",
    );
    const absoluteLifetimeSeconds = boundedInteger(
      input.absoluteLifetimeSeconds ?? defaultAbsoluteLifetimeSeconds,
      5 * 60,
      7 * 86_400,
      "Portal absolute lifetime",
    );
    const absoluteExpiresAt = new Date(
      now.getTime() + absoluteLifetimeSeconds * 1_000,
    );
    const session = await this.context.mutate((data) => {
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.membershipId === membershipId,
      );
      if (!membership || membership.status !== "active") {
        throw new Error("An active tenant membership is required.");
      }
      if (data.portalSessions.some(
        (candidate) => candidate.sessionId === sessionId
          || candidate.tokenHash === secretHash(token),
      )) {
        throw new Error("Portal session identity collision.");
      }
      const record = PortalSessionRecordSchema.parse({
        sessionId,
        organizationId,
        membershipId,
        tokenHash: secretHash(token),
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        idleTimeoutSeconds,
        idleExpiresAt: minimumExpiry(
          new Date(now.getTime() + idleTimeoutSeconds * 1_000),
          absoluteExpiresAt,
        ).toISOString(),
        absoluteExpiresAt: absoluteExpiresAt.toISOString(),
        protectedRefreshToken: input.protectedRefreshToken,
        refreshExpiresAt: input.refreshExpiresAt,
      });
      data.portalSessions.push(record);
      return record;
    }, {
      organizationId,
      collections: ["tenantMemberships", "portalSessions"],
      locks: [
        { collection: "tenantMemberships", ids: [membershipId] },
        { collection: "portalSessions", ids: [sessionId] },
      ],
    });
    return { token, session };
  }

  async authenticatePortalSession(
    token: string,
    now = new Date(),
  ): Promise<AuthenticatedPortalIdentity | undefined> {
    if (!/^fps_[A-Za-z0-9_-]{32,160}$/.test(token)) return undefined;
    if (this.context.backend.authenticatePortalSession) {
      const authenticated =
        await this.context.backend.authenticatePortalSession(
          secretHash(token),
          now.toISOString(),
        );
      return authenticated
        ? {
            membership: TenantMembershipSchema.parse(
              authenticated.membership,
            ),
            session: PortalSessionRecordSchema.parse(authenticated.session),
          }
        : undefined;
    }
    const located = await this.locatePortalSession(token);
    if (!located) return undefined;
    return this.context.mutate((data) => {
      const session = data.portalSessions.find(
        (candidate) => candidate.organizationId === located.organizationId
          && candidate.sessionId === located.sessionId
          && candidate.tokenHash === secretHash(token),
      );
      if (!session || session.revokedAt) return undefined;
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === located.organizationId
          && candidate.membershipId === session.membershipId,
      );
      if (!membership || membership.status !== "active") {
        revokeSession(session, now, "membership-disabled");
        return undefined;
      }
      if (sessionExpired(session, now)) {
        revokeSession(session, now, "expired");
        return undefined;
      }
      session.lastSeenAt = now.toISOString();
      session.idleExpiresAt = minimumExpiry(
        new Date(now.getTime() + session.idleTimeoutSeconds * 1_000),
        new Date(session.absoluteExpiresAt),
      ).toISOString();
      return {
        membership: TenantMembershipSchema.parse(membership),
        session: PortalSessionRecordSchema.parse(session),
      };
    }, {
      organizationId: located.organizationId,
      collections: ["tenantMemberships", "portalSessions"],
      locks: [
        {
          collection: "tenantMemberships",
          ids: [located.membershipId],
        },
        {
          collection: "portalSessions",
          ids: [located.sessionId],
        },
      ],
    });
  }

  async findRefreshablePortalSession(
    token: string,
    now = new Date(),
  ): Promise<AuthenticatedPortalIdentity | undefined> {
    if (!/^fps_[A-Za-z0-9_-]{32,160}$/.test(token)) return undefined;
    const tokenHash = secretHash(token);
    if (this.context.backend.findRefreshablePortalSession) {
      const refreshable =
        await this.context.backend.findRefreshablePortalSession(
          tokenHash,
          now.toISOString(),
        );
      return refreshable
        ? {
            membership: TenantMembershipSchema.parse(
              refreshable.membership,
            ),
            session: PortalSessionRecordSchema.parse(
              refreshable.session,
            ),
          }
        : undefined;
    }
    const session = await this.locatePortalSession(token);
    if (!session
      || !session.protectedRefreshToken
      || !session.refreshExpiresAt
      || Date.parse(session.refreshExpiresAt) <= now.getTime()
      || (session.revokedAt
        && session.revocationReason !== "expired")) {
      return undefined;
    }
    const data = await this.context.read({
      organizationId: session.organizationId,
      collections: ["tenantMemberships"],
    });
    const membership = data.tenantMemberships.find(
      (candidate) => candidate.membershipId === session.membershipId
        && candidate.status === "active",
    );
    return membership ? { membership, session } : undefined;
  }

  async renewPortalSession(
    input: RenewPortalSessionInput,
  ): Promise<IssuedPortalSession | undefined> {
    const now = input.now ?? new Date();
    const current = await this.locatePortalSession(input.token);
    if (!current
      || !current.refreshExpiresAt
      || Date.parse(current.refreshExpiresAt) <= now.getTime()) {
      return undefined;
    }
    const idleTimeoutSeconds = boundedInteger(
      input.idleTimeoutSeconds ?? current.idleTimeoutSeconds,
      60,
      86_400,
      "Portal idle timeout",
    );
    const absoluteLifetimeSeconds = boundedInteger(
      input.absoluteLifetimeSeconds ?? defaultAbsoluteLifetimeSeconds,
      5 * 60,
      7 * 86_400,
      "Portal absolute lifetime",
    );
    const refreshLifetimeSeconds = boundedInteger(
      input.refreshLifetimeSeconds,
      60 * 60,
      365 * 86_400,
      "Portal refresh lifetime",
    );
    const token = portalSessionToken();
    const absoluteExpiresAt = new Date(
      now.getTime() + absoluteLifetimeSeconds * 1_000,
    );
    const replacement = PortalSessionRecordSchema.parse({
      sessionId: `pss_${randomUUID()}`,
      organizationId: current.organizationId,
      membershipId: current.membershipId,
      tokenHash: secretHash(token),
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      idleTimeoutSeconds,
      idleExpiresAt: minimumExpiry(
        new Date(now.getTime() + idleTimeoutSeconds * 1_000),
        absoluteExpiresAt,
      ).toISOString(),
      absoluteExpiresAt: absoluteExpiresAt.toISOString(),
      protectedRefreshToken: input.protectedRefreshToken,
      refreshExpiresAt: new Date(
        now.getTime() + refreshLifetimeSeconds * 1_000,
      ).toISOString(),
    });
    if (this.context.backend.renewPortalSession) {
      const membership = await this.context.backend.renewPortalSession({
        tokenHash: secretHash(input.token),
        now: now.toISOString(),
        replacement,
      });
      return membership
        ? {
            token,
            session: replacement,
          }
        : undefined;
    }
    const renewed = await this.context.mutate((data) => {
      const session = data.portalSessions.find(
        (candidate) => candidate.sessionId === current.sessionId
          && candidate.tokenHash === secretHash(input.token),
      );
      if (!session
        || (session.revokedAt
          && session.revocationReason !== "expired")
        || !session.protectedRefreshToken
        || !session.refreshExpiresAt
        || Date.parse(session.refreshExpiresAt) <= now.getTime()) {
        return false;
      }
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === session.organizationId
          && candidate.membershipId === session.membershipId
          && candidate.status === "active",
      );
      if (!membership) return false;
      revokeSession(session, now, "rotated", undefined, replacement.sessionId);
      data.portalSessions.push(replacement);
      return true;
    }, {
      organizationId: current.organizationId,
      collections: ["tenantMemberships", "portalSessions"],
      locks: [
        {
          collection: "tenantMemberships",
          ids: [current.membershipId],
        },
        {
          collection: "portalSessions",
          ids: [current.sessionId, replacement.sessionId],
        },
      ],
    });
    return renewed ? { token, session: replacement } : undefined;
  }

  async rotatePortalSession(
    token: string,
    now = new Date(),
  ): Promise<IssuedPortalSession | undefined> {
    const located = await this.locatePortalSession(token);
    if (!located) return undefined;
    const nextToken = portalSessionToken();
    const nextSessionId = `pss_${randomUUID()}`;
    const next = await this.context.mutate((data) => {
      const current = data.portalSessions.find(
        (candidate) => candidate.organizationId === located.organizationId
          && candidate.sessionId === located.sessionId
          && candidate.tokenHash === secretHash(token),
      );
      if (!current || current.revokedAt || sessionExpired(current, now)) {
        if (current && !current.revokedAt) {
          revokeSession(current, now, "expired");
        }
        return undefined;
      }
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === located.organizationId
          && candidate.membershipId === current.membershipId,
      );
      if (!membership || membership.status !== "active") {
        revokeSession(current, now, "membership-disabled");
        return undefined;
      }
      if (data.portalSessions.some(
        (candidate) => candidate.sessionId === nextSessionId
          || candidate.tokenHash === secretHash(nextToken),
      )) {
        throw new Error("Portal session identity collision.");
      }
      const absoluteExpiresAt = new Date(current.absoluteExpiresAt);
      const replacement = PortalSessionRecordSchema.parse({
        sessionId: nextSessionId,
        organizationId: current.organizationId,
        membershipId: current.membershipId,
        tokenHash: secretHash(nextToken),
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        idleTimeoutSeconds: current.idleTimeoutSeconds,
        idleExpiresAt: minimumExpiry(
          new Date(now.getTime() + current.idleTimeoutSeconds * 1_000),
          absoluteExpiresAt,
        ).toISOString(),
        absoluteExpiresAt: current.absoluteExpiresAt,
        protectedRefreshToken: current.protectedRefreshToken,
        refreshExpiresAt: current.refreshExpiresAt,
      });
      revokeSession(
        current,
        now,
        "rotated",
        undefined,
        replacement.sessionId,
      );
      data.portalSessions.push(replacement);
      return replacement;
    }, {
      organizationId: located.organizationId,
      collections: ["tenantMemberships", "portalSessions"],
      locks: [
        {
          collection: "tenantMemberships",
          ids: [located.membershipId],
        },
        {
          collection: "portalSessions",
          ids: [located.sessionId, nextSessionId],
        },
      ],
    });
    return next ? { token: nextToken, session: next } : undefined;
  }

  async revokePortalSession(
    organizationIdInput: string,
    sessionId: string,
    actor: string,
    reason: PortalSessionRecord["revocationReason"] = "administrator",
    now = new Date(),
  ): Promise<boolean> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    return this.context.mutate((data) => {
      const session = data.portalSessions.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.sessionId === sessionId,
      );
      if (!session || session.revokedAt) return false;
      revokeSession(session, now, reason, actor);
      return true;
    }, {
      organizationId,
      collections: ["portalSessions"],
      locks: [{ collection: "portalSessions", ids: [sessionId] }],
    });
  }

  async disableTenantMembership(
    organizationIdInput: string,
    membershipIdInput: string,
    actor: string,
    now = new Date(),
  ): Promise<TenantMembership | undefined> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    const membershipId = TenantMembershipIdSchema.parse(membershipIdInput);
    return this.context.mutate((data) => {
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.membershipId === membershipId,
      );
      if (!membership) return undefined;
      if (membership.status !== "disabled") {
        if (membership.roles.includes("tenant-admin")) {
          assertTenantAdminRemains(data.tenantMemberships, membership);
        }
        membership.status = "disabled";
        membership.disabledAt = now.toISOString();
        membership.disabledBy = actor;
        membership.updatedAt = now.toISOString();
      }
      for (const session of data.portalSessions) {
        if (session.organizationId === organizationId
          && session.membershipId === membershipId
          && !session.revokedAt) {
          revokeSession(
            session,
            now,
            "membership-disabled",
            actor,
          );
        }
      }
      for (const device of data.mobileDevices) {
        if (device.organizationId === organizationId
          && device.userId === `oidc:${membershipId}`) {
          device.enabled = false;
        }
      }
      return TenantMembershipSchema.parse(membership);
    }, {
      organizationId,
      collections: ["tenantMemberships", "portalSessions", "mobileDevices"],
      locks: [
        { collection: "tenantMemberships", ids: [membershipId] },
        { collection: "portalSessions" },
        { collection: "mobileDevices" },
      ],
    });
  }

  async setTenantMembershipRoles(
    organizationIdInput: string,
    membershipIdInput: string,
    rolesInput: PortalRole[],
    _actor: string,
    now = new Date(),
  ): Promise<TenantMembership | undefined> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    const membershipId = TenantMembershipIdSchema.parse(membershipIdInput);
    const roles = uniqueRoles(rolesInput);
    return this.context.mutate((data) => {
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.membershipId === membershipId,
      );
      if (!membership) return undefined;
      if (membership.roles.includes("tenant-admin")
        && !roles.includes("tenant-admin")) {
        assertTenantAdminRemains(data.tenantMemberships, membership);
      }
      membership.roles = roles;
      membership.roleSource = "broker";
      membership.updatedAt = now.toISOString();
      return TenantMembershipSchema.parse(membership);
    }, {
      organizationId,
      collections: ["tenantMemberships"],
      locks: [{ collection: "tenantMemberships" }],
    });
  }

  async restoreTenantMembershipProviderRoles(
    organizationIdInput: string,
    membershipIdInput: string,
    _actor: string,
    now = new Date(),
  ): Promise<TenantMembership | undefined> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    const membershipId = TenantMembershipIdSchema.parse(membershipIdInput);
    return this.context.mutate((data) => {
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.membershipId === membershipId,
      );
      if (!membership) return undefined;
      const providerRoles = uniqueRoles(
        membership.providerRoles ?? membership.roles,
      );
      if (membership.roles.includes("tenant-admin")
        && !providerRoles.includes("tenant-admin")) {
        assertTenantAdminRemains(data.tenantMemberships, membership);
      }
      membership.roles = providerRoles;
      membership.providerRoles = providerRoles;
      membership.roleSource = "provider";
      membership.updatedAt = now.toISOString();
      return TenantMembershipSchema.parse(membership);
    }, {
      organizationId,
      collections: ["tenantMemberships"],
      locks: [{ collection: "tenantMemberships" }],
    });
  }

  async enableTenantMembership(
    organizationIdInput: string,
    membershipIdInput: string,
    _actor: string,
    now = new Date(),
  ): Promise<TenantMembership | undefined> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    const membershipId = TenantMembershipIdSchema.parse(membershipIdInput);
    return this.context.mutate((data) => {
      const membership = data.tenantMemberships.find(
        (candidate) => candidate.organizationId === organizationId
          && candidate.membershipId === membershipId,
      );
      if (!membership) return undefined;
      membership.status = "active";
      delete membership.disabledAt;
      delete membership.disabledBy;
      membership.updatedAt = now.toISOString();
      return TenantMembershipSchema.parse(membership);
    }, {
      organizationId,
      collections: ["tenantMemberships"],
      locks: [{ collection: "tenantMemberships", ids: [membershipId] }],
    });
  }

  async listTenantMemberships(
    organizationIdInput: string,
  ): Promise<TenantMembership[]> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    const data = await this.context.read({
      organizationId,
      collections: ["tenantMemberships"],
    });
    return data.tenantMemberships
      .filter((candidate) => candidate.organizationId === organizationId)
      .map((candidate) => TenantMembershipSchema.parse(candidate))
      .sort((left, right) =>
        left.displayName.localeCompare(right.displayName)
        || left.membershipId.localeCompare(right.membershipId));
  }

  async listPortalSessions(
    organizationIdInput: string,
    membershipId?: string,
  ): Promise<PortalSessionRecord[]> {
    const organizationId = tenantOrganizationId(organizationIdInput);
    if (membershipId) TenantMembershipIdSchema.parse(membershipId);
    const data = await this.context.read({
      organizationId,
      collections: ["portalSessions"],
    });
    return data.portalSessions
      .filter((candidate) => candidate.organizationId === organizationId
        && (!membershipId || candidate.membershipId === membershipId))
      .map((candidate) => PortalSessionRecordSchema.parse(candidate))
      .sort((left, right) =>
        right.createdAt.localeCompare(left.createdAt)
        || left.sessionId.localeCompare(right.sessionId));
  }

  private async locatePortalSession(
    token: string,
  ): Promise<PortalSessionRecord | undefined> {
    if (!/^fps_[A-Za-z0-9_-]{32,160}$/.test(token)) return undefined;
    const tokenHash = secretHash(token);
    const session = await this.context.findPortalSessionByTokenHash(tokenHash);
    return session
      ? PortalSessionRecordSchema.parse(session)
      : undefined;
  }
}

function membershipIdFor(
  organizationId: string,
  issuer: string,
  subject: string,
): string {
  return `mem_${secretHash(
    `${organizationId}\u0000${issuer}\u0000${subject}`,
  )}`;
}

function tenantOrganizationId(value: string): string {
  const parsed = OrganizationIdSchema.parse(value);
  if (parsed === AUTHENTICATION_ORGANIZATION_ID) {
    throw new Error("The broker authentication namespace is not a tenant.");
  }
  return parsed;
}

function assertMembershipIdentity(
  existing: TenantMembership,
  candidate: TenantMembership,
): void {
  if (existing.organizationId !== candidate.organizationId
    || existing.issuer !== candidate.issuer
    || existing.subject !== candidate.subject) {
    throw new Error("Tenant membership identity conflict.");
  }
}

function normalizedEmail(value: string | undefined): string | undefined {
  const candidate = value?.trim().toLowerCase();
  return candidate || undefined;
}

function uniqueRoles(roles: PortalRole[]): PortalRole[] {
  const unique = [...new Set(roles)];
  if (!unique.length) return ["viewer"];
  return unique.sort();
}

function assertTenantAdminRemains(
  memberships: TenantMembership[],
  changing: TenantMembership,
): void {
  const anotherAdministrator = memberships.some(
    (candidate) => candidate.organizationId === changing.organizationId
      && candidate.membershipId !== changing.membershipId
      && candidate.status === "active"
      && candidate.roles.includes("tenant-admin"),
  );
  if (!anotherAdministrator) {
    throw new Error(
      "A tenant must retain at least one active administrator.",
    );
  }
}

function portalSessionToken(): string {
  return `fps_${randomBytes(32).toString("base64url")}`;
}

function sessionExpired(
  session: PortalSessionRecord,
  now: Date,
): boolean {
  return Date.parse(session.idleExpiresAt) <= now.getTime()
    || Date.parse(session.absoluteExpiresAt) <= now.getTime();
}

function revokeSession(
  session: PortalSessionRecord,
  now: Date,
  reason: NonNullable<PortalSessionRecord["revocationReason"]>,
  actor?: string,
  replacedBySessionId?: string,
): void {
  session.revokedAt = now.toISOString();
  session.revocationReason = reason;
  session.revokedBy = actor;
  session.replacedBySessionId = replacedBySessionId;
  if (reason !== "expired") {
    delete session.protectedRefreshToken;
    delete session.refreshExpiresAt;
  }
  PortalSessionRecordSchema.parse(session);
}

function minimumExpiry(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right;
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (!Number.isSafeInteger(value)
    || value < minimum
    || value > maximum) {
    throw new Error(
      `${name} must be an integer from ${minimum} through ${maximum}.`,
    );
  }
  return value;
}
