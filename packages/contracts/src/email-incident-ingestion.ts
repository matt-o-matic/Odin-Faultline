import { z } from "zod";
import { OrganizationIdSchema, RepositoryRefSchema } from "./fabric-core.js";

const Id = z.string().trim().min(1).max(160);
const Timestamp = z.string().datetime({ offset: true });
export const EmailAccountIdSchema = z.string().regex(/^email_account_[A-Za-z0-9_.-]{1,120}$/);

export const EmailAdapterIdSchema = z.enum(["imap", "gmail", "microsoft-365"]);
export type EmailAdapterId = z.infer<typeof EmailAdapterIdSchema>;

export const EmailCategorySchema = z.enum([
  "spam",
  "bug-frontend",
  "bug-backend",
  "feature-request",
  "general-feedback",
]);
export type EmailCategory = z.infer<typeof EmailCategorySchema>;

export const EmailMessageDispositionSchema = z.enum([
  "actionable",
  "conversation-update",
  "discussion-only",
  "spam",
]);
export type EmailMessageDisposition = z.infer<typeof EmailMessageDispositionSchema>;

export const EmailRoutingTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("repository"),
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }).strict(),
  z.object({
    kind: z.literal("service"),
    service: z.string().trim().min(1).max(160),
  }).strict(),
]);
export type EmailRoutingTarget = z.infer<typeof EmailRoutingTargetSchema>;

const EmailPatternSchema = z.string().trim().min(1).max(500);
export const EmailAddressPatternSchema = z.string().min(3).max(320).superRefine((pattern, context) => {
  if (/\s|[\u0000-\u001f\u007f]/u.test(pattern)) {
    context.addIssue({ code: "custom", message: "Email patterns cannot contain whitespace or control characters." });
    return;
  }
  if ((pattern.match(/@/gu) ?? []).length !== 1) {
    context.addIssue({ code: "custom", message: "Email patterns must contain exactly one @." });
    return;
  }
  const [localPart = "", domain = ""] = pattern.split("@");
  if (
    localPart.length === 0
    || localPart.length > 64
    || !/^[A-Za-z0-9._%+*-]+$/u.test(localPart)
    || localPart.startsWith(".")
    || localPart.endsWith(".")
    || localPart.includes("..")
  ) {
    context.addIssue({ code: "custom", message: "Email patterns must use a conservative local-part with * as the only wildcard." });
  }
  if (
    domain.length === 0
    || domain.length > 255
    || !/^[A-Za-z0-9.*-]+$/u.test(domain)
    || domain.startsWith(".")
    || domain.endsWith(".")
    || domain.includes("..")
    || domain.split(".").some((label) => label.startsWith("-") || label.endsWith("-"))
  ) {
    context.addIssue({ code: "custom", message: "Email patterns must use a conservative domain with * as the only wildcard." });
  }
});
const EmailAddressPatternListSchema = z.array(EmailAddressPatternSchema).max(50).default([]);

export const EmailFilterSchema = z.object({
  id: z.string().regex(/^email_filter_[A-Za-z0-9_.-]{1,120}$/),
  label: z.string().trim().min(1).max(160),
  enabled: z.boolean().default(true),
  senderPatterns: EmailAddressPatternListSchema,
  recipientPatterns: EmailAddressPatternListSchema,
  /** @deprecated Read-only compatibility for revisions created before email-pattern lists. */
  recipientPattern: EmailPatternSchema.optional(),
  subjectPattern: EmailPatternSchema.optional(),
  bodyPattern: EmailPatternSchema.optional(),
  target: EmailRoutingTargetSchema,
}).strict().superRefine((filter, context) => {
  if (
    filter.senderPatterns.length === 0
    && filter.recipientPatterns.length === 0
    && !filter.recipientPattern
    && !filter.subjectPattern
    && !filter.bodyPattern
  ) {
    context.addIssue({
      code: "custom",
      path: ["senderPatterns"],
      message: "At least one sender, recipient, subject, or body pattern is required.",
    });
  }
});
export type EmailFilter = z.infer<typeof EmailFilterSchema>;

