import type { InvestigationAgentSummary } from "./investigation-agent.js";
import type { PrBabysittingSummary } from "./pr-babysitting.js";
import { z } from "zod";
import { JevRouteSchema } from "./jev-recommendation.js";
import { EngineAttentionSchema } from "./engine-attention.js";

import {
  AgentIdSchema,
  IncidentSchema,
  type Incident,
} from "./fabric.js";
import {
  IncidentManualStartSchema,
  IncidentStationReadinessSchema,
} from "./incident-readiness.js";
import {
  ApprovalRecordSchema,
  InvestigationJobSchema,
  type InvestigationJob,
  ProviderObjectReferenceSchema,
  RecurrenceDecisionContextSchema,
  RunControlSchema,
} from "./runtime.js";

export const RunActionAvailabilitySchema = z.object({
  allowed: z.boolean(),
  reason: z.string().trim().min(1).max(1_000),
}).strict();
export type RunActionAvailability = z.infer<
  typeof RunActionAvailabilitySchema
>;

export const IncidentActionsSchema = z.object({
  merge: RunActionAvailabilitySchema,
  markDuplicate: RunActionAvailabilitySchema,
  separate: RunActionAvailabilitySchema,
  dismissSuggestion: RunActionAvailabilitySchema,
}).strict();
export type IncidentActions = z.infer<typeof IncidentActionsSchema>;

export const InvestigationLaunchOptionsSchema = z.object({
  autoBabysitPr: z.boolean().optional(),
  jevUnavailableReason: z.string().max(1_000).optional(),
  jevRecommendation: z.object({
    assessmentId: z.string(),
    route: JevRouteSchema,
  }).strict().optional(),
  unavailableStations: z.array(EngineAttentionSchema.extend({
    agentId: AgentIdSchema,
    deviceId: z.string().max(160).optional(),
    displayName: z.string().max(240),
    repositories: z.array(z.string().max(240)).max(500),
  }).strict()).max(500).optional(),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  repositories: z.array(
    z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  ).max(500),
  engineRouteOverride: z.object({
    adapterId: z.string().trim().min(1).max(160),
    modelId: z.string().trim().min(1).max(160),
    reasoningEffort: z.string().trim().min(1).max(160).optional(),
  }).strict().optional(),
  models: z.array(z.object({
    adapterId: z.string().trim().min(1).max(160),
    modelId: z.string().trim().min(1).max(160),
    displayName: z.string().trim().min(1).max(240).optional(),
    reasoningEfforts: z.array(
      z.string().trim().min(1).max(160),
    ).max(20).default([]),
    defaultReasoningEffort: z.string().trim().min(1).max(160).optional(),
    repositories: z.array(
      z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    ).max(500),
  }).strict()).max(500),
}).strict();
export type InvestigationLaunchOptions = z.infer<
  typeof InvestigationLaunchOptionsSchema
>;

export const IncidentAttentionSchema = z.object({
  reason: z.enum(["operator-hold", "approval", "pull-request", "recurrence", "duplicate-review", "duplicate-suggestion", "checkout-required", "blocked", "verification-failed", "failed"]),
  label: z.string().max(500),
  priority: z.number().int().min(1).max(8),
  runId: z.string().max(160).optional(),
  actor: z.string().max(240).optional(),
}).strict();
export type IncidentAttention = z.infer<typeof IncidentAttentionSchema>;

export const IncidentDetailSchema = z.object({
  attention: z.array(IncidentAttentionSchema).max(9).optional(),
  incident: IncidentSchema,
  investigation: InvestigationJobSchema.optional(),
  availableRepositories: z.array(
    z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  ).max(500).default([]),
  manualStart: IncidentManualStartSchema,
  verification: z.object({
    fullSuiteConfigured: z.boolean(),
  }).strict().default({ fullSuiteConfigured: false }),
  stationReadiness: z.array(IncidentStationReadinessSchema).max(100),
  actions: IncidentActionsSchema.optional(),
  // The cluster total: this incident's occurrences plus its linked
  // duplicates'. Present only when duplicates are collapsed under it.
  aggregateOccurrences: z.number().int().positive().optional(),
  linkedDuplicateCount: z.number().int().positive().optional(),
  /** Estimated API cost of every run of this incident. */
  estimatedCostUsd: z.number().nonnegative().optional(),
}).strict();
export type IncidentDetail = z.infer<typeof IncidentDetailSchema>;

/** A bounded top-level incident row with summary data for its cluster. */
export interface IncidentListItem extends Incident {
  manualStart?: IncidentDetail["manualStart"];
  prBabysitting?: PrBabysittingSummary;
  investigationAgent?: InvestigationAgentSummary;
  /** Estimated API cost of every run of this incident. */
  estimatedCostUsd?: number;
  attention?: IncidentAttention[];
  /** @deprecated List responses omit child documents; use the duplicates endpoint. */
  linkedDuplicates?: Incident[];
  linkedDuplicateCount?: number;
  combinedIncidentCount?: number;
  aggregateOccurrences?: number;
}

