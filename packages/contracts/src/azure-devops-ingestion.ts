import { z } from "zod";
import { OrganizationIdSchema } from "./fabric-core.js";

const Timestamp = z.string().datetime({ offset: true });
const BoundedId = z.string().trim().min(1).max(160);
const BoundedValue = z.string().trim().min(1).max(240);

export const AzureDevOpsAccountIdSchema = z.string()
  .regex(/^azure_devops_account_[A-Za-z0-9_.-]{1,120}$/);
export const AzureDevOpsSourceIdSchema = z.string()
  .regex(/^azure_devops_source_[A-Za-z0-9_.-]{1,120}$/);
export const AzureDevOpsFilterIdSchema = z.string()
  .regex(/^azure_devops_filter_[A-Za-z0-9_.-]{1,120}$/);
export const AzureDevOpsCredentialIdSchema = z.string()
  .regex(/^azure_devops_credential_[A-Za-z0-9_.-]{1,120}$/);

export const AzureDevOpsRoutingTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("repository"),
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }).strict(),
  z.object({
    kind: z.literal("service"),
    service: z.string().trim().min(1).max(160),
  }).strict(),
]);
export type AzureDevOpsRoutingTarget = z.infer<
  typeof AzureDevOpsRoutingTargetSchema
>;

const ValueList = z.array(BoundedValue).max(100).default([]);
const RegexPattern = z.string().trim().min(1).max(500);
export const AzureDevOpsEnvironmentSchema = z.enum(["production", "staging"])
  .default("production");
export type AzureDevOpsEnvironment = z.infer<typeof AzureDevOpsEnvironmentSchema>;

export const AzureDevOpsFilterSchema = z.object({
  id: AzureDevOpsFilterIdSchema,
  label: z.string().trim().min(1).max(160),
  enabled: z.boolean().default(true),
  environment: AzureDevOpsEnvironmentSchema,
  workItemTypes: ValueList,
  states: ValueList,
  assignees: ValueList,
  tags: ValueList,
  titlePattern: RegexPattern.optional(),
  bodyPattern: RegexPattern.optional(),
  target: AzureDevOpsRoutingTargetSchema,
}).strict().superRefine((filter, context) => {
  if (
    filter.workItemTypes.length === 0
    && filter.states.length === 0
    && filter.assignees.length === 0
    && filter.tags.length === 0
    && !filter.titlePattern
    && !filter.bodyPattern
  ) {
    context.addIssue({
      code: "custom",
      path: ["tags"],
      message: "At least one work-item filter condition is required.",
    });
  }
  for (const [field, pattern] of [
    ["titlePattern", filter.titlePattern],
    ["bodyPattern", filter.bodyPattern],
  ] as const) {
    if (!pattern) continue;
    try {
      new RegExp(pattern, "iu");
    } catch {
      context.addIssue({
        code: "custom",
        path: [field],
        message: "Enter a valid regular expression.",
      });
    }
  }
});
export type AzureDevOpsFilter = z.infer<typeof AzureDevOpsFilterSchema>;

export const AzureDevOpsAccountSchema = z.object({
  id: AzureDevOpsAccountIdSchema,
  label: z.string().trim().min(1).max(160),
  organization: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,119}$/),
  credentialId: AzureDevOpsCredentialIdSchema.optional(),
  providerRegistrationId: z.string().regex(/^prg_[\w.-]+$/).max(160),
  enabled: z.boolean().default(true),
}).strict();
export type AzureDevOpsAccount = z.infer<typeof AzureDevOpsAccountSchema>;

export const AzureDevOpsSourceSchema = z.object({
  id: AzureDevOpsSourceIdSchema,
  label: z.string().trim().min(1).max(160),
  accountId: AzureDevOpsAccountIdSchema,
  project: z.string().trim().min(1).max(240),
  filterIds: z.array(AzureDevOpsFilterIdSchema).max(200).default([]),
  outboundWorkItemType: BoundedValue.default("Issue"),
  stateMapping: z.object({
    open: BoundedValue.default("New"),
    active: BoundedValue.default("Active"),
    blocked: BoundedValue.default("Active"),
    closed: BoundedValue.default("Closed"),
  }).strict().default({
    open: "New",
    active: "Active",
    blocked: "Active",
    closed: "Closed",
  }),
  pollIntervalSeconds: z.number().int().min(5).max(86_400).default(60),
  enabled: z.boolean().default(true),
}).strict();
export type AzureDevOpsSource = z.infer<typeof AzureDevOpsSourceSchema>;

export const AzureDevOpsIngestionConfigurationSchema = z.object({
  accounts: z.array(AzureDevOpsAccountSchema).max(50).default([]),
  sources: z.array(AzureDevOpsSourceSchema).max(200).default([]),
  filters: z.array(AzureDevOpsFilterSchema).max(500).default([]),
}).strict().superRefine((configuration, context) => {
  const accountIds = new Set(configuration.accounts.map((item) => item.id));
  const sourceIds = new Set(configuration.sources.map((item) => item.id));
  const sourceProjects = new Set(configuration.sources.map((item) =>
    `${item.accountId}\0${item.project.toLocaleLowerCase()}`));
  const filterIds = new Set(configuration.filters.map((item) => item.id));
  if (accountIds.size !== configuration.accounts.length) {
    context.addIssue({ code: "custom", path: ["accounts"], message: "Azure DevOps account identifiers must be unique." });
  }
  if (sourceIds.size !== configuration.sources.length) {
    context.addIssue({ code: "custom", path: ["sources"], message: "Azure DevOps source identifiers must be unique." });
  }
  if (sourceProjects.size !== configuration.sources.length) {
    context.addIssue({ code: "custom", path: ["sources"], message: "Each Azure DevOps account and project can have only one monitor." });
  }
  if (filterIds.size !== configuration.filters.length) {
    context.addIssue({ code: "custom", path: ["filters"], message: "Azure DevOps filter identifiers must be unique." });
  }
  for (const [index, source] of configuration.sources.entries()) {
    if (!accountIds.has(source.accountId)) {
      context.addIssue({ code: "custom", path: ["sources", index, "accountId"], message: "Azure DevOps source references an unknown account." });
    }
    for (const filterId of source.filterIds) {
      if (!filterIds.has(filterId)) {
        context.addIssue({ code: "custom", path: ["sources", index, "filterIds"], message: `Azure DevOps source references unknown filter ${filterId}.` });
      }
    }
  }
});
export type AzureDevOpsIngestionConfiguration = z.infer<
  typeof AzureDevOpsIngestionConfigurationSchema
