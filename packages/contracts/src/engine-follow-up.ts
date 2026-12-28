import { z } from "zod";
import { AgentIdSchema } from "./fabric-core.js";

export const PendingEngineFollowUpSchema = z.object({
  id: z.string().regex(/^followup_[A-Za-z0-9._-]{8,200}$/),
  message: z.string().trim().min(1).max(4_000),
  requestedBy: z.string().trim().min(1).max(240),
  requestedAt: z.string().datetime({ offset: true }),
  stationId: AgentIdSchema,
}).strict();
export type PendingEngineFollowUp = z.infer<typeof PendingEngineFollowUpSchema>;