export interface IncidentListResponse {
  items: IncidentListItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface IncidentLinkedDuplicateListResponse {
  items: Incident[];
  page: number;
  pageSize: number;
  total: number;
}

/**
 * A sibling incident split from the same source email as the requested
 * incident, with the server's verdict on whether it can be folded into a
 * run started from that incident.
 */
export interface IncidentEmailSibling extends Incident {
  /** The sibling's own most recent authoritative run, if any. */
  investigationId?: string;
  investigationState?: InvestigationJob["state"];
  /** Whether this sibling may be combined into a run from the requested incident. */
  combinable: boolean;
  combinableReason: string;
}

export interface IncidentEmailSiblingListResponse {
  intakeId?: string;
  subject?: string;
  items: IncidentEmailSibling[];
}

export const RunAssignedStationSchema = z.object({
  stationId: AgentIdSchema,
  label: z.string().trim().min(1).max(240),
  lifecycleState: z.enum([
    "setup",
    "active",
    "decommission_pending",
    "decommissioned",
    "revoked",
  ]).optional(),
  healthState: z.enum([
    "unknown",
    "healthy",
    "degraded",
    "unhealthy",
    "offline",
    "stale",
  ]).optional(),
  readinessState: z.enum(["ready", "not_ready", "not_applicable"]).optional(),
  connectionState: z.enum([
    "disconnected",
    "authenticating",
    "reconciling",
    "connecting",
    "connected",
    "fallback",
    "reconnecting",
    "stopped",
  ]).optional(),
  observedAt: z.string().datetime({ offset: true }).optional(),
  activeInvestigations: z.number().int().nonnegative().optional(),
  maximumConcurrent: z.number().int().positive().optional(),
}).strict();
export type RunAssignedStation = z.infer<typeof RunAssignedStationSchema>;

export const RunModeSchema = z.enum([
  "working",
  "decision-operator",
  "decision-recurrence",
  "decision-approval",
  "blocked",
  "failed",
  "done",
  "legacy-duplicate-review",
]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RunDetailSchema = z.object({
  job: InvestigationJobSchema,
  incident: IncidentSchema,
  approval: ApprovalRecordSchema.optional(),
  mode: RunModeSchema.optional(),
  control: RunControlSchema.optional(),
  pipeline: z.object({ stage: z.string().max(160), nextAction: z.string().max(1_000) }).strict().optional(),
  recurrence: RecurrenceDecisionContextSchema.optional(),
  queue: z.object({
    position: z.number().int().positive(),
    total: z.number().int().positive(),
  }).strict().optional(),
  assignedStation: RunAssignedStationSchema.optional(),
  stationReadiness: z.array(IncidentStationReadinessSchema).max(100),
  actions: z.object({
    cancel: RunActionAvailabilitySchema,
    retry: RunActionAvailabilitySchema,
    revalidate: RunActionAvailabilitySchema,
    cleanup: RunActionAvailabilitySchema,
    workspaceCleanup: RunActionAvailabilitySchema,
    archive: RunActionAvailabilitySchema,
    restore: RunActionAvailabilitySchema,
    delete: RunActionAvailabilitySchema,
    steer: RunActionAvailabilitySchema.optional(),
    pauseAfterTurn: RunActionAvailabilitySchema.optional(),
    stopNow: RunActionAvailabilitySchema.optional(),
    resumeAutomation: RunActionAvailabilitySchema.optional(),
    followUp: RunActionAvailabilitySchema.optional(),
    submitCurrentWork: RunActionAvailabilitySchema.optional(),
    approve: RunActionAvailabilitySchema.optional(),
    reject: RunActionAvailabilitySchema.optional(),
    recurrenceReopen: RunActionAvailabilitySchema.optional(),
    recurrenceCreateNew: RunActionAvailabilitySchema.optional(),
    acceptVerification: RunActionAvailabilitySchema.optional(),
    acceptWork: RunActionAvailabilitySchema.optional(),
    setPriority: RunActionAvailabilitySchema.optional(),
    resolveLegacyDuplicate: RunActionAvailabilitySchema.optional(),
  }).strict(),
}).strict();
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const ApprovalDetailSchema = z.object({
  approval: ApprovalRecordSchema,
  job: InvestigationJobSchema,
  incident: IncidentSchema,
  actions: z.object({
    approve: RunActionAvailabilitySchema,
    reject: RunActionAvailabilitySchema,
  }).strict(),
  providerReferences: z.array(ProviderObjectReferenceSchema).max(100),
}).strict();
export type ApprovalDetail = z.infer<typeof ApprovalDetailSchema>;
