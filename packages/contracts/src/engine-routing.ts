import { z } from "zod";

const CapabilityIdSchema = z.string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);

export const EngineTaskKindSchema = z.enum([
  "nano-triage",
  "mini-triage",
  "simple-fix",
  "complex-fix",
  "visual-validation",
  "duplicate-classification",
]);
export type EngineTaskKind = z.infer<typeof EngineTaskKindSchema>;

// Model records that predate duplicate classification never opted into it,
// so an absent automaticTaskKinds list must not enroll them implicitly.
// New task kinds are opt-in per model, never part of this legacy default.
export const LEGACY_AUTOMATIC_TASK_KINDS: EngineTaskKind[] = [
  "nano-triage",
  "mini-triage",
  "simple-fix",
  "complex-fix",
  "visual-validation",
];

export const EngineInputModalitySchema = z.enum(["text", "image"]);
export type EngineInputModality = z.infer<typeof EngineInputModalitySchema>;

export const EngineComplexitySchema = z.enum([
  "lightweight",
  "standard",
  "advanced",
]);
export type EngineComplexity = z.infer<typeof EngineComplexitySchema>;

export const EngineCostClassSchema = z.enum([
  "lowest",
  "low",
  "standard",
  "premium",
]);
export type EngineCostClass = z.infer<typeof EngineCostClassSchema>;

export const EngineLatencyClassSchema = z.enum([
  "instant",
  "fast",
  "standard",
]);
export type EngineLatencyClass = z.infer<typeof EngineLatencyClassSchema>;

export const EngineModelCapabilitySchema = z.object({
  adapterId: CapabilityIdSchema,
  accountId: z.string().trim().min(1).max(240),
  modelId: z.string().trim().min(1).max(160),
  displayName: z.string().trim().min(1).max(240).optional(),
  available: z.boolean(),
  availabilityReason: z.string().trim().min(1).max(1_000).optional(),
  inputModalities: z.array(EngineInputModalitySchema).min(1).max(8),
  tools: z.array(CapabilityIdSchema).max(100).default([]),
  plugins: z.array(CapabilityIdSchema).max(100).default([]),
  maximumComplexity: EngineComplexitySchema,
  costClass: EngineCostClassSchema,
  latencyClass: EngineLatencyClassSchema,
  usagePoolId: CapabilityIdSchema.optional(),
  reasoningEfforts: z.array(CapabilityIdSchema).max(20).default([]),
  automaticTaskKinds: z.array(EngineTaskKindSchema)
    .max(EngineTaskKindSchema.options.length)
    .default([...LEGACY_AUTOMATIC_TASK_KINDS]),
  defaultReasoningEffort: CapabilityIdSchema.optional(),
}).strict().superRefine((model, context) => {
  if (!model.available && !model.availabilityReason) {
    context.addIssue({
      code: "custom",
      path: ["availabilityReason"],
      message: "Unavailable engine models require a reason",
    });
  }
  if (model.defaultReasoningEffort
    && model.reasoningEfforts.length > 0
    && !model.reasoningEfforts.includes(model.defaultReasoningEffort)) {
    context.addIssue({
      code: "custom",
      path: ["defaultReasoningEffort"],
      message: "A default reasoning effort must be advertised by the model",
    });
  }
});
export type EngineModelCapability = z.infer<
  typeof EngineModelCapabilitySchema
>;

export const EngineModelCatalogSchema = z.object({
  adapterId: CapabilityIdSchema,
  accountId: z.string().trim().min(1).max(240).optional(),
  observedAt: z.string().datetime({ offset: true }),
  availability: z.enum(["available", "unavailable"]),
  unavailableReason: z.string().trim().min(1).max(1_000).optional(),
  failureKind: z.enum(["authentication", "connection"]).optional(),
  staleSince: z.string().datetime({ offset: true }).optional(),
  models: z.array(EngineModelCapabilitySchema).max(500),
}).strict().superRefine((catalog, context) => {
  if (catalog.availability === "available" && catalog.models.length === 0) {
    context.addIssue({
      code: "custom",
      path: ["models"],
      message: "An available engine catalog requires at least one model",
    });
  }
  if (catalog.availability === "unavailable" && !catalog.unavailableReason) {
    context.addIssue({
      code: "custom",
      path: ["unavailableReason"],
      message: "An unavailable engine catalog requires a reason",
    });
  }
  if (catalog.accountId
    && catalog.models.some((model) =>
      model.adapterId !== catalog.adapterId
      || model.accountId !== catalog.accountId)) {
    context.addIssue({
      code: "custom",
      path: ["models"],
      message: "Every model must belong to the catalog adapter and account",
    });
  }
});
export type EngineModelCatalog = z.infer<typeof EngineModelCatalogSchema>;

