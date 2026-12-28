import { z } from "zod";
import { T3SessionUsageSchema } from "./t3-usage.js";
import { SessionPromptCountSchema } from "./run-follow-ups.js";

const T3IdentifierSchema = z.string().trim().min(1).max(240);

export const T3ThreadModelOptionsSchema = z.object({
  providerId: T3IdentifierSchema,
  current: z.object({
    instanceId: T3IdentifierSchema.optional(),
    model: T3IdentifierSchema.optional(),
    options: z.array(z.object({ id: T3IdentifierSchema, value: z.union([z.string().max(240), z.boolean()]) })).optional(),
  }).optional(),
  models: z.array(z.object({
    modelId: T3IdentifierSchema,
    displayName: z.string().max(240).optional(),
    reasoningEfforts: z.array(T3IdentifierSchema),
    defaultReasoningEffort: T3IdentifierSchema.optional(),
  })),
});
export type T3ThreadModelOptions = z.infer<typeof T3ThreadModelOptionsSchema>;

export const T3EnvironmentPlatformSchema = z.object({
  os: z.enum(["darwin", "linux", "windows", "unknown"]),
  arch: z.enum(["arm64", "x64", "other"]),
}).strict();
export type T3EnvironmentPlatform = z.infer<typeof T3EnvironmentPlatformSchema>;

export const T3EnvironmentCapabilitiesSchema = z.object({
  repositoryIdentity: z.boolean().default(false),
  connectionProbe: z.boolean().optional(),
  threadSettlement: z.boolean().optional(),
  threadSnooze: z.boolean().optional(),
  threadTitleRegeneration: z.boolean().optional(),
  serverSelfUpdate: z.enum(["boot-service", "respawn", "desktop-managed"]).optional(),
  serverSelfUpdateProgress: z.boolean().optional(),
}).strict();
export type T3EnvironmentCapabilities = z.infer<
  typeof T3EnvironmentCapabilitiesSchema
>;

export const T3EnvironmentReferenceSchema = z.object({
  environmentId: T3IdentifierSchema,
  endpoint: z.string().url(),
  serverVersion: z.string().trim().min(1).max(160).optional(),
  platform: T3EnvironmentPlatformSchema.optional(),
  capabilities: T3EnvironmentCapabilitiesSchema.default({ repositoryIdentity: false }),
  status: z.enum(["available", "unavailable", "disconnected"]),
  observedAt: z.string().datetime({ offset: true }),
}).strict();
export type T3EnvironmentReference = z.infer<
  typeof T3EnvironmentReferenceSchema
>;

export const T3ProjectReferenceSchema = z.object({
  environmentId: T3IdentifierSchema,
  projectId: T3IdentifierSchema,
  workspaceRoot: z.string().trim().min(1).max(4_096),
  observedAt: z.string().datetime({ offset: true }),
}).strict();
export type T3ProjectReference = z.infer<typeof T3ProjectReferenceSchema>;

