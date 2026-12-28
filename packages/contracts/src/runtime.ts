import { z } from "zod";
import { PrBabysittingSchema } from "./pr-babysitting.js";
import { RunCostSchema } from "./run-cost.js";
import { RunFollowUpsSchema, RunFollowUpSessionSchema, type SessionPromptCount } from "./run-follow-ups.js";
import { PendingEngineFollowUpSchema } from "./engine-follow-up.js";
export { PendingEngineFollowUpSchema, type PendingEngineFollowUp } from "./engine-follow-up.js";

import {
  AgentIdSchema,
  type EngineAccountReport,
  type EngineConsumption,
  type Incident,
  IncidentPrioritySchema,
  type MonitorSourceDefinition,
  OrganizationIdSchema,
  PromotionReasonSchema,
  type RepositoryConfiguration,
  type RepositoryPolicy,
  type RepositoryRef,
  type StationPolicy,
  type TriagePolicy,
  type TriageTask,
  type DuplicateClassificationResult,
  type EngineClassificationResult,
  VerificationCommandSchema,
} from "./fabric.js";
import {
  T3AutomationStateSchema,
  T3SyncStateSchema,
  T3EnvironmentReferenceSchema,
  T3ProjectReferenceSchema,
  T3SessionReferenceSchema,
  T3ArchivePendingSchema,
  type T3EnvironmentReference,
  type T3ProjectReference,
  type T3SessionReference,
} from "./t3.js";
import {
  ProviderAdapterIdSchema,
  type ProviderAdapterId,
  type ProviderBinding,
  type ProviderCapability,
  type PublishedChangeLookup,
} from "./provider-contracts.js";
import {
  InvestigationEngineRouteOverrideSchema,
} from "./investigation-launch.js";
import {
  EngineRouteEventSchema,
  type EngineHandoffReason,
  type EngineModelCatalog,
  type EngineRouteSelection,
} from "./engine-routing.js";
import { utf8ByteLength } from "./runtime-errors.js";
export {
  activeEventSignatureSuppression,
  eventSignatureScope,
  eventSignatureScopesEqual,
  eventSignatureSuppressionState,
  fingerprintError,
  incidentTitle,
  normalizeErrorText,
  redactCredentials,
  safeErrorMessage,
  sanitizeObservedError,
  truncateUtf8Bytes,
  utf8ByteLength,
} from "./runtime-errors.js";

export const MAX_INVESTIGATION_FEEDBACK_BYTES = 32 * 1024;
export const InvestigationFeedbackSchema = z.string().refine(
  (value) => utf8ByteLength(value) <= MAX_INVESTIGATION_FEEDBACK_BYTES,
  `Investigation feedback must not exceed ${MAX_INVESTIGATION_FEEDBACK_BYTES} UTF-8 bytes.`,
);
const RequiredInvestigationFeedbackSchema = z.string().trim().min(1).refine(
  (value) => utf8ByteLength(value) <= MAX_INVESTIGATION_FEEDBACK_BYTES,
  `Investigation feedback must not exceed ${MAX_INVESTIGATION_FEEDBACK_BYTES} UTF-8 bytes.`,
);

export const WorktreeFileSchema = z.object({
  path: z.string().trim().min(1).max(4_096),
  state: z.enum(["modified", "added", "deleted", "renamed", "untracked"]),
});
export type WorktreeFile = z.infer<typeof WorktreeFileSchema>;

export const WorktreeManifestSchema = z.object({
  capturedAt: z.string().datetime({ offset: true }),
  files: z.array(WorktreeFileSchema).max(10_000),
  preexistingFiles: z.array(WorktreeFileSchema).max(10_000).default([]),
  diffSummary: z.string().max(100_000),
});
export type WorktreeManifest = z.infer<typeof WorktreeManifestSchema>;

export const VerificationCommandResultSchema = z.object({
  command: VerificationCommandSchema,
  startedAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }),
  passed: z.boolean(),
  stdout: z.string().max(100_000),
  stderr: z.string().max(100_000),
  failure: InvestigationFeedbackSchema.optional(),
}).strict();
export type VerificationCommandResult = z.infer<
  typeof VerificationCommandResultSchema
>;

export const VerificationResultSchema = z.object({
  tier: z.enum([
    "focused",
    "full-suite",
    "ui",
    "configured",
    "operator-override",
  ]),
  commands: z.array(VerificationCommandSchema).max(100),
  commandResults: z.array(VerificationCommandResultSchema).max(100).default([]),
  startedAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }),
  passed: z.boolean(),
  summary: InvestigationFeedbackSchema,
});
export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const InvestigationFailureCheckpointSchema = z.object({
  stage: z.enum([
    "preparation",
    "engine",
    "verification",
    "provider-audit",
    "publication",
  ]),
  recoverableFrom: z.enum(["verification", "provider-audit"]).optional(),
  policyContextHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  failedAt: z.string().datetime({ offset: true }),
  detail: RequiredInvestigationFeedbackSchema,
}).strict();
export type InvestigationFailureCheckpoint = z.infer<
  typeof InvestigationFailureCheckpointSchema