>;

export const AzureDevOpsHealthSchema = z.object({
  state: z.enum(["unknown", "healthy", "degraded", "failed"]),
  detail: z.string().trim().max(1_000).optional(),
  consecutiveFailures: z.number().int().nonnegative().default(0),
  lastCheckedAt: Timestamp.optional(),
  lastSuccessfulPollAt: Timestamp.optional(),
}).strict();

export const AzureDevOpsSourceStateSchema = z.object({
  organizationId: OrganizationIdSchema,
  sourceId: AzureDevOpsSourceIdSchema,
  changedSince: Timestamp.optional(),
  reconciliationVersion: z.number().int().nonnegative().default(0),
  reconciliationFingerprint: z.string().trim().max(128).optional(),
  health: AzureDevOpsHealthSchema,
  leaseOwner: z.string().trim().max(160).optional(),
  leaseExpiresAt: Timestamp.optional(),
  updatedAt: Timestamp,
}).strict();
export type AzureDevOpsSourceState = z.infer<
  typeof AzureDevOpsSourceStateSchema
>;

export const AzureDevOpsCredentialRecordSchema = z.object({
  organizationId: OrganizationIdSchema,
  id: AzureDevOpsCredentialIdSchema,
  accountId: AzureDevOpsAccountIdSchema,
  ciphertext: z.string().trim().min(1).max(32_768),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  revokedAt: Timestamp.optional(),
  lastVerifiedAt: Timestamp.optional(),
}).strict();
export type AzureDevOpsCredentialRecord = z.infer<
  typeof AzureDevOpsCredentialRecordSchema
>;

export const AzureDevOpsCredentialSummarySchema = AzureDevOpsCredentialRecordSchema
  .omit({ ciphertext: true });
export type AzureDevOpsCredentialSummary = z.infer<
  typeof AzureDevOpsCredentialSummarySchema
>;

export const AzureDevOpsWorkItemSnapshotSchema = z.object({
  id: z.number().int().positive(),
  revision: z.number().int().positive(),
  url: z.string().url(),
  title: z.string().trim().min(1).max(1_000),
  body: z.string().max(200_000).default(""),
  workItemType: z.string().trim().min(1).max(240),
  state: z.string().trim().min(1).max(240),
  assignedTo: z.string().trim().max(320).optional(),
  tags: z.array(BoundedValue).max(200).default([]),
  changedAt: Timestamp,
  createdAt: Timestamp,
}).strict();
export type AzureDevOpsWorkItemSnapshot = z.infer<
  typeof AzureDevOpsWorkItemSnapshotSchema
>;

export const AzureDevOpsIntakeRecordSchema = z.object({
  id: z.string().regex(/^azure_devops_intake_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  accountId: AzureDevOpsAccountIdSchema,
  sourceId: AzureDevOpsSourceIdSchema,
  project: z.string().trim().min(1).max(240),
  workItem: AzureDevOpsWorkItemSnapshotSchema,
  filterId: AzureDevOpsFilterIdSchema,
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  incidentId: BoundedId,
  firstSeenAt: Timestamp,
  updatedAt: Timestamp,
}).strict();
export type AzureDevOpsIntakeRecord = z.infer<
  typeof AzureDevOpsIntakeRecordSchema
>;

export const AzureDevOpsIncidentMetadataSchema = z.object({
  accountId: AzureDevOpsAccountIdSchema,
  sourceId: AzureDevOpsSourceIdSchema.optional(),
  project: z.string().trim().min(1).max(240),
  workItemId: z.number().int().positive(),
  workItemUrl: z.string().url(),
  revision: z.number().int().positive(),
  workItemType: z.string().trim().min(1).max(240),
  remoteState: z.string().trim().min(1).max(240),
  assignedTo: z.string().trim().max(320).optional(),
  tags: z.array(BoundedValue).max(200).default([]),
  filterId: AzureDevOpsFilterIdSchema.optional(),
}).strict();
export type AzureDevOpsIncidentMetadata = z.infer<
  typeof AzureDevOpsIncidentMetadataSchema
>;

export const AzureDevOpsWorkItemLinkSchema = z.object({
  organizationId: OrganizationIdSchema,
  id: z.string().regex(/^azure_devops_link_[A-Za-z0-9_.-]{1,160}$/),
  accountId: AzureDevOpsAccountIdSchema,
  sourceId: AzureDevOpsSourceIdSchema.optional(),
  project: z.string().trim().min(1).max(240),
  workItemId: z.number().int().positive(),
  incidentId: BoundedId,
  revision: z.number().int().positive(),
  remoteState: z.string().trim().min(1).max(240),
  lastIncidentState: z.enum(["open", "active", "blocked", "closed"]),
  lastSyncedAt: Timestamp,
  updatedAt: Timestamp,
}).strict();
export type AzureDevOpsWorkItemLink = z.infer<
  typeof AzureDevOpsWorkItemLinkSchema
>;
