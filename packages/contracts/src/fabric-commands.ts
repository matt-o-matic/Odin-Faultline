import { z } from "zod";
import { T3AuthRecoverySubmissionSchema } from "./t3-auth-recovery.js";
import { DeviceHardwareUpgradeOperationIdSchema } from "./device-hardware-upgrade.js";
import {
  AgentIdSchema,
  CONTRACT_VERSION,
  OrganizationIdSchema,
} from "./fabric-core.js";

export const AgentTypeSchema = z.enum(["monitor", "developer"]);
export type AgentType = z.infer<typeof AgentTypeSchema>;

export const RepositoryCloneRequestSchema = z.object({
  stationId: AgentIdSchema,
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  destinationRoot: z.string().trim().min(1).max(4_096),
}).strict();
export type RepositoryCloneRequest = z.infer<
  typeof RepositoryCloneRequestSchema
>;

export const CommandTypeSchema = z.enum([
  "monitor.configuration.apply",
  "monitor.discovery.refresh",
  "monitor.source.test",
  "monitor.source.pause",
  "monitor.source.resume",
  "agent.status.refresh",
  "agent.identity.hardware.enable",
  "developer.status.refresh",
  "developer.repositories.refresh",
  "developer.repository.clone",
  "developer.engine.account.link",
  "developer.engine.usage.refresh",
  "developer.engine.auth.reconnect",
  "developer.engine.auth.verify",
  "developer.engine.auth.prepare",
  "developer.engine.auth.submit",
  "developer.triage.start",
  "developer.investigation.start",
  "developer.investigation.cancel",
  "developer.investigation.retry",
  "developer.investigation.refresh-pr",
  "developer.investigation.steer",
  "developer.investigation.follow-up",
  "developer.investigation.sync-session",
  "developer.investigation.sync-session.stop",
  "developer.investigation.pause-after-turn",
  "developer.investigation.stop-now",
  "developer.investigation.resume-automation",
  "developer.investigation.revalidate",
  "developer.investigation.submit-current-work",
  "developer.investigation.workspace.cleanup",
  "developer.configuration.apply",
  "device.status.refresh",
  "device.decommission",
  "device.decommission.cancel",
]);
export type CommandType = z.infer<typeof CommandTypeSchema>;

const EmptyCommandDataSchema = z.object({}).strict();
const SourceCommandDataSchema = z.object({
  sourceId: z.string().trim().min(1).max(240),
}).strict();
const ConfigurationCommandDataSchema = z.object({
  revisionId: z.string().trim().min(1).max(160),
}).strict();
const InvestigationCommandDataSchema = z.object({
  runId: z.string().trim().min(1).max(160),
  incidentId: z.string().trim().min(1).max(160),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  policyRevisionId: z.string().trim().min(1).max(160),
}).strict();