>;

export const VerificationAttemptSchema = z.object({
  id: z.string().regex(/^verify_[A-Za-z0-9._-]{8,200}$/),
  source: z.enum([
    "initial",
    "engine-handoff",
    "manual-revalidation",
    "operator-override",
    "operator-submission",
  ]),
  status: z.enum(["queued", "running", "passed", "failed", "cancelled"]),
  stationId: AgentIdSchema,
  policyHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  requestedBy: z.string().trim().min(1).max(240).optional(),
  requestedAt: z.string().datetime({ offset: true }),
  startedAt: z.string().datetime({ offset: true }).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  result: VerificationResultSchema.optional(),
}).strict();
export type VerificationAttempt = z.infer<typeof VerificationAttemptSchema>;

export const ProviderObjectReferenceSchema = z.object({
  mergedAt: z.string().datetime({ offset: true }).optional(),
  organizationId: OrganizationIdSchema,
  adapterId: ProviderAdapterIdSchema,
  kind: z.enum(["issue", "work-item", "branch", "pull-request", "merge-request"]),
  externalId: z.string().trim().min(1).max(240),
  url: z.string().url(),
  status: z.string().trim().min(1).max(120),
  title: z.string().trim().max(1_000).optional(),
});
export type ProviderObjectReference = z.infer<typeof ProviderObjectReferenceSchema>;

export const ProviderCommentReferenceSchema = z.object({
  externalId: z.string().trim().min(1).max(240),
  url: z.string().url(),
}).strict();
export type ProviderCommentReference = z.infer<
  typeof ProviderCommentReferenceSchema
>;

