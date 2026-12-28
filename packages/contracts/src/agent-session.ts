import { z } from "zod";
import {
  AgentIdSchema,
  OrganizationIdSchema,
} from "./fabric.js";

export const AgentSessionIdSchema = z.string()
  .regex(/^ses_[A-Za-z0-9_-]{16,160}$/)
  .max(164);
export type AgentSessionId = z.infer<typeof AgentSessionIdSchema>;

export const AgentSessionTransportSchema = z.literal("websocket");
export type AgentSessionTransport = z.infer<
  typeof AgentSessionTransportSchema
>;

export const AgentSessionStateSchema = z.enum([
  "active",
  "closed",
  "superseded",
  "revoked",
  "stale",
]);
export type AgentSessionState = z.infer<typeof AgentSessionStateSchema>;

export const AgentSessionCloseReasonSchema = z.enum([
  "client-close",
  "transport-failure",
  "superseded",
  "revoked",
  "stale",
  "broker-shutdown",
]);
export type AgentSessionCloseReason = z.infer<
  typeof AgentSessionCloseReasonSchema
>;

export const AgentSessionRecordSchema = z.object({
  sessionId: AgentSessionIdSchema,
  organizationId: OrganizationIdSchema,
  agentId: AgentIdSchema,
  transport: AgentSessionTransportSchema,
  brokerInstanceId: z.string().trim().min(1).max(160),
  state: AgentSessionStateSchema,
  openedAt: z.string().datetime({ offset: true }),
  lastHeartbeatAt: z.string().datetime({ offset: true }),
  closedAt: z.string().datetime({ offset: true }).optional(),
  closeReason: AgentSessionCloseReasonSchema.optional(),
  replacedBySessionId: AgentSessionIdSchema.optional(),
}).strict();
export type AgentSessionRecord = z.infer<typeof AgentSessionRecordSchema>;

export const AgentSessionOpenRequestSchema = z.object({
  sessionId: AgentSessionIdSchema,
  transport: AgentSessionTransportSchema,
  brokerInstanceId: z.string().trim().min(1).max(160),
}).strict();
export type AgentSessionOpenRequest = z.infer<
  typeof AgentSessionOpenRequestSchema
>;

export const AgentSessionHeartbeatSchema = z.object({
  activeCommands: z.array(
    z.string().regex(/^cmd_[\w.-]+$/).max(160),
  ).max(100).default([]),
}).strict();
export type AgentSessionHeartbeat = z.infer<
  typeof AgentSessionHeartbeatSchema
>;

export const AgentSessionOpenResultSchema = z.object({
  session: AgentSessionRecordSchema,
  replacedSessionIds: z.array(AgentSessionIdSchema).max(20),
}).strict();
export type AgentSessionOpenResult = z.infer<
  typeof AgentSessionOpenResultSchema
>;
