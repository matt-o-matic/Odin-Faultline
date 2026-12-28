import { z } from "zod";
import { OrganizationIdSchema } from "./fabric.js";

export const AUTHENTICATION_ORGANIZATION_ID =
  "org_faultline_authentication";

export const PortalRoleSchema = z.enum([
  "tenant-admin",
  "operator",
  "approver",
  "viewer",
]);
export type PortalRole = z.infer<typeof PortalRoleSchema>;

export const PortalPermissionSchema = z.enum([
  "incidents:view",
  "incidents:acknowledge",
  "incidents:suppress",
  "investigations:view",
  "investigations:manage",
  "investigations:cleanup",
  "approvals:view",
  "approvals:issue-publication",
  "approvals:change-request-publication",
  "agents:view",
  "agents:manage",
  "devices:view",
  "devices:manage",
  "configuration:view",
  "configuration:manage",
  "monitor-configuration:manage",
  "repository-routing:manage",
  "commands:view",
  "commands:create",
  "audit:view",
  "artifacts:view",
  "artifacts:download",
  "operations:observe",
  "operations:execute",
  "mutations:manage",
  "memberships:manage",
  "releases:view",
  "releases:manage",
  "notifications:manage",
  "email-intake:manage",
  "realtime:subscribe",
]);
export type PortalPermission = z.infer<
  typeof PortalPermissionSchema
>;

const viewerPermissions: PortalPermission[] = [
  "incidents:view",
  "investigations:view",
  "approvals:view",
  "agents:view",
  "devices:view",
  "configuration:view",
  "commands:view",
  "audit:view",
  "artifacts:view",
  "releases:view",
  "notifications:manage",
  "realtime:subscribe",
];

export const PortalRolePermissions: Readonly<
  Record<PortalRole, readonly PortalPermission[]>
> = {
  viewer: viewerPermissions,
  approver: [
    ...viewerPermissions,
    "approvals:issue-publication",
    "approvals:change-request-publication",
    "artifacts:download",
  ],
  operator: [
    ...viewerPermissions,
    "incidents:acknowledge",
    "incidents:suppress",
    "investigations:manage",
    "approvals:issue-publication",
    "approvals:change-request-publication",
    "commands:create",
    "artifacts:download",
    "operations:observe",
    "operations:execute",
  ],
  "tenant-admin": PortalPermissionSchema.options,
};

export function portalRolesAllow(
  roles: readonly string[],
  permissions: readonly PortalPermission[],
): boolean {
  const granted = new Set(
    roles.flatMap((role) => {
      const parsed = PortalRoleSchema.safeParse(role);
      return parsed.success
        ? PortalRolePermissions[parsed.data]
        : [];
    }),
  );
  return permissions.some((permission) => granted.has(permission));
}

export const TenantMembershipIdSchema = z.string()
  .regex(/^mem_[A-Za-z0-9_-]{20,160}$/)
  .max(164);
export type TenantMembershipId = z.infer<
  typeof TenantMembershipIdSchema
>;

export const TenantMembershipSchema = z.object({
  membershipId: TenantMembershipIdSchema,
  organizationId: OrganizationIdSchema.refine(
    (value) => value !== AUTHENTICATION_ORGANIZATION_ID,
    "The broker authentication namespace is not a tenant.",
  ),
  issuer: z.string().url().max(2_048),
  subject: z.string().trim().min(1).max(512),
  displayName: z.string().trim().min(1).max(160),
  email: z.string().email().max(320).optional(),
  roles: z.array(PortalRoleSchema).min(1).max(4),
  providerRoles: z.array(PortalRoleSchema)
    .min(1)
    .max(4)
    .optional(),
  roleSource: z.enum(["provider", "broker"]),
  status: z.enum(["active", "disabled"]),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  lastAuthenticatedAt: z.string().datetime({ offset: true }),
  disabledAt: z.string().datetime({ offset: true }).optional(),
  disabledBy: z.string().trim().min(1).max(160).optional(),
}).strict().superRefine((membership, context) => {
  if (membership.status === "active"
    && (membership.disabledAt || membership.disabledBy)) {
    context.addIssue({
      code: "custom",
      path: ["status"],
      message: "An active membership cannot carry disable metadata.",
    });
  }
  if (membership.status === "disabled" && !membership.disabledAt) {
    context.addIssue({
      code: "custom",
      path: ["disabledAt"],
      message: "A disabled membership must record when it was disabled.",
    });
  }
  if (new Set(membership.roles).size !== membership.roles.length) {
    context.addIssue({
      code: "custom",
      path: ["roles"],
      message: "Membership roles must be unique.",
    });
  }
  if (membership.providerRoles
    && new Set(membership.providerRoles).size
      !== membership.providerRoles.length) {
    context.addIssue({
      code: "custom",
      path: ["providerRoles"],
      message: "Provider membership roles must be unique.",
    });
  }
});
export type TenantMembership = z.infer<typeof TenantMembershipSchema>;

export const TenantMembershipRoleUpdateSchema = z.object({
  roles: z.array(PortalRoleSchema).min(1).max(4),
}).strict().superRefine((value, context) => {
  if (new Set(value.roles).size !== value.roles.length) {
    context.addIssue({
      code: "custom",
      path: ["roles"],
      message: "Membership roles must be unique.",
    });
  }
});