export const InvestigationCommentPublicationSchema = z.object({
  status: z.enum(["pending", "synchronized", "failed", "skipped"]),
  attempts: z.number().int().nonnegative(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  comment: ProviderCommentReferenceSchema.optional(),
  lastAttemptAt: z.string().datetime({ offset: true }).optional(),
  synchronizedAt: z.string().datetime({ offset: true }).optional(),
  failure: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export type InvestigationCommentPublication = z.infer<
  typeof InvestigationCommentPublicationSchema
>;

export const InvestigationSessionCleanupSchema = z.object({
  eligibleAt: z.string().datetime({ offset: true }),
  status: z.enum([
    "pending",
    "checking",
    "archiving",
    "cleaning",
    "complete",
    "failed",
    "timed-out",
  ]),
  attempts: z.number().int().nonnegative(),
  nextCheckAt: z.string().datetime({ offset: true }),
  lastCheckedAt: z.string().datetime({ offset: true }).optional(),
  archivedSessionIds: z.array(
    z.string().trim().min(1).max(240),
  ).max(100).default([]),
  completedAt: z.string().datetime({ offset: true }).optional(),
  failure: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export type InvestigationSessionCleanup = z.infer<
  typeof InvestigationSessionCleanupSchema
>;

export const InvestigationSessionCleanupUpdateSchema = z.object({
  followUpSessions: z.array(RunFollowUpSessionSchema).max(100).optional(),
  cleanup: InvestigationSessionCleanupSchema,
  providerReferences: z.array(
    ProviderObjectReferenceSchema,
  ).max(100).optional(),
}).strict();
export type InvestigationSessionCleanupUpdate = z.infer<
  typeof InvestigationSessionCleanupUpdateSchema
>;

export const ProviderWriteAuditSchema = z.object({
  passed: z.boolean(),
  remoteHead: z.string().max(240).optional(),
  unexplainedCommits: z.array(z.string().max(240)).max(100),
  unexplainedReferences: z.array(ProviderObjectReferenceSchema).max(100),
  checkedAt: z.string().datetime({ offset: true }),
});
export type ProviderWriteAudit = z.infer<typeof ProviderWriteAuditSchema>;

export const JobStateSchema = z.enum([
  "queued",
  "claimed",
  "checking-duplicates",
  "preparing-worktree",
  "checkout-required",
  "running-codex",
  "running-engine",
  "awaiting-issue-approval",
  "awaiting-publication-approval",
  "awaiting-operator-submission",
  "awaiting-recurrence-decision",
  "verifying",
  "opening-pr",
  "duplicate",
  "possible-duplicate",
  "blocked",
  "cancelled",
  "failed",
  "complete",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const ApprovalTypeSchema = z.enum(["issue-publication", "change-request-publication"]);
export type ApprovalType = z.infer<typeof ApprovalTypeSchema>;

const Sha256DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const IssueApprovalSubjectSchema = z.object({
  type: z.literal("issue-publication"),
  boundState: z.literal("awaiting-issue-approval"),
  summaryDigest: Sha256DigestSchema,
  baselineRevision: z.string().trim().min(1).max(240).optional(),
  policyHash: Sha256DigestSchema.optional(),
}).strict();
export type IssueApprovalSubject = z.infer<typeof IssueApprovalSubjectSchema>;

export const PublicationApprovalSubjectSchema = z.object({
  type: z.literal("change-request-publication"),
  boundState: z.literal("awaiting-publication-approval"),
  patchDigest: Sha256DigestSchema,
  verificationDigest: Sha256DigestSchema,
  baselineRevision: z.string().trim().min(1).max(240).optional(),
  providerOperationKey: z.string().trim().min(1).max(240).optional(),
  providerRequestDigest: Sha256DigestSchema.optional(),
  policyHash: Sha256DigestSchema.optional(),
}).strict();
export type PublicationApprovalSubject = z.infer<
  typeof PublicationApprovalSubjectSchema
>;

export const ApprovalSubjectSchema = z.discriminatedUnion("type", [
  IssueApprovalSubjectSchema,
  PublicationApprovalSubjectSchema,
]);
export type ApprovalSubject = z.infer<typeof ApprovalSubjectSchema>;

export const ApprovalRecordSchema = z.object({
  id: z.string().regex(/^apr_[\w.-]+$/),
  organizationId: OrganizationIdSchema,
  jobId: z.string().trim().min(1).max(160),
  incidentId: z.string().trim().min(1).max(160),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  type: ApprovalTypeSchema,
  status: z.enum(["pending", "approved", "rejected", "cancelled", "consumed"]),
  requestedBy: AgentIdSchema,
  requestedAt: z.string().datetime({ offset: true }),
  summary: z.string().trim().min(1).max(20_000),
  decidedBy: z.string().trim().min(1).max(240).optional(),
  decidedAt: z.string().datetime({ offset: true }).optional(),
  decisionReason: z.string().trim().max(2_000).optional(),
  deleteWorkspaceAfterPublication: z.boolean().optional(),
  consumedAt: z.string().datetime({ offset: true }).optional(),
  subject: ApprovalSubjectSchema.optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ApprovalDecisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(2_000).optional(),
  deleteWorkspaceAfterPublication: z.boolean().optional(),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const EngineActivityEventSchema = z.object({
  id: z.string().regex(/^eng_evt_[A-Za-z0-9._-]{8,200}$/),
  occurredAt: z.string().datetime({ offset: true }),
  sequence: z.number().int().nonnegative().optional(),
  kind: z.enum([
    "status",
    "user",
    "assistant",
    "plan",
    "command",
    "file",
    "tool",
    "warning",
    "steer",
    "turn",
  ]),
  summary: z.string().trim().min(1).max(20_000),
  threadId: z.string().trim().min(1).max(240).optional(),
  turnId: z.string().trim().min(1).max(240).optional(),
  turnStatus: z.enum([
    "completed",
    "failed",
    "interrupted",
    "cancelled",
  ]).optional(),
  durationMs: z.number().int().nonnegative().max(86_400_000).optional(),
}).strict();
export type EngineActivityEvent = z.infer<
  typeof EngineActivityEventSchema
>;

export const EngineWorkspaceSchema = z.object({
  status: z.enum([
    "retained",
    "cleanup-pending",
    "removed",
    "missing",
  ]),
  stationId: AgentIdSchema,
  retainedAt: z.string().datetime({ offset: true }),
  baselineRevision: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  diskUsageBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  diskUsageObservedAt: z.string().datetime({ offset: true }).optional(),
  removedAt: z.string().datetime({ offset: true }).optional(),
  detail: z.string().trim().min(1).max(1_000).optional(),
}).strict();
export type EngineWorkspace = z.infer<typeof EngineWorkspaceSchema>;

export const T3SyncUpdateSchema = z.object({
  status: z.enum(["idle", "syncing", "current", "offline", "error"]),
  syncedAt: z.string().datetime({ offset: true }),
  diskUsageBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  diskUsageObservedAt: z.string().datetime({ offset: true }).optional(),
  detail: z.string().trim().max(1_000).optional(),
  engineSummary: z.string().max(20_000).optional(),
  engineActivity: z.array(EngineActivityEventSchema).max(100).optional(),
  t3Environment: T3EnvironmentReferenceSchema.optional(),
  t3Project: T3ProjectReferenceSchema.optional(),
  t3Session: T3SessionReferenceSchema.optional(),
  manifest: WorktreeManifestSchema.optional(),
  patchDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();
export type T3SyncUpdate = z.infer<typeof T3SyncUpdateSchema>;

export const PendingVerificationResumeSchema = z.object({
  id: z.string().regex(/^revalidate_[A-Za-z0-9._-]{8,200}$/),
  requestedBy: z.string().trim().min(1).max(240),
  requestedAt: z.string().datetime({ offset: true }),
  stationId: AgentIdSchema,
  mode: z.enum(["run", "accept"]).default("run"),
  sourceAttemptId: z.string()
    .regex(/^verify_[A-Za-z0-9._-]{8,200}$/)
    .optional(),
}).strict();
export type PendingVerificationResume = z.infer<
  typeof PendingVerificationResumeSchema
>;

export const PendingOperatorSubmissionSchema = z.object({
  id: z.string().regex(/^submitwork_[A-Za-z0-9._-]{8,200}$/),
  requestedBy: z.string().trim().min(1).max(240),
  requestedAt: z.string().datetime({ offset: true }),
  stationId: AgentIdSchema,
  idempotencyKey: z.string().trim().min(8).max(200),
  interruptRequestedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type PendingOperatorSubmission = z.infer<
  typeof PendingOperatorSubmissionSchema
>;

export const RunControlSchema = z.enum(["automatic", "operator"]);
export type RunControl = z.infer<typeof RunControlSchema>;

export const EngineFailureStatusSchema = z.object({
  code: z.enum([
    "route-unavailable",
    "transport-failure",
    "provider-failure",
    "auth-failure",
    "dependency-failure",
    "contract-failure",
    "http-failure",
  ]),
  status: z.enum(["auth", "dependency", "transport", "provider", "contract", "http"]),
  actionable: z.boolean(),
  detail: RequiredInvestigationFeedbackSchema,
  adapterId: z.string().trim().min(1).max(120).optional(),
  accountId: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
}).strict();
export type EngineFailureStatus = z.infer<typeof EngineFailureStatusSchema>;

export const RecurrenceDecisionContextSchema = z.object({
  reference: ProviderObjectReferenceSchema,
  canReopen: z.boolean(),
  rationale: z.string().trim().max(4_000).optional(),
  detectedAt: z.string().datetime({ offset: true }),
}).strict();
export type RecurrenceDecisionContext = z.infer<
  typeof RecurrenceDecisionContextSchema
>;

const PendingMarkerRequeueSchema = z.object({
  markerId: z.string().trim().min(1).max(240),
  attempts: z.number().int().positive(),
  lastAttemptAt: z.string().datetime({ offset: true }),
}).strict();

export const InvestigationJobSchema = z.object({
  id: z.string(),
  organizationId: OrganizationIdSchema,
  correlationId: z.string().trim().min(1).max(160),
  traceId: z.string().trim().min(1).max(160),
  incidentId: z.string(),
  // Additional incidents this single run covers. They were split from the
  // same source email as the primary incident and the operator chose to
  // investigate them together. The primary stays the run's owner; the
  // combined incidents mirror its lifecycle state.
  combinedIncidentIds: z.array(z.string().trim().min(1).max(160))
    .max(10)
    .optional(),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  engineRouteOverride: InvestigationEngineRouteOverrideSchema.optional(),
  autoBabysitPr: z.boolean().optional(),
  state: JobStateSchema,
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  preSteeringInstructions: z.string().trim().min(1).max(4_000).optional(),
  // Email promotion evidence is an immutable, server-owned snapshot. It is
  // deliberately separate from the editable legacy/manual pre-steering text
  // so an operator cannot smuggle an artifact reference through prompt text.
  emailLaunchEvidenceSnapshotArtifactId: z.string().regex(/^art_[\w.-]+$/).max(160).optional(),
  archivedAt: z.string().datetime({ offset: true }).optional(),
  archivedBy: z.string().trim().min(1).max(240).optional(),
  claimedBy: z.string().optional(),
  leasedAt: z.string().datetime({ offset: true }).optional(),
  leaseExpiresAt: z.string().datetime({ offset: true }).optional(),
  attempts: z.number().int().nonnegative().default(0),
  executionChargedMilliseconds: z.number().int().nonnegative().optional(),
  executionAccountingAt: z.string().datetime({ offset: true }).optional(),
  cancellationRequestedAt: z.string().datetime({ offset: true }).optional(),
  cancellationAcceptedAt: z.string().datetime({ offset: true }).optional(),
  cancellationCompletedAt: z.string().datetime({ offset: true }).optional(),
  codexThreadId: z.string().optional(),
  engineId: z.string().trim().min(1).max(120).optional(),
  engineSessionId: z.string().trim().min(1).max(240).optional(),
  engineSessionResumable: z.boolean().optional(),
  engineSummary: z.string().max(20_000).optional(),
  engineActivity: z.array(EngineActivityEventSchema).max(100).optional(),
  engineRoutes: z.array(EngineRouteEventSchema).max(50).optional(),
  engineFailure: EngineFailureStatusSchema.optional(),
  t3Environment: T3EnvironmentReferenceSchema.optional(),
  t3Project: T3ProjectReferenceSchema.optional(),
  t3ThreadId: z.string().trim().min(1).max(240).optional(),
  t3EventCursor: z.number().int().nonnegative().optional(),
  t3Automation: T3AutomationStateSchema.optional(),
  t3Sync: T3SyncStateSchema.optional(),
  t3Sessions: z.array(T3SessionReferenceSchema).max(50).optional(),
  cost: RunCostSchema.optional(),
  followUps: RunFollowUpsSchema.optional(),
  t3ArchivePending: z.array(T3ArchivePendingSchema).max(500).optional(),
  engineWorkspace: EngineWorkspaceSchema.optional(),
  pendingEngineFollowUp: PendingEngineFollowUpSchema.optional(),
  prBabysitting: PrBabysittingSchema.optional(),
  pendingVerificationResume: PendingVerificationResumeSchema.optional(),
  pendingOperatorSubmission: PendingOperatorSubmissionSchema.optional(),
  pendingMarkerRequeue: PendingMarkerRequeueSchema.optional(),
  control: RunControlSchema.optional(),
  recurrenceContext: RecurrenceDecisionContextSchema.optional(),
  approvalSubject: ApprovalSubjectSchema.optional(),
  failureCheckpoint: InvestigationFailureCheckpointSchema.optional(),
  message: InvestigationFeedbackSchema.optional(),
  priority: IncidentPrioritySchema.optional(),
  promotionReason: PromotionReasonSchema.optional(),
  manifest: WorktreeManifestSchema.optional(),
  patchDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  providerOperationKey: z.string().trim().min(1).max(240).optional(),
  providerRequestDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  verification: VerificationResultSchema.optional(),
  verificationAttempts: z.array(VerificationAttemptSchema).max(20).optional(),
  providerAudits: z.array(ProviderWriteAuditSchema).max(20).optional(),
  publicationCommit: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  publicationPolicyHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  investigationComment: InvestigationCommentPublicationSchema.optional(),
  recurrenceComment: InvestigationCommentPublicationSchema.optional(),
  sessionCleanup: InvestigationSessionCleanupSchema.optional(),
  providerReferences: z.array(ProviderObjectReferenceSchema).max(100).default([]),
  duplicateCandidates: z.array(ProviderObjectReferenceSchema).max(100).default([]),
  duplicateResolution: z.object({
    decision: z.enum(["novel", "duplicate", "reopen", "new-issue"]),
    actor: z.string().trim().min(1).max(240),
    decidedAt: z.string().datetime({ offset: true }),
    selectedReference: ProviderObjectReferenceSchema.optional(),
  }).optional(),
}).superRefine((job, context) => {
  if (job.state === "awaiting-recurrence-decision" && !job.recurrenceContext) {
    context.addIssue({
      code: "custom",
      path: ["recurrenceContext"],
      message:
        "A run awaiting a recurrence decision must carry its recurrence context.",
    });
  }
  if (job.state === "awaiting-operator-submission" && job.control !== "operator") {
    context.addIssue({
      code: "custom",
      path: ["control"],
      message:
        "A run awaiting operator submission must be operator-controlled.",
    });
  }
});
export type InvestigationJob = z.infer<typeof InvestigationJobSchema>;

export const ArtifactCategorySchema = z.enum([
  "raw-log", "normalized-event", "classifier-detail", "command-attempt", "engine-event-stream",
  "engine-limit-snapshot", "engine-consumption", "t3-transcript", "t3-orchestration-events",
  "t3-session-rollup", "diff", "patch", "worktree-manifest", "verification-output",
  "email-attachment", "email-decoded-evidence", "operator-attachment",
]);
export type ArtifactCategory = z.infer<typeof ArtifactCategorySchema>;

/** A scanned image or PDF an operator attached to an incident through the Hub. */
export const OPERATOR_ATTACHMENT_ARTIFACT_CATEGORY = "operator-attachment" as const;

export const ArtifactRecordSchema = z.object({
  id: z.string().regex(/^art_[\w.-]+$/).max(160),
  organizationId: OrganizationIdSchema,
  category: ArtifactCategorySchema,
  operationKey: z.string().trim().min(8).max(240).optional(),
  incidentId: z.string().trim().max(160).optional(),
  jobId: z.string().trim().max(160).optional(),
  objectKey: z.string().trim().min(1).max(2_000),
  contentType: z.string().trim().min(1).max(240),
  byteLength: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  // Operator attachments keep the uploaded name and the uploading member.
  filename: z.string().trim().min(1).max(240).optional(),
  uploadedBy: z.string().trim().min(1).max(240).optional(),
}).strict();
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const MobileInstallationIdSchema = z.string()
  .regex(/^mdi_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  .max(160);
export type MobileInstallationId = z.infer<
  typeof MobileInstallationIdSchema
>;

export const MobileNotificationPreferencesSchema = z.object({
  incidents: z.boolean().default(true),
  runs: z.boolean().default(true),
  approvals: z.boolean().default(true),
  agentHealth: z.boolean().default(true),
});
export type MobileNotificationPreferences = z.infer<
  typeof MobileNotificationPreferencesSchema
>;

export const MobileDeviceRegistrationSchema = z.object({
  id: z.string().regex(/^mob_[\w.-]+$/).max(160),
  organizationId: OrganizationIdSchema,
  userId: z.string().trim().min(1).max(240),
  // Optional only for safe loading of registrations created before the
  // installation-identity contract. Every new request must provide it.
  installationId: MobileInstallationIdSchema.optional(),
  platform: z.enum(["ios", "android"]),
  pushToken: z.string().trim().min(16).max(4_096),
  enabled: z.boolean().default(true),
  preferences: MobileNotificationPreferencesSchema.default({
    incidents: true,
    runs: true,
    approvals: true,
    agentHealth: true,
  }),
  registeredAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
}).strict();
export type MobileDeviceRegistration = z.infer<typeof MobileDeviceRegistrationSchema>;

export const MobileDeviceRegistrationViewSchema =
  MobileDeviceRegistrationSchema.omit({ pushToken: true });
export type MobileDeviceRegistrationView = z.infer<
  typeof MobileDeviceRegistrationViewSchema
>;

export const MobileDeviceRegistrationRequestSchema = z.object({
  installationId: MobileInstallationIdSchema,
  platform: z.enum(["ios", "android"]),
  pushToken: z.string().trim().min(16).max(4_096),
  preferences: MobileNotificationPreferencesSchema.optional(),
}).strict();
export type MobileDeviceRegistrationRequest = z.infer<typeof MobileDeviceRegistrationRequestSchema>;

export const AgentConnectionStateSchema = z.enum(["disconnected", "connecting", "authenticating", "reconciling", "connected", "backing-off", "stopped"]);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

const agentConnectionTransitions: Record<AgentConnectionState, readonly AgentConnectionState[]> = {
  disconnected: ["connecting", "stopped"],
  connecting: ["authenticating", "backing-off", "stopped"],
  authenticating: ["reconciling", "backing-off", "stopped"],
  reconciling: ["connected", "backing-off", "stopped"],
  connected: ["backing-off", "stopped"],
  "backing-off": ["connecting", "stopped"],
  stopped: [],
};

export function canTransitionAgentConnection(from: AgentConnectionState, to: AgentConnectionState): boolean {
  return agentConnectionTransitions[from].includes(to);
}

export const VerificationResumeRequestSchema = z.object({
  mode: z.enum(["run", "accept"]).default("run"),
}).strict();
export type VerificationResumeRequest = z.infer<
  typeof VerificationResumeRequestSchema
>;

export const EngineWorkspaceUpdateRequestSchema = z.object({
  status: z.enum(["retained", "removed", "missing"]),
  detail: z.string().trim().min(1).max(1_000).optional(),
}).strict();
export type EngineWorkspaceUpdateRequest = z.infer<
  typeof EngineWorkspaceUpdateRequestSchema
>;

export const InvestigationLeaseClaimSchema = z.object({
  jobId: z.string().trim().min(1).max(160),
  claimAttempt: z.number().int().positive(),
}).strict();
export type InvestigationLeaseClaim = z.infer<typeof InvestigationLeaseClaimSchema>;

export const InvestigationLeaseRenewalRequestSchema = z.object({
  claims: z.array(InvestigationLeaseClaimSchema).min(1).max(32),
}).strict();
export type InvestigationLeaseRenewalRequest = z.infer<typeof InvestigationLeaseRenewalRequestSchema>;

export const InvestigationLeaseRenewalResponseSchema = z.object({
  renewed: z.array(z.object({
    jobId: z.string().trim().min(1).max(160),
    claimAttempt: z.number().int().positive(),
    leaseExpiresAt: z.string().datetime({ offset: true }),
  }).strict()).max(32),
  rejected: z.array(InvestigationLeaseClaimSchema).max(32),
}).strict();
export type InvestigationLeaseRenewalResponse = z.infer<typeof InvestigationLeaseRenewalResponseSchema>;

export const InvestigationCancellationAcceptanceSchema = InvestigationLeaseClaimSchema;
export type InvestigationCancellationAcceptance = z.infer<typeof InvestigationCancellationAcceptanceSchema>;

export const DuplicateResolutionDecisionSchema = z.discriminatedUnion("decision", [
  z.object({
    decision: z.literal("novel"),
  }).strict(),
  z.object({
    decision: z.literal("duplicate"),
    selectedReference: ProviderObjectReferenceSchema,
  }).strict(),
  z.object({
    decision: z.literal("reopen"),
    selectedReference: ProviderObjectReferenceSchema,
  }).strict(),
  z.object({
    decision: z.literal("new-issue"),
    selectedReference: ProviderObjectReferenceSchema,
  }).strict(),
]);
export type DuplicateResolutionDecision = z.infer<typeof DuplicateResolutionDecisionSchema>;

export const JobQueueCleanupRequestSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("all"),
  }).strict(),
  z.object({
    scope: z.literal("selected"),
    jobIds: z.array(
      z.string().regex(/^job_[\w.-]+$/).max(160),
    ).min(1).max(1_000).refine(
      (values) => new Set(values).size === values.length,
      "Queued investigation identifiers must be unique.",
    ),
  }).strict(),
]);
export type JobQueueCleanupRequest = z.infer<typeof JobQueueCleanupRequestSchema>;

export interface SourceHealth {
  id: string;
  label: string;
  status: "online" | "idle" | "offline" | "disabled" | "paused";
  detail: string;
  lastActivityAt?: string;
  lastPolledAt?: string;
  lastSuccessfulPollAt?: string;
  nextPollAt?: string;
  lastPollResultCount?: number;
  lastPollNewEventCount?: number;
}

export interface MonitorSourceAdapter {
  readonly adapterIds: ReadonlySet<MonitorSourceDefinition["adapterId"]>;
  readonly shape: "push-tail" | "pull-poll" | "hybrid";
  configure(configuration: RepositoryConfiguration): void;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  refresh(sourceId?: string): Promise<void>;
  setPaused(paused: boolean, sourceId: string): boolean;
  healthList(): SourceHealth[];
}

export interface ProviderAuthenticationStatus {
  authenticated: boolean;
  accountLabel?: string;
  detail: string;
}

export interface ResolvedProviderRepository {
  slug: string;
  cloneUrl: string;
  webUrl: string;
  defaultBranch: string;
  providerProjectId?: string;
}

export type DuplicateSearchResult =
  | { outcome: "none" }
  | { outcome: "confident"; reference: ProviderObjectReference; confidence: number; rationale: string }
  | { outcome: "possible"; candidates: ProviderObjectReference[]; confidence: number; rationale: string };

export interface ProviderAdapter {
  readonly id: ProviderAdapterId;
  readonly capabilities: ReadonlySet<ProviderCapability>;
  probeAuthentication(binding?: ProviderBinding): Promise<ProviderAuthenticationStatus>;
  resolveRepository(binding: ProviderBinding, repository: RepositoryRef): Promise<ResolvedProviderRepository>;
  materializeCheckout(repository: ResolvedProviderRepository, destination: string): Promise<string>;
  searchDuplicates(incident: Incident, binding: ProviderBinding): Promise<DuplicateSearchResult>;
  findOperationReference(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    kind: "issue" | "change-request",
  ): Promise<ProviderObjectReference | undefined>;
  findPublishedChange?: PublishedChangeLookup;
  /** Observe a PR opened outside Faultline without claiming the work was verified. */
  findBranchChangeRequest?(input: {
    incident: Incident;
    binding: ProviderBinding;
    branch: string;
    baseBranch: string;
  }): Promise<ProviderObjectReference | undefined>;
  getReferenceStatus(
    reference: ProviderObjectReference,
    binding: ProviderBinding,
    repository: RepositoryRef,
  ): Promise<ProviderObjectReference | undefined>;
  createIssue(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    tags?: readonly string[],
  ): Promise<ProviderObjectReference>;
  reopenIssue?(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference>;
  closeIssue?(input: {
    jobId: string;
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference>;
  applyIssueTags?(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    tags: readonly string[];
  }): Promise<ProviderObjectReference>;
  upsertIssueComment?(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
    body: string;
  }): Promise<ProviderCommentReference>;
  publishChange(input: {
    incident: Incident;
    binding: ProviderBinding;
    branch: string;
    baseBranch: string;
    title: string;
    body: string;
    workingDirectory: string;
    operationKey: string;
    signal?: AbortSignal;
  }): Promise<ProviderObjectReference>;
  auditWrites(input: {
    incident: Incident;
    binding: ProviderBinding;
    repository: RepositoryRef;
    branch: string;
    expectedRemoteHead?: string;
    startedAt?: string;
    recordedReferences: ProviderObjectReference[];
    workingDirectory: string;
    /**
     * Set when the run is continuing after operator input on a retained
     * workspace. The operator and the engine turn they asked for both
     * commit on the working branch and may touch the review request, so
     * the audit records provider state without treating that movement as
     * an unexplained write.
     */
    operatorContinuation?: boolean;
  }): Promise<ProviderWriteAudit>;
}

export interface EngineClassificationCapability {
  nanoClass: boolean;
  miniClass: boolean;
}

export interface EngineRunRequest {
  runId?: string;
  incident: Incident;
  /** Sibling incidents from the same email that this run also covers. */
  combinedIncidents?: Incident[];
  policy: RepositoryPolicy;
  workingDirectory: string;
  repositoryRoot?: string;
  instructionFiles: string[];
  preSteeringInstructions?: string;
  imageAttachments?: Array<{
    type: "image";
    name: string;
    mimeType: string;
    sizeBytes: number;
    dataUrl: string;
  }>;
  /** Untrusted attachment manifest and bounded report text, first turn only. */
  evidenceContext?: string;
  issueReference?: ProviderObjectReference;
  settings?: StationPolicy["engineSettings"];
  route?: EngineRouteSelection;
  handoff?: {
    priorRoute: EngineRouteSelection;
    reason: EngineHandoffReason;
    priorSummary: string;
    manifest: WorktreeManifest;
    patchSha256: string;
    verification?: VerificationResult;
  };
  onActivity?: (
    event: EngineActivityEvent,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  onAdapterSelected?: (adapter: EngineAdapter) => void | Promise<void>;
  onSessionProgress?: (
    progress: EngineSessionProgress,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface EngineSessionProgress {
  adapterId: string;
  sessionId?: string;
  phase?: "session-created" | "synchronized" | "snapshot" | "event" | "completed" | "failed";
  status: "running" | "completed" | "interrupted" | "failed";
  cursor?: number;
  eventStream?: string;
  t3Transcript?: string;
  t3OrchestrationEvents?: string;
  t3Environment?: T3EnvironmentReference;
  t3Project?: T3ProjectReference;
  t3Session?: T3SessionReference;
  engineFailure?: EngineFailureStatus;
  detail?: string;
}

export interface EngineRunResult {
  finalResponse: string;
  /** Newline-delimited engine events retained as a detailed, short-lived artifact. */
  eventStream: string;
  /** Canonical T3 records retained centrally when the T3 adapter is active. */
  t3Transcript?: string;
  t3OrchestrationEvents?: string;
  sessionId?: string;
  consumption?: EngineConsumption;
  t3Environment?: T3EnvironmentReference;
  t3Project?: T3ProjectReference;
  t3Session?: T3SessionReference;
}

export interface EngineResumeRequest {
  sessionId: string;
  message: string;
  cursor?: number;
  t3Session?: T3SessionReference;
}

export interface EngineAdapter {
  readonly id: string;
  readonly classification: EngineClassificationCapability;
  readonly supportsSessionResume?: boolean;
  /** T3 route changes must create a new session; legacy adapters may opt in. */
  readonly supportsRouteHandoffResume?: boolean;
  accountReport(): EngineAccountReport;
  refreshAccounts(): Promise<EngineAccountReport>;
  modelCatalog?(): EngineModelCatalog;
  refreshModelCatalog?(): Promise<EngineModelCatalog>;
  configureClassification?(policy: TriagePolicy): void;
  linkAccount?(): Promise<{ started: boolean; instructions: string }>;
  watchAccountChanges?(onChange: () => void): Promise<() => void>;
  classify(
    task: TriageTask,
    signal?: AbortSignal,
    route?: EngineRouteSelection,
  ): Promise<EngineClassificationResult>;
  classifyDuplicate?(
    task: TriageTask,
    signal?: AbortSignal,
    route?: EngineRouteSelection,
  ): Promise<DuplicateClassificationResult>;
  run(request: EngineRunRequest): Promise<EngineRunResult>;
  resume?(
    request: EngineRunRequest,
    input: EngineResumeRequest,
  ): Promise<EngineRunResult>;
  steer?(runId: string, message: string): Promise<void>;
  interrupt?(runId: string): Promise<void>;
  archiveSession?(sessionId: string): Promise<void>;
  /** Read canonical submitted prompts without resuming or modifying the engine thread. */
  readSessionPromptCount?(sessionId: string, mergedAt?: string, signal?: AbortSignal): Promise<SessionPromptCount>;
}