export const EngineRouteOverrideSchema = z.object({
  adapterId: CapabilityIdSchema.optional(),
  accountId: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
  requiredInputModalities: z.array(EngineInputModalitySchema)
    .min(1)
    .max(8)
    .optional(),
  requiredTools: z.array(CapabilityIdSchema).max(100).optional(),
  requiredPlugins: z.array(CapabilityIdSchema).max(100).optional(),
  minimumComplexity: EngineComplexitySchema.optional(),
  reasoningEffort: CapabilityIdSchema.optional(),
}).strict().superRefine((override, context) => {
  if ((override.modelId || override.accountId) && !override.adapterId) {
    context.addIssue({
      code: "custom",
      path: ["adapterId"],
      message: "A model or account override must also identify its engine adapter",
    });
  }
});
export type EngineRouteOverride = z.infer<
  typeof EngineRouteOverrideSchema
>;

export const EngineRoutingPolicySchema = z.object({
  routes: z.record(
    z.string().trim().min(1).max(160),
    EngineRouteOverrideSchema,
  ).default({}),
  escalation: z.object({
    broadChangeFileThreshold: z.number().int().min(2).max(1_000).default(5),
    broadChangeLineThreshold: z.number().int().min(10).max(1_000_000)
      .default(200),
    verificationFailureThreshold: z.number().int().min(1).max(10).default(1),
    visualValidationForUiChanges: z.boolean().default(true),
  }).strict().default({
    broadChangeFileThreshold: 5,
    broadChangeLineThreshold: 200,
    verificationFailureThreshold: 1,
    visualValidationForUiChanges: true,
  }),
}).strict().default({
  routes: {},
  escalation: {
    broadChangeFileThreshold: 5,
    broadChangeLineThreshold: 200,
    verificationFailureThreshold: 1,
    visualValidationForUiChanges: true,
  },
});
export type EngineRoutingPolicy = z.infer<typeof EngineRoutingPolicySchema>;

export const EngineRouteRequirementSchema = z.object({
  taskKind: EngineTaskKindSchema,
  requiredInputModalities: z.array(EngineInputModalitySchema)
    .min(1)
    .max(8)
    .default(["text"]),
  requiredTools: z.array(CapabilityIdSchema).max(100).default([]),
  requiredPlugins: z.array(CapabilityIdSchema).max(100).default([]),
  minimumComplexity: EngineComplexitySchema.default("lightweight"),
  adapterId: CapabilityIdSchema.optional(),
  accountId: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
  reasoningEffort: CapabilityIdSchema.optional(),
  reason: z.string().trim().min(1).max(2_000),
}).strict().superRefine((requirement, context) => {
  if ((requirement.modelId || requirement.accountId)
    && !requirement.adapterId) {
    context.addIssue({
      code: "custom",
      path: ["adapterId"],
      message: "A model or account requirement must also identify its engine adapter",
    });
  }
});
export type EngineRouteRequirement = z.infer<
  typeof EngineRouteRequirementSchema
>;

const routeCapabilities = z.object({
  inputModalities: z.array(EngineInputModalitySchema).min(1).max(8),
  tools: z.array(CapabilityIdSchema).max(100),
  plugins: z.array(CapabilityIdSchema).max(100),
  maximumComplexity: EngineComplexitySchema,
  automaticTaskKinds: z.array(EngineTaskKindSchema)
    .max(EngineTaskKindSchema.options.length)
    .default([...LEGACY_AUTOMATIC_TASK_KINDS]),
  defaultReasoningEffort: CapabilityIdSchema.optional(),
}).strict();