const EmailAccountBaseSchema = z.object({
  id: EmailAccountIdSchema,
  label: z.string().trim().min(1).max(160),
  enabled: z.boolean().default(true),
  credentialId: z.string().regex(/^email_credential_[A-Za-z0-9_.-]{1,120}$/).optional(),
  filterIds: z.array(EmailFilterSchema.shape.id).max(200).default([]),
  pollIntervalSeconds: z.number().int().min(5).max(86_400).default(60),
}).strict();

export const ImapEmailAccountSchema = EmailAccountBaseSchema.extend({
  adapterId: z.literal("imap"),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65_535).default(993),
  folder: z.string().trim().min(1).max(255).default("INBOX"),
  tls: z.literal(true).default(true),
}).strict();

export const GmailEmailAccountSchema = EmailAccountBaseSchema.extend({
  adapterId: z.literal("gmail"),
  mailbox: z.string().email().max(320),
  labelId: z.string().trim().min(1).max(160).default("INBOX"),
}).strict();

export const MicrosoftEmailAccountSchema = EmailAccountBaseSchema.extend({
  adapterId: z.literal("microsoft-365"),
  mailbox: z.string().email().max(320),
  folderId: z.string().trim().min(1).max(240).default("inbox"),
}).strict();

export const EmailAccountConfigSchema = z.discriminatedUnion("adapterId", [
  ImapEmailAccountSchema,
  GmailEmailAccountSchema,
  MicrosoftEmailAccountSchema,
]);
export type EmailAccountConfig = z.infer<typeof EmailAccountConfigSchema>;

export const EmailAttachmentLimitsSchema = z.object({
  maxAttachmentBytes: z.number().int().positive().max(20 * 1024 * 1024).default(20 * 1024 * 1024),
  maxMessageBytes: z.number().int().positive().max(50 * 1024 * 1024).default(50 * 1024 * 1024),
  maxMimeParts: z.number().int().positive().max(50).default(50),
  maxPdfPages: z.number().int().positive().max(100).default(100),
  maxSpreadsheetCells: z.number().int().positive().max(50_000).default(50_000),
  maxDecodedTextBytes: z.number().int().positive().max(2 * 1024 * 1024).default(2 * 1024 * 1024),
}).strict().default({
  maxAttachmentBytes: 20 * 1024 * 1024,
  maxMessageBytes: 50 * 1024 * 1024,
  maxMimeParts: 50,
  maxPdfPages: 100,
  maxSpreadsheetCells: 50_000,
  maxDecodedTextBytes: 2 * 1024 * 1024,
});
export type EmailAttachmentLimits = z.infer<typeof EmailAttachmentLimitsSchema>;

export const EmailIngestionConfigurationSchema = z.object({
  accounts: z.array(EmailAccountConfigSchema).max(50).default([]),
  filters: z.array(EmailFilterSchema).max(500).default([]),
  confidenceThreshold: z.number().min(0).max(1).default(0.65),
  attachmentLimits: EmailAttachmentLimitsSchema,
}).strict().superRefine((configuration, context) => {
  const accountIds = new Set<string>();
  for (const [index, account] of configuration.accounts.entries()) {
    if (accountIds.has(account.id)) context.addIssue({ code: "custom", path: ["accounts", index, "id"], message: "Email account identifiers must be unique." });
    accountIds.add(account.id);
  }
  const filterIds = new Set<string>();
  for (const [index, filter] of configuration.filters.entries()) {
    if (filterIds.has(filter.id)) context.addIssue({ code: "custom", path: ["filters", index, "id"], message: "Email filter identifiers must be unique." });
    filterIds.add(filter.id);
  }
  for (const [index, account] of configuration.accounts.entries()) {
    for (const filterId of account.filterIds) {
      if (!filterIds.has(filterId)) context.addIssue({ code: "custom", path: ["accounts", index, "filterIds"], message: `Email account references unknown filter ${filterId}.` });
    }
  }
});
export type EmailIngestionConfiguration = z.infer<typeof EmailIngestionConfigurationSchema>;

