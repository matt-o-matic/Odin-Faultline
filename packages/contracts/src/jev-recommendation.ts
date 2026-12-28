import { z } from "zod";

export const JevRouteSchema = z.object({
  adapterId: z.string().min(1).max(160),
  modelId: z.string().min(1).max(160),
  reasoningEffort: z.string().min(1).max(160).optional(),
}).strict();
export type JevRoute = z.infer<typeof JevRouteSchema>;

export const JevAssessmentSchema = z.object({
  id: z.string().regex(/^jev_[\w-]+$/),
  source: z.enum(["automatic", "manual", "retrospective"]).optional(),
  rubricVersion: z.literal(2).optional(),
  mode: z.enum(["shadow", "on"]).optional(),
  comparison: z.object({
    jobId: z.string().min(1).max(160),
    actualRoutes: z.array(JevRouteSchema).max(50),
  }).strict().optional(),
  status: z.enum(["pending", "running", "complete", "failed", "unavailable"]),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  attempts: z.number().int().min(0).max(3),
  retryAt: z.string().datetime({ offset: true }).optional(),
  input: z.object({
    rubricVersion: z.union([z.literal(1), z.literal(2)]),
    rankingHash: z.string().length(64),
    state: z.string().max(24_000),
    truncated: z.boolean(),
    choices: z.array(z.object({
      key: z.string().max(40),
      route: JevRouteSchema,
      label: z.string().max(240),
      ranking: z.record(z.string(), z.unknown()),
      stationLimits: z.array(z.object({
        collectedAt: z.string().datetime({ offset: true }),
        availability: z.enum(["available", "unavailable", "unknown"]),
        windows: z.array(z.object({
          label: z.string(),
          usedPercent: z.number(),
          resetsAt: z.string().optional(),
        }).strict()).max(20),
      }).strict()),
    }).strict()).max(100),
  }).strict().optional(),
  result: z.object({
    route: JevRouteSchema.optional(),
    choiceKey: z.string(),
    confidence: z.number().min(0).max(1),
    probabilities: z.record(z.string(), z.number().min(0).max(1)),
    answers: z.record(z.string(), z.unknown()),
    providerModel: z.string(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
  }).strict().optional(),
  failure: z.string().max(1_000).optional(),
  feedback: z.object({
    verdict: z.enum(["agree", "disagree"]),
    note: z.string().max(2_000).optional(),
    actor: z.string().max(240),
    at: z.string().datetime({ offset: true }),
  }).strict().optional(),
}).strict();
export type JevAssessment = z.infer<typeof JevAssessmentSchema>;

export const JevFeedbackRequestSchema = z.object({
  verdict: z.enum(["agree", "disagree"]),
  note: z.string().trim().max(2_000).optional(),
}).strict();
