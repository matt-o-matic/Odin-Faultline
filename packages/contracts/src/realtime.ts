import { z } from "zod";
import {
  OrganizationIdSchema,
} from "./fabric.js";

export const RealtimeEventIdSchema = z.string()
  .regex(/^evt_(?:pg_\d+|local_[A-Za-z0-9_-]{12,160})$/)
  .max(180);
export type RealtimeEventId = z.infer<typeof RealtimeEventIdSchema>;

export const RealtimeEventNameSchema = z.string()
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/)
  .max(160);
export type RealtimeEventName = z.infer<typeof RealtimeEventNameSchema>;

export const REALTIME_DOMAIN_EVENTS = [
  "agent.observed",
  "agent.session-updated",
  "agent.updated",
  "approval.updated",
  "command.updated",
  "configuration.updated",
  "device-enrollment.cancelled",
  "device-enrollment.updated",
  "device.decommission.cancelled",
  "device.decommission.requested",
  "device.decommission.updated",
  "device.enrolled",
  "device.release-updated",
  "device.revoked",
  "device.updated",
  "email-intake.updated",
  "email-reprocess.updated",
  "incident.created",
  "incident.updated",
  "job.claimed",
  "job.deleted",
  "job.queue.cleaned",
  "job.queued",
  "job.updated",
  "pairing-key.created",
  "pairing-key.updated",
  "triage.claimed",
  "triage.updated",
] as const;

export const RealtimeEventEnvelopeSchema = z.object({
  id: RealtimeEventIdSchema,
  organizationId: OrganizationIdSchema,
  event: RealtimeEventNameSchema,
  entityId: z.string().trim().min(1).max(240),
  occurredAt: z.string().datetime({ offset: true }),
  payload: z.record(z.string(), z.unknown()),
}).strict();
export type RealtimeEventEnvelope = z.infer<
  typeof RealtimeEventEnvelopeSchema
>;

export const RealtimeConnectionSchema = z.object({
  connectedAt: z.string().datetime({ offset: true }),
  replayed: z.number().int().nonnegative(),
  resetRequired: z.boolean(),
  latestEventId: RealtimeEventIdSchema.optional(),
}).strict();
export type RealtimeConnection = z.infer<typeof RealtimeConnectionSchema>;
