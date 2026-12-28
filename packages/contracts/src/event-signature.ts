import { z } from "zod";
import { ErrorSourceSchema, SeveritySchema } from "./fabric-core.js";

export const EventSignatureScopeSchema = z.object({
  signature: z.string().regex(/^[0-9a-f]{16}$/),
  source: ErrorSourceSchema,
  service: z.string().min(1).max(120),
  environment: z.string().min(1).max(80),
  severity: SeveritySchema,
  repositorySlug: z.string().trim().min(1).max(240).optional(),
  normalizedMessage: z.string().trim().min(1).max(20_000),
  normalizedStack: z.string().trim().max(20_000).optional(),
}).strict();
export type EventSignatureScope = z.infer<typeof EventSignatureScopeSchema>;

export const EventSignatureSuppressionSchema = z.object({
  id: z.string().regex(/^sup_[\w.-]+$/),
  signature: EventSignatureScopeSchema,
  reason: z.string().trim().min(3).max(2_000),
  owner: z.string().trim().min(1).max(240),
  createdAt: z.string().datetime({ offset: true }),
  createdBy: z.string().trim().min(1).max(240),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  matchingOccurrences: z.number().int().nonnegative().default(0),
  lastMatchedAt: z.string().datetime({ offset: true }).optional(),
  revokedAt: z.string().datetime({ offset: true }).optional(),
  revokedBy: z.string().trim().min(1).max(240).optional(),
  revocationReason: z.string().trim().min(3).max(2_000).optional(),
}).strict().superRefine((suppression, context) => {
  const reversalFields = [
    suppression.revokedAt,
    suppression.revokedBy,
    suppression.revocationReason,
  ];
  if (reversalFields.some(Boolean) && !reversalFields.every(Boolean)) {
    context.addIssue({
      code: "custom",
      path: ["revokedAt"],
      message: "A reversed suppression must record when, by whom, and why it was reversed.",
    });
  }
});
export type EventSignatureSuppression = z.infer<
  typeof EventSignatureSuppressionSchema
>;

export const EventSignatureSuppressionPreviewSchema = z.object({
  incidentId: z.string().trim().min(1).max(160),
  signature: EventSignatureScopeSchema,
  matchingIncidents: z.number().int().positive(),
  matchingOccurrences: z.number().int().positive(),
  activeSuppression: EventSignatureSuppressionSchema.optional(),
}).strict();
export type EventSignatureSuppressionPreview = z.infer<
  typeof EventSignatureSuppressionPreviewSchema
>;
