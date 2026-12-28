import { z } from "zod";
import { PrReviewDecisionLogSchema } from "./pr-babysitting.js";
import {
  DEFAULT_ORGANIZATION_ID,
  ErrorSourceSchema,
  OrganizationIdSchema,
  RepositoryRefSchema,
  SeveritySchema,
} from "./fabric-core.js";

export const AuditEventSchema = z.object({
  id: z.string().regex(/^aud_[\w.-]+$/),
  organizationId: OrganizationIdSchema,
  actor: z.string().trim().min(1).max(240),
  action: z.string().trim().min(1).max(240),
  targetType: z.string().trim().min(1).max(120),
  targetId: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(2_000).optional(),
  outcome: z.enum(["attempted", "succeeded", "partial", "failed", "rejected"]),
  at: z.string().datetime({ offset: true }),
  correlationId: z.string().trim().min(1).max(160).optional(),
  traceId: z.string().trim().min(1).max(160).optional(),
  beforeRevisionId: z.string().max(160).optional(),
  afterRevisionId: z.string().max(160).optional(),
  prReviewDecision: PrReviewDecisionLogSchema.optional(),
  counts: z.object({
    queuedArtifactDeletions: z.number().int().nonnegative().optional(),
    detailedRecordsPruned: z.number().int().nonnegative().optional(),
    highLevelRecordsDeleted: z.number().int().nonnegative().optional(),
  }).strict().optional(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const ObservedErrorSchema = z.object({
  organizationId: OrganizationIdSchema.default(DEFAULT_ORGANIZATION_ID),
  source: ErrorSourceSchema,
  service: z.string().min(1).max(120),
  environment: z.string().min(1).max(80).default("unknown"),
  severity: SeveritySchema.default("error"),
  message: z.string().min(1).max(20_000),
  stack: z.string().max(80_000).optional(),
  occurredAt: z.string().datetime({ offset: true }),
  repository: RepositoryRefSchema.optional(),
  attributes: z.record(z.string(), z.string()).default({}),
});
export type ObservedError = z.infer<typeof ObservedErrorSchema>;

export const ErrorEventDeliverySchema = z.object({
  deliveryId: z.string().regex(/^evt_[\w.-]+$/).max(180),
  correlationId: z.string().trim().min(1).max(160).optional(),
  traceId: z.string().trim().min(1).max(160).optional(),
  error: ObservedErrorSchema,
}).passthrough();
export type ErrorEventDelivery = z.infer<typeof ErrorEventDeliverySchema>;

export const ErrorEventBatchSchema = z.object({
  events: z.array(ErrorEventDeliverySchema).min(1).max(100),
}).passthrough();
export type ErrorEventBatch = z.infer<typeof ErrorEventBatchSchema>;

export const ErrorEventBatchAcknowledgementSchema = z.object({
  acknowledged: z.array(z.string().regex(/^evt_[\w.-]+$/)).max(100),
  rejected: z.array(z.object({
    index: z.number().int().min(0).max(99),
    deliveryId: z.string().trim().min(1).max(180).optional(),
    reason: z.string().trim().min(1).max(500),
  }).passthrough()).max(100).default([]),
}).passthrough();
export type ErrorEventBatchAcknowledgement = z.infer<
  typeof ErrorEventBatchAcknowledgementSchema
>;

export function partitionErrorEventBatch(input: unknown): {
  events: ErrorEventDelivery[];
  rejected: ErrorEventBatchAcknowledgement["rejected"];
} | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const values = (input as { events?: unknown }).events;
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
    return undefined;
  }
  const events: ErrorEventDelivery[] = [];
  const rejected: ErrorEventBatchAcknowledgement["rejected"] = [];
  values.forEach((value, index) => {
    const parsed = ErrorEventDeliverySchema.safeParse(value);
    if (parsed.success) {
      events.push(parsed.data);
      return;
    }
    const deliveryId = value && typeof value === "object"
      && !Array.isArray(value)
      && typeof (value as { deliveryId?: unknown }).deliveryId === "string"
      ? (value as { deliveryId: string }).deliveryId.slice(0, 180)
      : undefined;
    rejected.push({
      index,
      deliveryId: deliveryId || undefined,
      reason: parsed.error.issues[0]?.message ?? "Invalid error event.",
    });
  });
  return { events, rejected };
}

export const IncidentStatusSchema = z.enum([
  "new",
  "triaged",
  "acknowledged",
  "known",
  "queued",
  "investigating",
  "resolved",
  "failed",
]);
export type IncidentStatus = z.infer<typeof IncidentStatusSchema>;

export const IncidentStateSchema = z.enum([
  "open",
  "active",
  "blocked",
  "closed",
]);
export type IncidentState = z.infer<typeof IncidentStateSchema>;

export const IncidentClosureCodeSchema = z.enum([
  "irrelevant",
  "not-an-issue",
  "already-addressed",
]);
export type IncidentClosureCode = z.infer<typeof IncidentClosureCodeSchema>;

export const IncidentClosureSchema = z.object({
  code: IncidentClosureCodeSchema,
  note: z.string().trim().min(1).max(2_000).optional(),
  closedAt: z.string().datetime({ offset: true }),
  closedBy: z.string().trim().min(1).max(240),
}).strict();
export type IncidentClosure = z.infer<typeof IncidentClosureSchema>;

export const IncidentClosureRequestSchema = z.object({
  code: IncidentClosureCodeSchema,
  note: z.string().trim().min(1).max(2_000).optional(),
}).strict();
export type IncidentClosureRequest = z.infer<typeof IncidentClosureRequestSchema>;

export const IncidentBulkUpdateRequestSchema = z.object({
  incidentIds: z.array(z.string().trim().min(1).max(160))
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Incident IDs must be unique.",
    }),
  state: IncidentStateSchema.optional(),
  status: IncidentStatusSchema.optional(),
  closure: IncidentClosureRequestSchema.optional(),
}).strict().superRefine((request, context) => {
  if (!request.state && !request.status) {
    context.addIssue({
      code: "custom",
      path: [],
      message: "A state or status change is required.",
    });
  }
  if (request.state === "closed" && !request.closure) {
    context.addIssue({
      code: "custom",
      path: ["closure"],
      message: "Closing incidents requires a closing code.",
    });
  }
  if (request.state !== "closed" && request.closure) {
    context.addIssue({
      code: "custom",
      path: ["closure"],
      message: "Closure details are only valid when closing incidents.",
    });
  }
});
export type IncidentBulkUpdateRequest = z.infer<
  typeof IncidentBulkUpdateRequestSchema
>;

export interface IncidentBulkUpdateResult {
  updated: Array<{ id: string; state: IncidentState; status: IncidentStatus }>;
  missingIds: string[];
}
