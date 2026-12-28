import { z } from "zod";
import { AgentIdSchema } from "./fabric.js";

// Operator-facing readiness projections for an incident: whether developer
// work may start from it, and which stations could take that work.

export const IncidentManualStartSchema = z.object({
  allowed: z.boolean(),
  code: z.enum([
    "eligible",
    "repository-unmapped",
    "environment-ineligible",
    "investigation-exists",
    "linked-duplicate",
    "combined-investigation",
    "incident-closed",
  ]),
  reason: z.string().trim().min(1).max(1_000),
}).strict();
export type IncidentManualStart = z.infer<typeof IncidentManualStartSchema>;

export const IncidentStationReadinessSchema = z.object({
  stationId: AgentIdSchema,
  label: z.string().trim().min(1).max(240),
  eligible: z.boolean(),
  reason: z.string().trim().min(1).max(1_000),
  activeInvestigations: z.number().int().nonnegative().optional(),
  maximumConcurrent: z.number().int().positive().optional(),
}).strict();
export type IncidentStationReadiness = z.infer<
  typeof IncidentStationReadinessSchema
>;
