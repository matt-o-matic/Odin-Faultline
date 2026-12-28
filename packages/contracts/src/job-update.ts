import { z } from "zod";
import {
  EngineActivityEventSchema,
  EngineWorkspaceSchema,
  InvestigationCommentPublicationSchema,
  InvestigationFeedbackSchema,
  InvestigationFailureCheckpointSchema,
  InvestigationSessionCleanupSchema,
  JobStateSchema,
  PendingEngineFollowUpSchema,
  PendingOperatorSubmissionSchema,
  PendingVerificationResumeSchema,
  ProviderObjectReferenceSchema,
  RecurrenceDecisionContextSchema,
  ProviderWriteAuditSchema,
  RunControlSchema,
  VerificationAttemptSchema,
  VerificationResultSchema,
  EngineFailureStatusSchema,
  WorktreeManifestSchema,
  type JobState,
} from "./runtime.js";
import { EngineRouteEventSchema } from "./engine-routing.js";
import {
  T3AutomationStateSchema,
  T3EnvironmentReferenceSchema,
  T3ProjectReferenceSchema,
  T3SessionReferenceSchema,
  T3ArchivePendingSchema,
} from "./t3.js";

/**
 * The station-to-broker job update contract: the fields a claimed-work
 * PATCH may carry, with the park-state refinement shared by the
 * claimed and unclaimed variants.
 */
const JobUpdateShape = z.object({
  state: JobStateSchema,
  message: InvestigationFeedbackSchema.optional(),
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
  t3Sessions: z.array(T3SessionReferenceSchema).max(50).optional(),
  t3ArchivePending: z.array(T3ArchivePendingSchema).max(500).optional(),
  control: RunControlSchema.optional(),
  engineWorkspace: EngineWorkspaceSchema.optional(),
  pendingEngineFollowUp: PendingEngineFollowUpSchema.nullable().optional(),
  pendingVerificationResume: PendingVerificationResumeSchema
    .nullable()
    .optional(),
  pendingOperatorSubmission: PendingOperatorSubmissionSchema
    .nullable()
    .optional(),
  failureCheckpoint: InvestigationFailureCheckpointSchema.nullable().optional(),
  recurrenceContext: RecurrenceDecisionContextSchema.optional(),
  githubIssueUrl: z.string().url().optional(),
  pullRequestUrl: z.string().url().optional(),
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
  providerReferences: z.array(ProviderObjectReferenceSchema).max(100).optional(),
  duplicateCandidates: z.array(ProviderObjectReferenceSchema).max(100).optional(),
});

const requireRecurrenceContextOnPark = (
  update: { state: JobState; recurrenceContext?: unknown },
  context: z.RefinementCtx,
): void => {
  if (
    update.state === "awaiting-recurrence-decision"
    && !update.recurrenceContext
  ) {
    context.addIssue({
      code: "custom",
      path: ["recurrenceContext"],
      message:
        "Parking a recurrence decision requires its matched tracker context.",
    });
  }
};

export const JobUpdateSchema =
  JobUpdateShape.superRefine(requireRecurrenceContextOnPark);
export type JobUpdate = z.infer<typeof JobUpdateSchema>;

export const ClaimedJobUpdateSchema = JobUpdateShape.extend({
  claimAttempt: z.number().int().positive(),
}).passthrough().superRefine(requireRecurrenceContextOnPark);
export type ClaimedJobUpdate = z.infer<typeof ClaimedJobUpdateSchema>;