export const EngineRouteSelectionSchema = z.object({
  selectionId: z.string().regex(/^route_[A-Za-z0-9._-]{8,200}$/),
  selectedAt: z.string().datetime({ offset: true }),
  taskKind: EngineTaskKindSchema,
  adapterId: CapabilityIdSchema,
  accountId: z.string().trim().min(1).max(240),
  modelId: z.string().trim().min(1).max(160),
  usagePoolId: CapabilityIdSchema.optional(),
  reasoningEffort: CapabilityIdSchema.optional(),
  requirement: EngineRouteRequirementSchema,
  advertised: routeCapabilities,
  reason: z.string().trim().min(1).max(2_000),
}).strict();
export type EngineRouteSelection = z.infer<
  typeof EngineRouteSelectionSchema
>;

export const EngineHandoffReasonSchema = z.enum([
  "visual-validation-required",
  "change-became-broad",
  "verification-failed",
  "required-capability-unavailable",
  "manual-policy",
]);
export type EngineHandoffReason = z.infer<typeof EngineHandoffReasonSchema>;

export const EngineRouteEventSchema = z.object({
  eventId: z.string().regex(/^routeevt_[A-Za-z0-9._-]{8,200}$/),
  occurredAt: z.string().datetime({ offset: true }),
  runId: z.string().trim().min(1).max(160),
  engineSessionId: z.string().trim().min(1).max(240).optional(),
  kind: z.enum(["selection", "handoff"]),
  selection: EngineRouteSelectionSchema,
  priorSelectionId: EngineRouteSelectionSchema.shape.selectionId.optional(),
  handoffReason: EngineHandoffReasonSchema.optional(),
  worktreeState: z.object({
    baselineRevision: z.string().trim().min(1).max(160),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    patchSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    verificationSummary: z.string().trim().min(1).max(4_000).optional(),
  }).strict().optional(),
}).strict().superRefine((event, context) => {
  const handoffFields = Boolean(event.priorSelectionId)
    && Boolean(event.handoffReason)
    && Boolean(event.worktreeState);
  if ((event.kind === "handoff") !== handoffFields) {
    context.addIssue({
      code: "custom",
      message: "A handoff requires prior route, reason, and worktree state",
    });
  }
});
export type EngineRouteEvent = z.infer<typeof EngineRouteEventSchema>;

export const EngineRoutingObservationSchema = z.object({
  observedAt: z.string().datetime({ offset: true }),
  catalogs: z.array(z.object({
    adapterId: CapabilityIdSchema,
    accountId: z.string().trim().min(1).max(240).optional(),
    availability: z.enum(["available", "unavailable"]),
    modelCount: z.number().int().nonnegative().max(500),
    unavailableReason: z.string().trim().min(1).max(1_000).optional(),
    failureKind: z.enum(["authentication", "connection"]).optional(),
    staleSince: z.string().datetime({ offset: true }).optional(),
    models: z.array(EngineModelCapabilitySchema).max(500).default([]),
  }).strict()).max(50),
  effectiveRoutes: z.array(z.object({
    taskKind: EngineTaskKindSchema,
    adapterId: CapabilityIdSchema.optional(),
    accountId: z.string().trim().min(1).max(240).optional(),
    modelId: z.string().trim().min(1).max(160).optional(),
    usagePoolId: CapabilityIdSchema.optional(),
    reasoningEffort: CapabilityIdSchema.optional(),
    reason: z.string().trim().min(1).max(2_000).optional(),
    unavailableReason: z.string().trim().min(1).max(1_000).optional(),
  }).strict().superRefine((route, context) => {
    const selected = Boolean(route.adapterId)
      && Boolean(route.accountId)
      && Boolean(route.modelId)
      && Boolean(route.reason);
    if (selected === Boolean(route.unavailableReason)) {
      context.addIssue({
        code: "custom",
        message: "An effective route must be selected or unavailable",
      });
    }
  })).max(EngineTaskKindSchema.options.length),
}).strict();
export type EngineRoutingObservation = z.infer<
  typeof EngineRoutingObservationSchema
>;
