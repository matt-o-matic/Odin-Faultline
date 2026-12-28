import { z } from "zod";
import {
  AuditEventSchema,
  CommandOutcomeCodeSchema,
  OrganizationIdSchema,
} from "./fabric.js";

export const OperationalOutcomeCountSchema = z.object({
  code: CommandOutcomeCodeSchema,
  count: z.number().int().nonnegative(),
}).strict();
export type OperationalOutcomeCount = z.infer<
  typeof OperationalOutcomeCountSchema
>;

export const CommandLatencySummarySchema = z.object({
  samples: z.number().int().nonnegative(),
  averageSeconds: z.number().nonnegative(),
  p95Seconds: z.number().nonnegative(),
  maximumSeconds: z.number().nonnegative(),
}).strict();
export type CommandLatencySummary = z.infer<
  typeof CommandLatencySummarySchema
>;

export const RetentionMetricsSchema = z.object({
  sweeps: z.number().int().nonnegative(),
  queuedArtifactDeletions: z.number().int().nonnegative(),
  detailedRecordsPruned: z.number().int().nonnegative(),
  highLevelRecordsDeleted: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
}).strict();
export type RetentionMetrics = z.infer<typeof RetentionMetricsSchema>;

const stateCount = <T extends z.ZodType>(state: T) => z.object({
  state,
  count: z.number().int().nonnegative(),
}).strict();

export const AgentStateMetricsSchema = z.object({
  lifecycle: z.array(stateCount(z.enum([
    "setup", "active", "decommission_pending", "decommissioned", "revoked",
  ]))).max(5),
  connectivity: z.array(stateCount(z.enum([
    "never-reported", "connected", "disconnected",
  ]))).max(3),
  health: z.array(stateCount(z.enum([
    "unknown", "healthy", "degraded", "unhealthy", "offline", "stale",
  ]))).max(6),
  readiness: z.array(stateCount(z.enum([
    "ready", "not_ready", "not_applicable",
  ]))).max(3),
  configuration: z.array(stateCount(z.enum([
    "unknown", "current", "drifted", "rejected",
  ]))).max(4),
}).strict();
export type AgentStateMetrics = z.infer<typeof AgentStateMetricsSchema>;

export const BrokerMetricsSnapshotSchema = z.object({
  organizationId: OrganizationIdSchema.optional(),
  capturedAt: z.string().datetime({ offset: true }),
  connectedAgents: z.number().int().nonnegative(),
  disconnectedAgents: z.number().int().nonnegative(),
  neverReportedAgents: z.number().int().nonnegative(),
  totalAgents: z.number().int().nonnegative(),
  maximumHeartbeatAgeSeconds: z.number().int().nonnegative(),
  desiredStateDrift: z.number().int().nonnegative(),
  agentReconnects: z.number().int().nonnegative(),
  activeSessions: z.number().int().nonnegative(),
  websocketSessions: z.number().int().nonnegative(),
  sessionReplacements: z.number().int().nonnegative(),
  agentStates: AgentStateMetricsSchema,
  queueDepth: z.number().int().nonnegative(),
  triageQueueDepth: z.number().int().nonnegative(),
  commandQueueDepth: z.number().int().nonnegative(),
  activeInvestigationLeases: z.number().int().nonnegative(),
  activeCommandLeases: z.number().int().nonnegative(),
  oldestJobLeaseAgeSeconds: z.number().int().nonnegative(),
  oldestCommandLeaseAgeSeconds: z.number().int().nonnegative(),
  commandRetries: z.number().int().nonnegative(),
  commandRejections: z.number().int().nonnegative(),
  commandFailures: z.number().int().nonnegative(),
  commandExpirations: z.number().int().nonnegative(),
  commandDeadLetters: z.number().int().nonnegative(),
  commandLatency: CommandLatencySummarySchema,
  averageCommandLatencySeconds: z.number().nonnegative(),
  rejectionReasons: z.array(OperationalOutcomeCountSchema).max(20),
  failureReasons: z.array(OperationalOutcomeCountSchema).max(20),
  firstOccurrenceTriage: z.number().int().nonnegative(),
  recurrencePromotions: z.number().int().nonnegative(),
  fatalPromotions: z.number().int().nonnegative(),
  possibleDuplicates: z.number().int().nonnegative(),
  investigationFailures: z.number().int().nonnegative(),
  lowPriorityCleanup: z.number().int().nonnegative(),
  retention: RetentionMetricsSchema,
}).strict();
export type BrokerMetricsSnapshot = z.infer<
  typeof BrokerMetricsSnapshotSchema
>;

export const AuditPageQuerySchema = z.object({
  incidentId: z.string().regex(/^inc_[\w.-]+$/).max(160).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  outcome: z.enum(["attempted", "succeeded", "partial", "failed", "rejected"]).optional(),
  actionPrefix: z.string().trim().min(1).max(120).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  if (value.from && value.to && value.from > value.to) {
    context.addIssue({
      code: "custom",
      path: ["from"],
      message: "from must not be later than to",
    });
  }
});
export type AuditPageQuery = z.infer<typeof AuditPageQuerySchema>;

export const AuditPageSchema = z.object({
  items: z.array(AuditEventSchema).max(100),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive().max(100),
  total: z.number().int().nonnegative(),
}).strict();
export type AuditPage = z.infer<typeof AuditPageSchema>;