export const EmailCursorSchema = z.discriminatedUnion("adapterId", [
  z.object({ adapterId: z.literal("imap"), uidValidity: z.string().trim().min(1).max(160), highestUid: z.number().int().nonnegative() }).strict(),
  z.object({ adapterId: z.literal("gmail"), historyId: z.string().trim().min(1).max(160), pendingHistoryId: z.string().trim().min(1).max(160).optional(), mode: z.enum(["initial", "history"]).default("history"), pageToken: z.string().trim().max(4_096).optional(), pageOffset: z.number().int().nonnegative().max(1_000).default(0) }).strict(),
  z.object({ adapterId: z.literal("microsoft-365"), deltaLink: z.string().url().max(4_096), pageOffset: z.number().int().nonnegative().max(1_000).default(0) }).strict(),
]);
export type EmailCursor = z.infer<typeof EmailCursorSchema>;

export const EmailHealthSchema = z.object({
  state: z.enum(["unknown", "healthy", "degraded", "failed"]),
  detail: z.string().trim().max(1_000).optional(),
  lastCheckedAt: Timestamp.optional(),
  lastSuccessfulPollAt: Timestamp.optional(),
  consecutiveFailures: z.number().int().nonnegative().default(0),
}).strict();
export type EmailHealth = z.infer<typeof EmailHealthSchema>;

export const EmailAccountStateSchema = z.object({
  organizationId: OrganizationIdSchema,
  accountId: EmailAccountIdSchema,
  cursor: EmailCursorSchema.optional(),
  health: EmailHealthSchema,
  leaseOwner: z.string().trim().max(160).optional(),
  leaseExpiresAt: Timestamp.optional(),
  updatedAt: Timestamp,
}).strict();
export type EmailAccountState = z.infer<typeof EmailAccountStateSchema>;

export const EmailCredentialRecordSchema = z.object({
  organizationId: OrganizationIdSchema,
  id: z.string().regex(/^email_credential_[A-Za-z0-9_.-]{1,120}$/),
  adapterId: EmailAdapterIdSchema,
  identity: z.string().trim().min(1).max(320),
  // Ciphertext is only for the broker's encrypted credential store. It must
  // never be returned by a portal route or included in a revision.
  ciphertext: z.string().trim().min(1).max(32_768),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  revokedAt: Timestamp.optional(),
  lastVerifiedAt: Timestamp.optional(),
}).strict();
export type EmailCredentialRecord = z.infer<typeof EmailCredentialRecordSchema>;