const Sha256DigestSchema = z.string()
  .regex(/^[A-Za-z0-9_-]{43}$/);

export const OidcAuthorizationIdSchema = z.string()
  .regex(/^oat_[A-Za-z0-9_-]{20,160}$/)
  .max(164);
export type OidcAuthorizationId = z.infer<
  typeof OidcAuthorizationIdSchema
>;

export const OidcAuthorizationTransactionSchema = z.object({
  authorizationId: OidcAuthorizationIdSchema,
  organizationId: z.literal(AUTHENTICATION_ORGANIZATION_ID),
  stateHash: Sha256DigestSchema,
  issuer: z.string().url().max(2_048),
  clientId: z.string().trim().min(1).max(512),
  redirectUri: z.string().url().max(2_048),
  returnTo: z.string()
    .startsWith("/")
    .max(2_048)
    .refine(
      (value) => !value.startsWith("//")
        && !value.includes("\\")
        && !/[\u0000-\u001f\u007f]/.test(value),
      "Return location must be a local absolute path.",
    ),
  protectedPayload: z.string()
    .regex(
      /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{16,8150}$/,
      "Protected authorization payload must be an authenticated sealed value.",
    )
    .max(8_192)
    .optional(),
  protectedPayloadPrunedAt: z.string()
    .datetime({ offset: true })
    .optional(),
  createdAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  consumedAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((transaction, context) => {
  if (Date.parse(transaction.expiresAt)
    <= Date.parse(transaction.createdAt)) {
    context.addIssue({
      code: "custom",
      path: ["expiresAt"],
      message: "Authorization expiry must follow creation.",
    });
  }
  if (!transaction.protectedPayload
    && !transaction.protectedPayloadPrunedAt) {
    context.addIssue({
      code: "custom",
      path: ["protectedPayload"],
      message: "Authorization payload must be present or explicitly pruned.",
    });
  }
  if (transaction.consumedAt && transaction.protectedPayload) {
    context.addIssue({
      code: "custom",
      path: ["protectedPayload"],
      message: "Consumed authorization payload must be removed.",
    });
  }
});
export type OidcAuthorizationTransaction = z.infer<
  typeof OidcAuthorizationTransactionSchema
>;

export const PortalSessionIdSchema = z.string()
  .regex(/^pss_[A-Za-z0-9_-]{20,160}$/)
  .max(164);
export type PortalSessionId = z.infer<typeof PortalSessionIdSchema>;

export const PortalSessionRecordSchema = z.object({
  sessionId: PortalSessionIdSchema,
  organizationId: OrganizationIdSchema.refine(
    (value) => value !== AUTHENTICATION_ORGANIZATION_ID,
    "The broker authentication namespace cannot own a portal session.",
  ),
  membershipId: TenantMembershipIdSchema,
  tokenHash: Sha256DigestSchema,
  createdAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  idleTimeoutSeconds: z.number().int().min(60).max(86_400),
  idleExpiresAt: z.string().datetime({ offset: true }),
  absoluteExpiresAt: z.string().datetime({ offset: true }),
  protectedRefreshToken: z.string().min(32).max(32_768).optional(),
  refreshExpiresAt: z.string().datetime({ offset: true }).optional(),
  revokedAt: z.string().datetime({ offset: true }).optional(),
  revokedBy: z.string().trim().min(1).max(160).optional(),
  revocationReason: z.enum([
    "logout",
    "rotated",
    "expired",
    "membership-disabled",
    "administrator",
    "security-event",
  ]).optional(),
  replacedBySessionId: PortalSessionIdSchema.optional(),
}).strict().superRefine((session, context) => {
  if (Boolean(session.protectedRefreshToken)
    !== Boolean(session.refreshExpiresAt)) {
    context.addIssue({
      code: "custom",
      path: ["protectedRefreshToken"],
      message: "Refresh-token protection and expiry must be stored together.",
    });
  }
  if (session.refreshExpiresAt
    && Date.parse(session.refreshExpiresAt)
      <= Date.parse(session.createdAt)) {
    context.addIssue({
      code: "custom",
      path: ["refreshExpiresAt"],
      message: "Refresh expiry must follow session creation.",
    });
  }
  if (Date.parse(session.idleExpiresAt)
    > Date.parse(session.absoluteExpiresAt)) {
    context.addIssue({
      code: "custom",
      path: ["idleExpiresAt"],
      message: "Idle expiry cannot exceed absolute expiry.",
    });
  }
  if (Date.parse(session.absoluteExpiresAt)
    <= Date.parse(session.createdAt)) {
    context.addIssue({
      code: "custom",
      path: ["absoluteExpiresAt"],
      message: "Absolute expiry must follow session creation.",
    });
  }
  if (session.revokedAt && !session.revocationReason) {
    context.addIssue({
      code: "custom",
      path: ["revocationReason"],
      message: "A revoked session must record a reason.",
    });
  }
  if (!session.revokedAt
    && (session.revocationReason
      || session.revokedBy
      || session.replacedBySessionId)) {
    context.addIssue({
      code: "custom",
      path: ["revokedAt"],
      message: "Session revocation metadata requires a revocation time.",
    });
  }
});
export type PortalSessionRecord = z.infer<
  typeof PortalSessionRecordSchema
>;