export const T3AutomationStateSchema = z.object({
  mode: z.enum(["enabled", "pause-after-turn", "paused"]),
  requestedBy: z.string().trim().min(1).max(240).optional(),
  requestedAt: z.string().datetime({ offset: true }).optional(),
  reason: z.string().trim().max(1_000).optional(),
  cursor: z.number().int().nonnegative().default(0),
  gapDetected: z.boolean().default(false),
  snapshotResetReason: z.literal("upstream-snapshot-with-replay-cursor").optional(),
  lastSyncedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type T3AutomationState = z.infer<typeof T3AutomationStateSchema>;

export const T3SyncStatusSchema = z.enum([
  "idle",
  "syncing",
  "current",
  "offline",
  "error",
]);
export type T3SyncStatus = z.infer<typeof T3SyncStatusSchema>;

export const T3SyncStateSchema = z.object({
  status: T3SyncStatusSchema,
  stationId: T3IdentifierSchema,
  updatedAt: z.string().datetime({ offset: true }),
  lastSyncedAt: z.string().datetime({ offset: true }).optional(),
  cursor: z.number().int().nonnegative().optional(),
  detail: z.string().trim().max(1_000).optional(),
  verificationStale: z.boolean().default(false),
  workspaceChangedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type T3SyncState = z.infer<typeof T3SyncStateSchema>;

export const T3SyncPresenceRequestSchema = z.object({
  viewerId: z.string().regex(/^view_[A-Za-z0-9_-]{16,160}$/).max(165),
}).strict();
export type T3SyncPresenceRequest = z.infer<
  typeof T3SyncPresenceRequestSchema
>;

export const T3SyncDemandSchema = z.object({
  runId: T3IdentifierSchema,
  stationId: T3IdentifierSchema,
  expiresAt: z.string().datetime({ offset: true }),
}).strict();
export type T3SyncDemand = z.infer<typeof T3SyncDemandSchema>;

export const T3SessionStatusSchema = z.enum([
  "running",
  "completed",
  "interrupted",
  "failed",
  "archived",
]);
export type T3SessionStatus = z.infer<typeof T3SessionStatusSchema>;

export const T3CursorStateSchema = z.enum([
  "continuous",
  "snapshot-reset",
  "gap-detected",
]);
export type T3CursorState = z.infer<typeof T3CursorStateSchema>;

export const T3CommandLedgerEntrySchema = z.object({
  commandId: T3IdentifierSchema,
  type: T3IdentifierSchema,
  createdAt: z.string().datetime({ offset: true }),
  receiptSequence: z.number().int().nonnegative().optional(),
  actor: z.enum(["faultline", "human", "provider", "t3", "system"]).optional(),
}).strict();
export type T3CommandLedgerEntry = z.infer<typeof T3CommandLedgerEntrySchema>;

export const T3SessionReferenceSchema = z.object({
  promptCount: SessionPromptCountSchema.optional(),
  sessionId: T3IdentifierSchema,
  environmentId: T3IdentifierSchema,
  projectId: T3IdentifierSchema,
  threadId: T3IdentifierSchema,
  adapterId: T3IdentifierSchema,
  accountId: T3IdentifierSchema,
  modelId: T3IdentifierSchema,
  reasoningEffort: T3IdentifierSchema.optional(),
  worktreePath: z.string().trim().min(1).max(4_096),
  routeSelectionId: z.string().trim().min(1).max(240),
  runtimeMode: z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]).optional(),
  interactionMode: z.enum(["default", "plan"]).optional(),
  modelOptions: z.array(z.object({
    id: T3IdentifierSchema,
    value: z.union([z.string().trim().min(1).max(240), z.boolean()]),
  }).strict()).max(50).optional(),
  commandLedger: z.array(T3CommandLedgerEntrySchema).max(1_000).optional(),
  status: T3SessionStatusSchema,
  active: z.boolean(),
  cursor: z.number().int().nonnegative(),
  cursorState: T3CursorStateSchema.default("continuous"),
  gapDetected: z.boolean().default(false),
  captureGeneration: T3IdentifierSchema.optional(),
  snapshotResetFromCursor: z.number().int().nonnegative().optional(),
  snapshotResetAt: z.string().datetime({ offset: true }).optional(),
  snapshotResetReason: z.literal("upstream-snapshot-with-replay-cursor").optional(),
  archiveComplete: z.boolean().default(true),
  startedAt: z.string().datetime({ offset: true }),
  endedAt: z.string().datetime({ offset: true }).optional(),
  t3Url: z.string().url().optional(),
  usage: T3SessionUsageSchema.optional(),
}).strict();
export type T3SessionReference = z.infer<typeof T3SessionReferenceSchema>;

export const T3ArchivePendingSchema = z.object({
  chunkId: T3IdentifierSchema,
  operationKey: T3IdentifierSchema,
  category: z.enum(["t3-transcript", "t3-orchestration-events", "t3-session-rollup"]),
  contentType: z.string().trim().min(1).max(160),
  sessionId: T3IdentifierSchema,
  threadId: T3IdentifierSchema,
  captureGeneration: T3IdentifierSchema,
  cursor: z.number().int().nonnegative(),
  startSequence: z.number().int().nonnegative(),
  endSequence: z.number().int().nonnegative(),
  chunkIndex: z.number().int().nonnegative(),
  chunkCount: z.number().int().positive(),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  spoolPath: z.string().trim().min(1).max(4_096),
  createdAt: z.string().datetime({ offset: true }),
  attempts: z.number().int().nonnegative().default(0),
  lastError: z.string().trim().max(2_000).optional(),
}).strict();
export type T3ArchivePending = z.infer<typeof T3ArchivePendingSchema>;

export const T3CommandReceiptSchema = z.object({
  commandId: T3IdentifierSchema,
  sequence: z.number().int().nonnegative(),
  acceptedAt: z.string().datetime({ offset: true }),
}).strict();
export type T3CommandReceipt = z.infer<typeof T3CommandReceiptSchema>;

export const T3CanonicalEventSchema = z.object({
  sequence: z.number().int().nonnegative(),
  eventId: T3IdentifierSchema.optional(),
  aggregateKind: z.string().trim().min(1).max(80).optional(),
  aggregateId: T3IdentifierSchema.optional(),
  threadId: T3IdentifierSchema.optional(),
  commandId: T3IdentifierSchema.nullable().optional(),
  causationEventId: T3IdentifierSchema.nullable().optional(),
  correlationId: T3IdentifierSchema.nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  actor: z.enum(["faultline", "human", "t3", "provider", "system"]).optional(),
  occurredAt: z.string().datetime({ offset: true }),
  type: T3IdentifierSchema,
  payload: z.unknown(),
}).passthrough();
export type T3CanonicalEvent = z.infer<typeof T3CanonicalEventSchema>;