export const EmailDeliveryIdentitySchema = z.object({
  organizationId: OrganizationIdSchema,
  accountId: EmailAccountIdSchema,
  providerMessageId: z.string().trim().max(512).optional(),
  messageId: z.string().trim().max(998).optional(),
  senderIdentity: z.string().trim().max(320).optional(),
  rawDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().superRefine((identity, context) => {
  if (!identity.providerMessageId && !identity.messageId && !identity.rawDigest) {
    context.addIssue({ code: "custom", path: ["rawDigest"], message: "A provider ID, RFC Message-ID, or raw digest is required." });
  }
});
export type EmailDeliveryIdentity = z.infer<typeof EmailDeliveryIdentitySchema>;

export const EmailDeliveryReceiptSchema = z.object({
  id: z.string().regex(/^email_receipt_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  identity: EmailDeliveryIdentitySchema,
  receivedAt: Timestamp,
  status: z.enum(["received", "duplicate", "conflict", "processed"]),
  canonicalReceiptId: z.string().regex(/^email_receipt_[A-Za-z0-9_.-]{1,120}$/).optional(),
  leaseOwner: z.string().trim().max(160).optional(),
  leaseExpiresAt: Timestamp.optional(),
}).strict().superRefine((receipt, context) => {
  if (receipt.identity.organizationId !== receipt.organizationId) {
    context.addIssue({ code: "custom", path: ["identity", "organizationId"], message: "Delivery identity must belong to the receipt tenant." });
  }
});
export type EmailDeliveryReceipt = z.infer<typeof EmailDeliveryReceiptSchema>;

export const EmailSourceSpanSchema = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
}).strict().superRefine((span, context) => {
  if (span.end <= span.start) context.addIssue({ code: "custom", path: ["end"], message: "Source span end must be after start." });
});
export type EmailSourceSpan = z.infer<typeof EmailSourceSpanSchema>;

export const EmailAttachmentDecisionSchema = z.object({
  attachmentId: z.string().regex(/^email_attachment_[A-Za-z0-9_.-]{1,120}$/),
  relevance: z.enum(["incident-evidence", "signature-or-boilerplate"]),
  selectedByDefault: z.boolean().default(false),
}).strict();
export type EmailAttachmentDecision = z.infer<typeof EmailAttachmentDecisionSchema>;

export const EmailIssueCandidateSchema = z.object({
  id: z.string().regex(/^email_issue_[A-Za-z0-9_.-]{1,120}$/),
  category: EmailCategorySchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1).max(4_000),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(8_000),
  targetId: z.string().trim().min(1).max(160),
  sourceSpans: z.array(EmailSourceSpanSchema).max(20),
  attachments: z.array(EmailAttachmentDecisionSchema).max(100).default([]),
}).strict();
export type EmailIssueCandidate = z.infer<typeof EmailIssueCandidateSchema>;

export const EmailClassifierResultSchema = z.object({
  disposition: EmailMessageDispositionSchema,
  rationale: z.string().trim().min(1).max(4_000),
  issues: z.array(EmailIssueCandidateSchema).max(10),
  attachmentDecisions: z.array(EmailAttachmentDecisionSchema).max(100).default([]),
  // The Responses strict schema always returns this property. `null` is the
  // explicit no-link value so a missing property cannot accidentally bypass
  // conversation ownership validation in the broker.
  conversationUpdateIncidentId: Id.nullable(),
}).strict().superRefine((result, context) => {
  const issueIds = new Set(result.issues.map((issue) => issue.id));
  if (issueIds.size !== result.issues.length) {
    context.addIssue({ code: "custom", path: ["issues"], message: "Issue identifiers must be unique." });
  }
  if (result.disposition === "actionable" && result.issues.length === 0) {
    context.addIssue({ code: "custom", path: ["issues"], message: "Actionable email must contain at least one issue." });
  }
  if (result.disposition === "actionable" && result.issues.some((issue) => issue.category === "spam")) {
    context.addIssue({ code: "custom", path: ["issues"], message: "Actionable email cannot contain spam issues." });
  }
  if (result.disposition !== "actionable" && result.issues.length > 0) {
    context.addIssue({ code: "custom", path: ["issues"], message: "Only actionable email may produce issue candidates." });
  }
  if (result.disposition !== "conversation-update" && result.conversationUpdateIncidentId) {
    context.addIssue({ code: "custom", path: ["conversationUpdateIncidentId"], message: "Only conversation updates may name a linked incident." });
  }
  const attachmentIds = result.attachmentDecisions.map((decision) => decision.attachmentId);
  if (new Set(attachmentIds).size !== attachmentIds.length) {
    context.addIssue({ code: "custom", path: ["attachmentDecisions"], message: "Attachment decisions must be unique." });
  }
  result.attachmentDecisions.forEach((decision, index) => {
    if (decision.selectedByDefault !== (decision.relevance === "incident-evidence")) {
      context.addIssue({
        code: "custom",
        path: ["attachmentDecisions", index, "selectedByDefault"],
        message: "Evidence attachments must be selected by default and non-evidence attachments must not be selected.",
      });
    }
  });
});
export type EmailClassifierResult = z.infer<typeof EmailClassifierResultSchema>;

