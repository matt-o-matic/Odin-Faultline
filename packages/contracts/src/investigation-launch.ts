import { z } from "zod";

export const InvestigationEngineRouteOverrideSchema = z.object({
  adapterId: z.string().trim().min(1).max(160),
  modelId: z.string().trim().min(1).max(160),
  reasoningEffort: z.string().trim().min(1).max(160).optional(),
}).strict();

export const EngineSteeringRequestSchema = z.object({
  message: z.string().trim().min(1).max(4_000),
}).strict();
export type EngineSteeringRequest = z.infer<
  typeof EngineSteeringRequestSchema
>;

export const InvestigationLaunchRequestSchema = z.object({
  combinedIncidentIds: z.array(z.string().trim().min(1).max(160)).max(9).optional(),
  autoBabysitPr: z.boolean().optional(),
  preSteeringInstructions: z.string().trim().max(4_000).optional(),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  engineRouteOverride:
    InvestigationEngineRouteOverrideSchema.nullable().optional(),
}).strict();
export type InvestigationLaunchRequest = z.infer<
  typeof InvestigationLaunchRequestSchema
>;

export const EngineFollowUpRequestSchema = EngineSteeringRequestSchema;
export type EngineFollowUpRequest = z.infer<
  typeof EngineFollowUpRequestSchema
>;