export const CommandPayloadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("agent.identity.hardware.enable"), data: z.object({
    operationId: DeviceHardwareUpgradeOperationIdSchema,
    deviceId: z.string().regex(/^dvc_[\w.-]+$/u).max(160),
  }).strict() }),
  z.object({ type: z.literal("developer.engine.auth.reconnect"), data: EmptyCommandDataSchema }),
  z.object({ type: z.literal("developer.engine.auth.verify"), data: EmptyCommandDataSchema }),
  z.object({ type: z.literal("developer.engine.auth.prepare"), data: EmptyCommandDataSchema }),
  z.object({ type: z.literal("developer.engine.auth.submit"), data: T3AuthRecoverySubmissionSchema }),
  z.object({
    type: z.literal("monitor.configuration.apply"),
    data: ConfigurationCommandDataSchema,
  }),
  z.object({
    type: z.literal("monitor.discovery.refresh"),
    data: EmptyCommandDataSchema,
  }),
  z.object({
    type: z.literal("monitor.source.test"),
    data: SourceCommandDataSchema,
  }),
  z.object({
    type: z.literal("monitor.source.pause"),
    data: SourceCommandDataSchema,
  }),
  z.object({
    type: z.literal("monitor.source.resume"),
    data: SourceCommandDataSchema,
  }),
  z.object({
    type: z.literal("agent.status.refresh"),
    data: EmptyCommandDataSchema,
  }),
  z.object({
    type: z.literal("developer.status.refresh"),
    data: EmptyCommandDataSchema,
  }),
  z.object({
    type: z.literal("developer.repositories.refresh"),
    data: EmptyCommandDataSchema,
  }),
  z.object({
    type: z.literal("developer.repository.clone"),
    data: RepositoryCloneRequestSchema,
  }),
  z.object({
    type: z.literal("developer.engine.account.link"),
    data: z.object({
      adapterId: z.string().trim().min(1).max(120),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.engine.usage.refresh"),
    data: z.object({
      adapterId: z.string().trim().min(1).max(120).optional(),
      accountId: z.string().trim().min(1).max(240).optional(),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.triage.start"),
    data: z.object({
      taskId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.start"),
    data: InvestigationCommandDataSchema,
  }),
  z.object({
    type: z.literal("developer.investigation.cancel"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.refresh-pr"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
      incidentId: z.string().trim().min(1).max(160),
      referenceUrl: z.string().url().max(2_000),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.retry"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.steer"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
      message: z.string().trim().min(1).max(4_000),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.follow-up"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.sync-session"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
      modelOptions: z.literal(true).optional(),
      modelId: z.string().trim().min(1).max(160).optional(),
      reasoningEffort: z.string().trim().min(1).max(160).optional(),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.sync-session.stop"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.pause-after-turn"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.stop-now"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.resume-automation"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.revalidate"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
      mode: z.enum(["run", "accept"]).default("run"),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.investigation.submit-current-work"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }).strict(),
  z.object({
    type: z.literal("developer.investigation.workspace.cleanup"),
    data: z.object({
      runId: z.string().trim().min(1).max(160),
    }).strict(),
  }),
  z.object({
    type: z.literal("developer.configuration.apply"),
    data: ConfigurationCommandDataSchema,
  }),
  z.object({
    type: z.literal("device.status.refresh"),
    data: EmptyCommandDataSchema,
  }),
  z.object({
    type: z.literal("device.decommission"),
    data: z.object({
      decommissionRequestId: z.string().regex(/^dcm_[\w.-]+$/).max(160),
      endpointId: AgentIdSchema.optional(),
      mode: z.enum(["force", "drain"]),
      removeWorktrees: z.boolean().default(false),
      removeMetadata: z.boolean().default(true),
    }).strict(),
  }),
  z.object({
    type: z.literal("device.decommission.cancel"),
    data: z.object({
      decommissionRequestId: z.string().regex(/^dcm_[\w.-]+$/).max(160),
    }).strict(),
  }),
]);
export type CommandPayload = z.infer<typeof CommandPayloadSchema>;

export const CommandTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), agentId: AgentIdSchema }),
  z.object({
    kind: z.literal("device"),
    deviceId: z.string().regex(/^dvc_[\w.-]+$/).max(160),
    endpointId: AgentIdSchema.optional(),
  }),
  z.object({
    kind: z.literal("pool"),
    agentType: AgentTypeSchema,
    requiredCapabilities: z.array(
      z.string().trim().min(1).max(160),
    ).max(100).default([]),
  }),
  z.object({
    kind: z.literal("group"),
    group: z.string().trim().min(1).max(120),
    agentType: AgentTypeSchema.optional(),
    requiredCapabilities: z.array(
      z.string().trim().min(1).max(160),
    ).max(100).default([]),
  }),
]);
export type CommandTarget = z.infer<typeof CommandTargetSchema>;

export const CommandEnvelopeSchema = z.object({
  schemaVersion: z.literal(CONTRACT_VERSION),
  commandId: z.string().regex(/^cmd_[\w.-]+$/).max(160),
  organizationId: OrganizationIdSchema,
  target: CommandTargetSchema,
  type: CommandTypeSchema,
  payload: CommandPayloadSchema,
  requestedBy: z.string().trim().min(1).max(160),
  requestedAt: z.string().datetime({ offset: true }),
  notBefore: z.string().datetime({ offset: true }).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  idempotencyKey: z.string().trim().min(8).max(240),
  correlationId: z.string().trim().min(1).max(160),
  traceId: z.string().trim().min(1).max(160),
  policyRevisionId: z.string().trim().min(1).max(160).optional(),
  approvalIds: z.array(
    z.string().trim().min(1).max(160),
  ).max(20).default([]),
}).superRefine((value, context) => {
  if (value.type !== value.payload.type) {
    context.addIssue({
      code: "custom",
      path: ["payload", "type"],
      message: "Command type and payload type must match",
    });
  }
});
export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

export const CommandStateSchema = z.enum([
  "queued",
  "leased",
  "acknowledged",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "dead-letter",
]);
export type CommandState = z.infer<typeof CommandStateSchema>;

const commandTransitions: Record<
  CommandState,
  readonly CommandState[]
> = {
  queued: ["leased", "cancelled", "expired", "dead-letter"],
  leased: [
    "acknowledged",
    "succeeded",
    "failed",
    "cancelled",
    "rejected",
    "queued",
    "expired",
    "dead-letter",
  ],
  acknowledged: [
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "rejected",
  ],
  running: ["succeeded", "failed", "cancelled", "rejected"],
  succeeded: [],
  failed: [],
  cancelled: [],
  rejected: [],
  expired: [],
  "dead-letter": [],
};

export function canTransitionCommand(
  from: CommandState,
  to: CommandState,
): boolean {
  return commandTransitions[from].includes(to);
}

export const CommandOutcomeCodeSchema = z.enum([
  "agent-rejected",
  "authorization",
  "capability",
  "configuration",
  "lifecycle",
  "provider",
  "validation",
  "lease-expired",
  "execution-failed",
  "expired",
  "dead-letter",
  "unknown",
]);
export type CommandOutcomeCode = z.infer<typeof CommandOutcomeCodeSchema>;

export const CommandAttemptSchema = z.object({
  organizationId: OrganizationIdSchema,
  commandId: z.string(),
  attempt: z.number().int().positive(),
  state: CommandStateSchema,
  agentId: AgentIdSchema.optional(),
  leaseExpiresAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }),
  message: z.string().max(2_000).optional(),
  outcomeCode: CommandOutcomeCodeSchema.optional(),
});
export type CommandAttempt = z.infer<typeof CommandAttemptSchema>;

export const CommandRecordSchema = z.object({
  organizationId: OrganizationIdSchema,
  envelope: CommandEnvelopeSchema,
  state: CommandStateSchema,
  attempts: z.number().int().nonnegative(),
  leasedBy: AgentIdSchema.optional(),
  leaseExpiresAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }),
  message: z.string().max(2_000).optional(),
  outcomeCode: CommandOutcomeCodeSchema.optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});
export type CommandRecord = z.infer<typeof CommandRecordSchema>;

export const AgentCommandUpdateSchema = z.object({
  state: z.enum([
    "acknowledged",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "rejected",
  ]),
  message: z.string().max(2_000).optional(),
  outcomeCode: CommandOutcomeCodeSchema.optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});
export type AgentCommandUpdate = z.infer<typeof AgentCommandUpdateSchema>;