export const EmailAttachmentRecordSchema = z.object({
  id: z.string().regex(/^email_attachment_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  receiptId: z.string().regex(/^email_receipt_[A-Za-z0-9_.-]{1,120}$/),
  filename: z.string().trim().min(1).max(255),
  declaredMime: z.string().trim().max(160).optional(),
  detectedMime: z.string().trim().max(160).optional(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  scanState: z.enum(["quarantined", "scanning", "clean", "infected", "failed", "unsupported"]),
  decodeState: z.enum(["not-requested", "decoded", "failed", "unsupported"]),
  // `relevance` is the immutable classifier decision. An administrator may
  // correct the effective default without rewriting that model history.
  relevance: z.enum(["incident-evidence", "signature-or-boilerplate"]).optional(),
  operatorRelevance: z.enum(["incident-evidence", "signature-or-boilerplate"]).optional(),
  operatorRelevanceReason: z.string().trim().max(1_000).optional(),
  operatorRelevanceUpdatedAt: Timestamp.optional(),
  operatorRelevanceUpdatedBy: z.string().trim().max(240).optional(),
  artifactId: z.string().optional(),
  decodedArtifactId: z.string().optional(),
  reason: z.string().trim().max(1_000).optional(),
  createdAt: Timestamp,
}).strict();
export type EmailAttachmentRecord = z.infer<typeof EmailAttachmentRecordSchema>;

export const EmailFilterAssessmentSchema = z.object({
  revisionId: z.string().trim().min(1).max(160),
  evaluatedAt: Timestamp,
  matches: z.array(z.object({
    filterId: EmailFilterSchema.shape.id,
    label: z.string().trim().min(1).max(240),
    targetId: z.string().trim().min(1).max(160),
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }).strict()).max(100),
}).strict();
export type EmailFilterAssessment = z.infer<typeof EmailFilterAssessmentSchema>;

export const EmailConversationRecordSchema = z.object({
  id: z.string().regex(/^email_conversation_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  accountId: EmailAccountIdSchema,
  providerConversationId: z.string().trim().max(512).optional(),
  messageIds: z.array(z.string().trim().max(998)).max(500),
  linkedIncidentIds: z.array(Id).max(100),
  lastActivityAt: Timestamp,
  activityCount: z.number().int().positive(),
}).strict();
export type EmailConversationRecord = z.infer<typeof EmailConversationRecordSchema>;

export const EmailReclassificationStateSchema = z.object({
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  requestedAt: Timestamp,
  requestedBy: z.string().trim().min(1).max(240),
  updatedAt: Timestamp,
  error: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export type EmailReclassificationState = z.infer<typeof EmailReclassificationStateSchema>;

export const EmailIntakeRecordSchema = z.object({
  id: z.string().regex(/^email_intake_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  receiptId: z.string().regex(/^email_receipt_[A-Za-z0-9_.-]{1,120}$/),
  accountId: EmailAccountIdSchema,
  sender: z.string().trim().max(320),
  recipients: z.array(z.string().trim().max(320)).max(500),
  recipientRole: z.enum(["to", "cc", "bcc", "delivery-metadata", "unknown"]),
  subject: z.string().max(1_000),
  normalizedBody: z.string().max(200_000),
  authoredContribution: z.string().max(100_000),
  conversationId: EmailConversationRecordSchema.shape.id.optional(),
  disposition: EmailMessageDispositionSchema,
  status: z.enum(["unmatched", "pending", "classified", "failed", "overridden"]),
  issues: z.array(EmailIssueCandidateSchema).max(10).default([]),
  issueIds: z.array(EmailIssueCandidateSchema.shape.id).max(10),
  // Each issue keeps the incident projection(s) that came from this intake.
  // This is necessary when an exact-fingerprint or semantic-dedupe gate
  // returns an existing primary instead of creating a child incident.
  issueIncidentIds: z.record(
    EmailIssueCandidateSchema.shape.id,
    z.array(Id).max(10),
  ).refine((value) => Object.keys(value).length <= 10, {
    message: "Issue incident mappings must remain bounded.",
  }).optional(),
  incidentIds: z.array(Id).max(10),
  attachmentIds: z.array(EmailAttachmentRecordSchema.shape.id).max(100),
  filterAssessment: EmailFilterAssessmentSchema.optional(),
  classificationResult: EmailClassifierResultSchema.optional(),
  classificationModel: z.string().trim().max(160).optional(),
  classificationRationale: z.string().trim().max(4_000).optional(),
  receivedAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  processingAttempts: z.number().int().nonnegative().default(0),
  failureReason: z.string().trim().max(2_000).optional(),
  reclassification: EmailReclassificationStateSchema.optional(),
}).strict();
export type EmailIntakeRecord = z.infer<typeof EmailIntakeRecordSchema>;

export const EmailIntakeReviewItemSchema = z.object({
  id: EmailIntakeRecordSchema.shape.id,
  accountId: EmailAccountIdSchema,
  sender: z.string().trim().max(320),
  subject: z.string().max(1_000),
  recipientRole: EmailIntakeRecordSchema.shape.recipientRole,
  disposition: EmailMessageDispositionSchema,
  status: EmailIntakeRecordSchema.shape.status,
  receivedAt: Timestamp.optional(),
  firstSeenAt: Timestamp,
  updatedAt: Timestamp,
  issueCount: z.number().int().nonnegative().max(10),
  attachmentCount: z.number().int().nonnegative().max(100),
  incidentIds: z.array(Id).max(10),
  targets: z.array(z.object({
    id: z.string().trim().min(1).max(160),
    label: z.string().trim().min(1).max(240),
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  }).strict()).max(100),
}).strict();
export type EmailIntakeReviewItem = z.infer<typeof EmailIntakeReviewItemSchema>;

export const EmailIncidentCreationRequestSchema = z.object({
  targetOverrides: z.record(
    EmailIssueCandidateSchema.shape.id,
    z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  ).refine((value) => Object.keys(value).length <= 10, {
    message: "Issue target overrides must remain bounded.",
  }).default({}),
}).strict();
export type EmailIncidentCreationRequest = z.infer<typeof EmailIncidentCreationRequestSchema>;

export const EmailIncidentCreationResultSchema = z.object({
  intakeId: EmailIntakeRecordSchema.shape.id,
  mappings: z.array(z.object({
    issueId: EmailIssueCandidateSchema.shape.id,
    incidentId: Id,
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    created: z.boolean(),
  }).strict()).max(10),
}).strict();
export type EmailIncidentCreationResult = z.infer<typeof EmailIncidentCreationResultSchema>;

export const EmailReprocessRequestSchema = z.object({
  mode: z.enum(["new", "lookback"]),
  accountIds: z.array(EmailAccountIdSchema).min(1).max(100).refine((ids) => new Set(ids).size === ids.length, {
    message: "Mailbox selections must be unique.",
  }),
  startAt: Timestamp.optional(),
  endAt: Timestamp.optional(),
  maxMessages: z.number().int().min(1).default(50),
}).strict().superRefine((request, context) => {
  if (request.mode === "lookback" && (!request.startAt || !request.endAt)) {
    context.addIssue({ code: "custom", path: ["startAt"], message: "Lookback requires a start and end time." });
  }
  if (request.mode === "new" && (request.startAt || request.endAt)) {
    context.addIssue({ code: "custom", path: ["startAt"], message: "New-message processing does not accept a date range." });
  }
});
export type EmailReprocessRequest = z.infer<typeof EmailReprocessRequestSchema>;

export const EmailReprocessCountersSchema = z.object({
  examined: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  matched: z.number().int().nonnegative(),
  classified: z.number().int().nonnegative(),
  incidents: z.number().int().nonnegative(),
  hiddenUnmatched: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
}).strict();
export type EmailReprocessCounters = z.infer<typeof EmailReprocessCountersSchema>;

export const EmailReprocessFailureSchema = z.object({
  accountId: EmailAccountIdSchema,
  stage: z.enum(["configuration", "fetch", "processing"]),
  reason: z.string().trim().min(1).max(500),
}).strict();
export type EmailReprocessFailure = z.infer<typeof EmailReprocessFailureSchema>;

export const EmailReprocessJobSchema = z.object({
  id: z.string().regex(/^email_reprocess_[A-Za-z0-9_.-]{1,120}$/),
  organizationId: OrganizationIdSchema,
  request: EmailReprocessRequestSchema,
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  counters: EmailReprocessCountersSchema,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  createdBy: z.string().trim().min(1).max(240),
  error: z.string().trim().max(2_000).optional(),
  failures: z.array(EmailReprocessFailureSchema).max(100).default([]),
}).strict();
export type EmailReprocessJob = z.infer<typeof EmailReprocessJobSchema>;

export const EmailDuplicateAssessmentSchema = z.object({
  verdict: z.enum(["unique", "possible-duplicate", "likely-duplicate"]),
  candidateIncidentId: Id.optional(),
  rationale: z.string().trim().min(1).max(4_000),
  classifiedAt: Timestamp,
  modelId: z.string().trim().max(160).optional(),
}).strict().superRefine((assessment, context) => {
  if (assessment.verdict !== "unique" && !assessment.candidateIncidentId) {
    context.addIssue({ code: "custom", path: ["candidateIncidentId"], message: "Duplicate assessments must identify a candidate." });
  }
});
export type EmailDuplicateAssessment = z.infer<typeof EmailDuplicateAssessmentSchema>;

export const EmailLaunchEvidenceSnapshotSchema = z.object({
  intakeId: EmailIntakeRecordSchema.shape.id,
  issueId: EmailIssueCandidateSchema.shape.id,
  // The incident created from this concrete issue before any primary
  // resolution. It lets the worker prove a collapsed child -> primary
  // lineage without exposing generic tenant artifacts.
  sourceIncidentId: Id.optional(),
  // No longer written. Snapshots stored by the first combined-run hub
  // release carry the combined sibling ids here; the ids now live only on
  // the job, and the hub never serves this key to stations because their
  // strict schema would reject the whole snapshot.
  combinedIncidentIds: z.array(Id).max(10).optional(),
  prompt: z.string().trim().min(1).max(32_000),
  selectedAttachmentIds: z.array(EmailAttachmentRecordSchema.shape.id).max(100),
  selectedAttachmentHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100),
  selectedAttachmentArtifacts: z.array(z.object({
    attachmentId: EmailAttachmentRecordSchema.shape.id,
    artifactId: z.string().trim().min(1).max(160),
    decodedArtifactId: z.string().trim().min(1).max(160).optional(),
  }).strict()).max(100),
  createdAt: Timestamp,
  createdBy: z.string().trim().min(1).max(240),
}).strict().superRefine((snapshot, context) => {
  const ids = new Set(snapshot.selectedAttachmentIds);
  const hashes = snapshot.selectedAttachmentHashes;
  const refs = snapshot.selectedAttachmentArtifacts;
  if (ids.size !== snapshot.selectedAttachmentIds.length) {
    context.addIssue({ code: "custom", path: ["selectedAttachmentIds"], message: "Selected attachment identifiers must be unique." });
  }
  if (hashes.length !== snapshot.selectedAttachmentIds.length) {
    context.addIssue({ code: "custom", path: ["selectedAttachmentHashes"], message: "Attachment hashes must match the selected attachment set." });
  }
  if (refs.length !== snapshot.selectedAttachmentIds.length) {
    context.addIssue({ code: "custom", path: ["selectedAttachmentArtifacts"], message: "Attachment artifact references must match the selected attachment set." });
  }
  const refIds = new Set(refs.map((ref) => ref.attachmentId));
  if (refIds.size !== refs.length || refs.some((ref) => !ids.has(ref.attachmentId))) {
    context.addIssue({ code: "custom", path: ["selectedAttachmentArtifacts"], message: "Attachment artifact references must match selected identifiers exactly." });
  }
  const artifactIds = new Set(refs.map((ref) => ref.artifactId));
  if (artifactIds.size !== refs.length) {
    context.addIssue({ code: "custom", path: ["selectedAttachmentArtifacts"], message: "Attachment artifact identifiers must be unique." });
  }
});
export type EmailLaunchEvidenceSnapshot = z.infer<typeof EmailLaunchEvidenceSnapshotSchema>;

export const EmailClassifierInputSchema = z.object({
  model: z.string().trim().min(1).max(160),
  endpoint: z.string().url().max(4_096),
  sender: z.string().trim().max(320).optional(),
  subject: z.string().max(1_000).optional(),
  recipientRole: EmailIntakeRecordSchema.shape.recipientRole.optional(),
  normalizedBody: z.string().max(100_000),
  authoredContribution: z.string().max(50_000),
  conversationContext: z.string().max(30_000).optional(),
  allowedConversationIncidentIds: z.array(Id).max(8).default([]),
  allowedTargets: z.array(z.object({ id: Id, label: z.string().trim().min(1).max(240), repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }).strict()).max(100),
  // A 20 MiB decoded image expands to roughly 26.7 MiB as base64, plus the
  // data-url prefix. The classifier still bounds raw image decoding upstream.
  attachments: z.array(z.object({ id: EmailAttachmentRecordSchema.shape.id, filename: z.string().trim().min(1).max(255), mime: z.string().trim().max(160), text: z.string().max(100_000).optional(), imageDataUrl: z.string().max(28 * 1024 * 1024).optional() }).strict()).max(100),
}).strict();
export type EmailClassifierInput = z.input<typeof EmailClassifierInputSchema>;

export const EmailIncidentMetadataSchema = z.object({
  intakeId: EmailIntakeRecordSchema.shape.id,
  issueId: EmailIssueCandidateSchema.shape.id,
  accountId: EmailAccountIdSchema,
  receiptId: EmailDeliveryReceiptSchema.shape.id,
  conversationId: EmailConversationRecordSchema.shape.id.optional(),
  sender: z.string().trim().max(320),
  subject: z.string().max(1_000),
  category: EmailCategorySchema,
  targetId: Id,
  summary: z.string().trim().max(8_000),
  rationale: z.string().trim().max(4_000),
  attachmentIds: z.array(EmailAttachmentRecordSchema.shape.id).max(100),
}).strict().superRefine((metadata, context) => {
  if (metadata.category === "spam") context.addIssue({ code: "custom", path: ["category"], message: "Spam cannot become an incident." });
});
export type EmailIncidentMetadata = z.infer<typeof EmailIncidentMetadataSchema>;

export const EmailIncidentOriginSchema = z.enum(["telemetry", "email", "azure-devops"]);
export type EmailIncidentOrigin = z.infer<typeof EmailIncidentOriginSchema>;

export function emailCategoryPriority(category: EmailCategory): number {
  switch (category) {
    case "bug-frontend":
    case "bug-backend":
      return 3;
    case "feature-request":
      return 2;
    case "general-feedback":
      return 1;
    case "spam":
      return 0;
  }
}

export function isEmailIncidentCategory(category: EmailCategory): boolean {
  return category !== "spam";
}

export function repositoryFromEmailTarget(target: EmailRoutingTarget): string | undefined {
  return target.kind === "repository" ? target.repositorySlug : undefined;
}

export const EmailRepositoryTargetSchema = RepositoryRefSchema;

/** The original message an email incident was split from, as shown on the incident's Evidence tab. */
export interface IncidentEmailSourceResponse {
  intakeId: string;
  accountId: string;
  /** The mailbox adapter, when the account still exists in configuration. */
  adapterId?: "imap" | "gmail" | "microsoft-365";
  mailbox?: string;
  sender: string;
  recipients: string[];
  subject: string;
  receivedAt?: string;
  messageId?: string;
  providerMessageId?: string;
  incidentCount: number;
  issueCount: number;
  links: {
    /** In-app intake review, pre-opened on this message. */
    intakeReview: string;
    /** The message in the provider's own mailbox UI, when the adapter has one. */
    provider?: { label: string; url: string };
  };
}
