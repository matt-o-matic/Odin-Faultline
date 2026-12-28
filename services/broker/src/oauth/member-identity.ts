import {
  PortalRoleSchema,
  type PortalRole,
  type TenantMembership,
} from "@faultline/contracts";
import type { PortalSession } from "../auth.js";
import type { OidcPortalAuth } from "../oidc-auth.js";
import type { BrokerStore } from "../store.js";
import type { McpApprovedMember, McpGrantDocument } from "./oauth-store.js";

/**
 * Who an MCP grant acts as. Grants never cache authority: every token
 * exchange, refresh, and MCP call re-resolves the member, and refreshes also
 * re-validate the grant's own upstream identity-provider credential.
 */
export interface McpIdentityProvider {
  readonly mode: "oidc" | "local";
  /** The member's current active identity, or undefined when disabled or missing. */
  currentMember(grant: Pick<McpGrantDocument, "organizationId" | "userId" | "membershipId" | "displayName">): Promise<McpApprovedMember | undefined>;
  /**
   * Sends the browser through the identity provider to obtain an upstream
   * credential owned by this grant alone. Absent in local compatibility mode.
   */
  upstreamLinkUrl?(linkId: string): Promise<string>;
  /** Refreshes the grant's upstream credential and the member it proves. */
  refreshUpstream?(grant: McpGrantDocument): Promise<
    | { protectedUpstreamToken: string; member: McpApprovedMember }
    | "revoked"
    | "unavailable"
  >;
}

export function memberFromSession(session: PortalSession): McpApprovedMember {
  return {
    userId: session.userId,
    membershipId: session.userId.startsWith("oidc:") ? session.userId.slice("oidc:".length) : undefined,
    organizationId: session.organizationId,
    displayName: session.displayName,
    roles: normalizedRoles(session.roles),
  };
}

export function memberFromMembership(membership: TenantMembership): McpApprovedMember {
  return {
    userId: `oidc:${membership.membershipId}`,
    membershipId: membership.membershipId,
    organizationId: membership.organizationId,
    displayName: membership.displayName,
    roles: normalizedRoles(membership.roles),
  };
}

export function normalizedRoles(roles: readonly string[]): PortalRole[] {
  return [...new Set(roles.flatMap((role) => {
    const parsed = PortalRoleSchema.safeParse(role);
    return parsed.success ? [parsed.data] : [];
  }))].sort();
}

export function sameRoles(left: readonly string[], right: readonly string[]): boolean {
  const a = normalizedRoles(left);
  const b = normalizedRoles(right);
  return a.length === b.length && a.every((role, index) => role === b[index]);
}

export class OidcMcpIdentityProvider implements McpIdentityProvider {
  readonly mode = "oidc" as const;

  constructor(
    private readonly store: Pick<BrokerStore, "listTenantMemberships">,
    private readonly oidc: OidcPortalAuth,
  ) {}

  async currentMember(grant: Pick<McpGrantDocument, "organizationId" | "membershipId">): Promise<McpApprovedMember | undefined> {
    if (!grant.membershipId) return undefined;
    const membership = (await this.store.listTenantMemberships(grant.organizationId))
      .find((candidate) => candidate.membershipId === grant.membershipId);
    return membership?.status === "active" ? memberFromMembership(membership) : undefined;
  }

  upstreamLinkUrl(linkId: string): Promise<string> {
    return this.oidc.upstreamLinkAuthorizationUrl(linkId);
  }

  async refreshUpstream(grant: McpGrantDocument) {
    if (!grant.protectedUpstreamToken || !grant.membershipId) return "revoked" as const;
    try {
      const refreshed = await this.oidc.refreshDelegatedIdentity(
        grant.protectedUpstreamToken,
        grant.organizationId,
        grant.membershipId,
      );
      return refreshed
        ? {
            protectedUpstreamToken: refreshed.protectedRefreshToken,
            member: memberFromMembership(refreshed.membership),
          }
        : "revoked" as const;
    } catch (error) {
      // An OAuth error response (invalid_grant and the like) means the
      // identity provider refused this credential; anything else is an
      // outage that must not destroy the grant.
      return typeof error === "object" && error !== null && "error" in error
        && typeof error.error === "string"
        ? "revoked" as const
        : "unavailable" as const;
    }
  }
}

/**
 * Local compatibility mode has one self-contained administrator and no
 * identity provider, so the member is fixed for the life of the grant.
 */
export class LocalMcpIdentityProvider implements McpIdentityProvider {
  readonly mode = "local" as const;

  constructor(private readonly configured: () => Promise<boolean>) {}

  async currentMember(grant: Pick<McpGrantDocument, "organizationId" | "userId" | "displayName">): Promise<McpApprovedMember | undefined> {
    if (!grant.userId.startsWith("local:") || !await this.configured()) return undefined;
    return {
      userId: grant.userId,
      organizationId: grant.organizationId,
      displayName: grant.displayName,
      roles: ["tenant-admin"],
    };
  }
}
