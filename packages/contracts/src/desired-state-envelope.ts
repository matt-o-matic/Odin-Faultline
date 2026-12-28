import { z } from "zod";
import {
  AgentIdSchema,
  ContractVersionSchema,
  OrganizationIdSchema,
} from "./fabric-core.js";

export const AgentReleaseControlSchema = z.object({
  stationId: AgentIdSchema,
  requestedVersion: z.string().trim().min(1).max(120).optional(),
  allowDowngrade: z.boolean().default(false),
  minimumVersion: z.string().trim().min(1).max(120).optional(),
  updatePolicy: z.string().trim().min(1).max(80).transform((value) =>
    value === "emergency" ? "emergency" as const : "drain" as const),
  rolloutRing: z.string().trim().min(1).max(80).transform((value) =>
    value === "canary" ? "canary" as const : "stable" as const),
}).passthrough();
export type AgentReleaseControl = z.infer<typeof AgentReleaseControlSchema>;

export const RepositoryDesiredStateEnvelopeSchema = z.object({
  contractVersion: ContractVersionSchema,
  schemaVersion: z.number().int().positive(),
  organizationId: OrganizationIdSchema,
  revisionId: z.string().regex(/^rev_[\w.-]+$/).max(160),
  authoredAt: z.string().datetime({ offset: true }),
  authoredBy: z.string().trim().min(1).max(160),
  releaseControl: AgentReleaseControlSchema.optional(),
  configuration: z.unknown(),
}).passthrough();
export type RepositoryDesiredStateEnvelope = z.infer<
  typeof RepositoryDesiredStateEnvelopeSchema
>;
