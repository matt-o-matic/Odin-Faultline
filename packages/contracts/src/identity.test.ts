import {
  describe,
  expect,
  it,
} from "vitest";
import {
  AUTHENTICATION_ORGANIZATION_ID,
  OidcAuthorizationTransactionSchema,
  PortalPermissionSchema,
  PortalRolePermissions,
  PortalSessionRecordSchema,
  TenantMembershipSchema,
  portalRolesAllow,
} from "./identity.js";

const now = "2026-07-24T10:00:00.000Z";

describe("identity persistence contracts", () => {
  it("keeps the authentication namespace out of tenant identities", () => {
    const candidate = {
      membershipId: `mem_${"a".repeat(24)}`,
      organizationId: "org_example",
      issuer: "https://identity.example.test",
      subject: "user-1",
      displayName: "Example User",
      roles: ["viewer"],
      roleSource: "provider",
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastAuthenticatedAt: now,
    };
    expect(TenantMembershipSchema.parse(candidate).organizationId)
      .toBe("org_example");
    expect(TenantMembershipSchema.safeParse({
      ...candidate,
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
    }).success).toBe(false);
  });

  it("requires consumed authorization state to discard protected material", () => {
    const candidate = {
      authorizationId: `oat_${"a".repeat(24)}`,
      organizationId: AUTHENTICATION_ORGANIZATION_ID,
      stateHash: "a".repeat(43),
      issuer: "https://identity.example.test",
      clientId: "faultline",
      redirectUri: "https://faultline.example.test/api/auth/callback",
      returnTo: "/incidents",
      protectedPayload: `${"a".repeat(16)}.${"b".repeat(22)}.${"c".repeat(32)}`,
      createdAt: now,
      expiresAt: "2026-07-24T10:10:00.000Z",
    };
    expect(OidcAuthorizationTransactionSchema.parse(candidate))
      .toMatchObject({ returnTo: "/incidents" });
    expect(OidcAuthorizationTransactionSchema.safeParse({
      ...candidate,
      consumedAt: "2026-07-24T10:01:00.000Z",
    }).success).toBe(false);
  });

  it("rejects a session whose idle lifetime exceeds its absolute lifetime", () => {
    const candidate = {
      sessionId: `pss_${"a".repeat(24)}`,
      organizationId: "org_example",
      membershipId: `mem_${"b".repeat(24)}`,
      tokenHash: "b".repeat(43),
      createdAt: now,
      lastSeenAt: now,
      idleTimeoutSeconds: 1_800,
      idleExpiresAt: "2026-07-24T23:00:00.000Z",
      absoluteExpiresAt: "2026-07-24T22:00:00.000Z",
    };
    expect(PortalSessionRecordSchema.safeParse(candidate).success)
      .toBe(false);
  });
});

describe("portal permissions", () => {
  it("maps every permission to tenant admin and bounded lesser roles", () => {
    expect(PortalRolePermissions["tenant-admin"])
      .toEqual(PortalPermissionSchema.options);
    expect(portalRolesAllow(["viewer"], ["incidents:view"]))
      .toBe(true);
    expect(portalRolesAllow(["viewer"], ["incidents:acknowledge"]))
      .toBe(false);
    expect(portalRolesAllow(
      ["approver"],
      ["approvals:issue-publication"],
    ))
      .toBe(true);
    expect(portalRolesAllow(
      ["approver"],
      ["approvals:change-request-publication"],
    ))
      .toBe(true);
    expect(portalRolesAllow(["operator"], ["investigations:manage"]))
      .toBe(true);
    expect(portalRolesAllow(["operator"], ["incidents:suppress"]))
      .toBe(true);
    expect(portalRolesAllow(["viewer"], ["incidents:suppress"]))
      .toBe(false);
    expect(portalRolesAllow(["operator"], ["email-intake:manage"]))
      .toBe(false);
    expect(portalRolesAllow(["operator"], ["configuration:manage"]))
      .toBe(false);
    expect(portalRolesAllow(
      ["operator"],
      ["monitor-configuration:manage"],
    )).toBe(false);
    expect(portalRolesAllow(
      ["operator"],
      ["repository-routing:manage"],
    )).toBe(false);
    expect(portalRolesAllow(["operator"], ["mutations:manage"]))
      .toBe(false);
    expect(portalRolesAllow(["unknown"], ["incidents:view"]))
      .toBe(false);
  });
});
