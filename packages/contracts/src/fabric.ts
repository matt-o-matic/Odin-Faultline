import { z } from "zod";
import { MAX_ODIN_REOPENINGS, OdinReopeningSchema } from "./odin-reopening.js";
import {
  ProviderAuthenticationObservationSchema,
  ProviderBindingSchema,
  ProviderRegistrationSchema,
} from "./provider-contracts.js";
import {
  AgentIdSchema,
  CONTRACT_VERSION,
  ContractVersionSchema,
  DESIRED_STATE_SCHEMA_VERSION,
  OrganizationIdSchema,
  RepositoryAssociationsSchema,
  SeveritySchema,
  SupportedContractVersionSchema,
  type AgentId,
} from "./fabric-core.js";
import {
  EngineRouteSelectionSchema,
  EngineRoutingObservationSchema,
  EngineRoutingPolicySchema,
} from "./engine-routing.js";
import { AgentReleaseControlSchema } from "./desired-state-envelope.js";
export {
  AgentReleaseControlSchema,
  RepositoryDesiredStateEnvelopeSchema,
} from "./desired-state-envelope.js";
export type {
  AgentReleaseControl,
  RepositoryDesiredStateEnvelope,
} from "./desired-state-envelope.js";
import { AgentTypeSchema } from "./fabric-commands.js";
import { EventSignatureSuppressionSchema } from "./event-signature.js";
import { JevAssessmentSchema } from "./jev-recommendation.js";
import {
  IncidentClosureSchema,
  IncidentStateSchema,
  IncidentStatusSchema,
  ObservedErrorSchema,
} from "./incident-base.js";
import {
  EmailIngestionConfigurationSchema,
  EmailIncidentMetadataSchema,
  EmailIncidentOriginSchema,
} from "./email-incident-ingestion.js";
import {
  AzureDevOpsIncidentMetadataSchema,
  AzureDevOpsIngestionConfigurationSchema,
} from "./azure-devops-ingestion.js";

export * from "./fabric-core.js";
export * from "./fabric-commands.js";
export * from "./event-signature.js";
export * from "./incident-base.js";

const SourceBaseSchema = z.object({
  id: z.string().regex(/^src_[\w.-]+$/).max(160),
  label: z.string().trim().min(1).max(160),
  environment: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  pollIntervalSeconds: z.number().int().min(5).max(86_400).optional(),
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  monitorAgentIds: z.array(AgentIdSchema).min(1).max(100),
});

export const MonitorSourceDefinitionSchema = z.discriminatedUnion("adapterId", [
  SourceBaseSchema.extend({
    adapterId: z.literal("pm2"),
    processNames: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("flat-file"),
    paths: z.array(z.string().trim().min(1).max(4_096)).min(1).max(200),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("app-insights"),
    workspaceId: z.string().trim().min(1).max(240),
    query: z.string().trim().min(1).max(20_000),
    credentialReference: z.string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/)
      .optional(),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("systemd-journal"),
    unitNames: z.array(z.string().trim().min(1).max(240)).max(200).default([]),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("windows-event-log"),
    channels: z.array(z.string().trim().min(1).max(240)).min(1).max(200),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("macos-unified-log"),
    predicate: z.string().trim().min(1).max(4_000),
  }).strict(),
  SourceBaseSchema.extend({
    adapterId: z.literal("container"),
    runtime: z.enum(["docker", "kubernetes"]),
    selectors: z.record(z.string().trim().min(1).max(240), z.string().trim().max(1_000)).default({}),
  }).strict(),
]);
export type MonitorSourceDefinition = z.infer<typeof MonitorSourceDefinitionSchema>;

export const RetentionPolicySchema = z.object({
  detailedDays: z.number().int().min(1).max(365).default(30),
  highLevelDays: z.number().int().min(30).max(3_650).default(365),
}).strict().default({ detailedDays: 30, highLevelDays: 365 });
export type RetentionPolicy = z.infer<typeof RetentionPolicySchema>;

const VerificationArgumentSchema = z.string()
  .trim()
  .max(4_096)
  .refine((value) => !value.includes("\0"), "Argument cannot contain a null byte");
export const VerificationCommandSchema = z.array(VerificationArgumentSchema)
  .min(1)
  .max(50)
  .superRefine((value, context) => {
    if (!value[0]) {
      context.addIssue({
        code: "custom",
        path: [0],
        message: "Executable is required",
      });
    }
  });
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;

export const VerificationPolicySchema = z.object({
  focused: z.array(z.object({
    paths: z.array(z.string().trim().min(1).max(1_000)).min(1).max(100),
    commands: z.array(VerificationCommandSchema).min(1).max(20),
  }).strict()).max(100).default([]),
  fullSuite: z.array(VerificationCommandSchema).max(50).default([]),
  uiPaths: z.array(z.string().trim().min(1).max(1_000)).max(100).default([]),
  uiCommands: z.array(VerificationCommandSchema).max(20).default([]),
}).strict().default({ focused: [], fullSuite: [], uiPaths: [], uiCommands: [] });
export type VerificationPolicy = z.infer<typeof VerificationPolicySchema>;

export const PublicationPolicySchema = z.object({
  mode: z.enum(["dry-run", "live"]).default("dry-run"),
  issueApprovalRequired: z.boolean().default(false),
  changeRequestApprovalRequired: z.boolean().default(false),
  issueTags: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
}).strict().default({ mode: "dry-run", issueApprovalRequired: false, changeRequestApprovalRequired: false, issueTags: [] });
export type PublicationPolicy = z.infer<typeof PublicationPolicySchema>;

export const RepositoryCheckoutSelectionSchema = z.object({
  stationId: AgentIdSchema,
  path: z.string().trim().min(1).max(4_096),
}).strict();
export type RepositoryCheckoutSelection = z.infer<typeof RepositoryCheckoutSelectionSchema>;

export const RepositoryPolicySchema = z.object({
  slug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  defaultBranch: z.string().trim().min(1).max(255).default("main"),
  localPath: z.string().trim().min(1).max(4_096).optional(),
  testCommands: z.array(z.array(z.string().max(4_096)).min(1).max(50)).max(50).default([]),
  checkoutSelections: z.array(RepositoryCheckoutSelectionSchema).max(50).default([]),
  eligibleStationIds: z.array(AgentIdSchema).max(50).default([]),
  scm: ProviderBindingSchema.default({ adapterId: "github" }),
  tracker: ProviderBindingSchema.default({ adapterId: "github" }),
  verification: VerificationPolicySchema,
  publication: PublicationPolicySchema,
  setupDocs: z.array(z.string().trim().min(1).max(4_096)).max(50)
    .default(["AGENTS.md", "code-thing.md", "README.md", "CONTRIBUTING.md"]),
  associations: RepositoryAssociationsSchema.default({ services: [], processes: [], logPaths: [] }),
}).strict();
export type RepositoryPolicy = z.infer<typeof RepositoryPolicySchema>;

export const TriagePolicySchema = z.object({
  recurrenceWindowMinutes: z.number().int().min(1).max(43_200).default(24 * 60),
  nanoClassTier: z.string().trim().min(1).max(120).default("nano-class"),
  miniClassTier: z.string().trim().min(1).max(120).default("mini-class"),
  // Semantic duplicate classification stays off until the Hub and the
  // upgraded stations are healthy; title overlap never decides identity.
  semanticClustering: z.boolean().default(false),
}).strict().default({ recurrenceWindowMinutes: 24 * 60, nanoClassTier: "nano-class", miniClassTier: "mini-class", semanticClustering: false });
export type TriagePolicy = z.infer<typeof TriagePolicySchema>;

export const StationPolicySchema = z.object({
  stationId: AgentIdSchema,
  displayName: z.string().trim().min(1).max(160),
  environment: z.string().trim().min(1).max(80).default("production"),
  labels: z.record(z.string().trim().min(1).max(80), z.string().trim().max(240)).default({}),
  logicalGroups: z.array(z.string().trim().min(1).max(120)).max(50).default([]),
  enabledCapabilities: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
  sourceFolders: z.array(z.string().trim().min(1).max(4_096)).max(50).default([]),
  worktreeRoot: z.string().trim().min(1).max(4_096).optional(),
  maxConcurrentInvestigations: z.number().int().min(1).max(32).default(1),
  resourceLimits: z.object({
    maxCpuPercent: z.number().int().min(1).max(100).default(100),
    maxMemoryMb: z.number().int().min(256).max(1_048_576).default(8_192),
    minimumFreeDiskMb: z.number().int().min(128).max(10_485_760).default(2_048),
    maxExecutionMinutes: z.number().int().min(1).max(10_080).default(360),
  }).strict().default({ maxCpuPercent: 100, maxMemoryMb: 8_192, minimumFreeDiskMb: 2_048, maxExecutionMinutes: 360 }),
  engineSettings: z.object({
    adapterId: z.string().trim().min(1).max(120).default("t3"),
    accountId: z.string().trim().min(1).max(240).optional(),
    sandboxMode: z.enum(["read-only", "workspace-write"]).default("workspace-write"),
    approvalPolicy: z.enum(["never", "on-request", "on-failure", "untrusted"]).default("never"),
    networkAccessEnabled: z.boolean().default(false),
    model: z.string().trim().min(1).max(160).optional(),
    reasoningEffort: z.string().trim().min(1).max(160).optional(),
  }).strict().default({ adapterId: "t3", sandboxMode: "workspace-write", approvalPolicy: "never", networkAccessEnabled: false }),
  engineRouting: EngineRoutingPolicySchema,
  requestedVersion: z.string().trim().min(1).max(120).optional(),
  allowDowngrade: z.boolean().default(false),
  minimumVersion: z.string().trim().min(1).max(120).optional(),
  updatePolicy: z.enum(["drain", "emergency"]).default("drain"),
  rolloutRing: z.enum(["canary", "stable"]).default("stable"),
}).strict();
export type StationPolicy = z.infer<typeof StationPolicySchema>;

export const AgentReleaseRolloutSchema = z.object({
  version: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/),
  canaryAgentId: AgentIdSchema,
  phase: z.enum(["canary", "stable"]),
  minimumVersion: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/).optional(),
  updatePolicy: z.enum(["drain", "emergency"]).default("drain"),
  startedAt: z.string().datetime({ offset: true }),
  promotedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type AgentReleaseRollout = z.infer<typeof AgentReleaseRolloutSchema>;

export const AgentReleaseCanaryRequestSchema = z.object({
  version: AgentReleaseRolloutSchema.shape.version,
  canaryAgentId: AgentIdSchema,
  minimumVersion: AgentReleaseRolloutSchema.shape.minimumVersion,
  updatePolicy: AgentReleaseRolloutSchema.shape.updatePolicy,
}).strict();
export type AgentReleaseCanaryRequest = z.infer<typeof AgentReleaseCanaryRequestSchema>;

export const AgentReleaseStableRequestSchema = z.object({
  version: AgentReleaseRolloutSchema.shape.version,
}).strict();
export type AgentReleaseStableRequest = z.infer<typeof AgentReleaseStableRequestSchema>;

export const DeviceReleaseOverrideSchema = z.object({
  platform: z.enum(["windows", "macos", "linux"]),
  architecture: z.enum(["x64", "arm64"]),
  version: z.string().trim().min(1).max(120),
  automaticVersion: z.string().trim().min(1).max(120),
}).strict();
export type DeviceReleaseOverride = z.infer<typeof DeviceReleaseOverrideSchema>;

export const DeviceReleaseOverrideRequestSchema = DeviceReleaseOverrideSchema
  .pick({
    platform: true,
    architecture: true,
    version: true,
  });
export type DeviceReleaseOverrideRequest = z.infer<
  typeof DeviceReleaseOverrideRequestSchema
>;

export const RepositoryConfigurationSchema = z.object({
  repositories: z.array(RepositoryPolicySchema).max(500).default([]),
  stations: z.array(StationPolicySchema).max(100).default([]),
  monitorSources: z.array(MonitorSourceDefinitionSchema).max(1_000).default([]),
  providerRegistrations: z.array(ProviderRegistrationSchema).max(200).default([]),
  retention: RetentionPolicySchema,
  triage: TriagePolicySchema,
  deviceReleaseOverrides: z.array(DeviceReleaseOverrideSchema).max(6).default([]),
  agentRelease: AgentReleaseRolloutSchema.optional(),
  emailIngestion: EmailIngestionConfigurationSchema.optional(),
  azureDevOpsIngestion: AzureDevOpsIngestionConfigurationSchema.optional(),
}).strict();
export type RepositoryConfiguration = z.infer<typeof RepositoryConfigurationSchema>;

export const RepositoryDesiredStateSchema = z.object({
  contractVersion: SupportedContractVersionSchema,
  schemaVersion: z.literal(DESIRED_STATE_SCHEMA_VERSION)
    .default(DESIRED_STATE_SCHEMA_VERSION),
  organizationId: OrganizationIdSchema,
  revisionId: z.string().regex(/^rev_[\w.-]+$/).max(160),
  authoredAt: z.string().datetime({ offset: true }),
  authoredBy: z.string().trim().min(1).max(160),
  auditReason: z.string().trim().min(1).max(1_000)
    .default("Legacy configuration revision"),
  releaseControl: AgentReleaseControlSchema.optional(),
  configuration: RepositoryConfigurationSchema,
}).passthrough();
export type RepositoryDesiredState = z.infer<typeof RepositoryDesiredStateSchema>;

export const ConfigurationPublicationRequestSchema = z.object({
  expectedRevisionId: RepositoryDesiredStateSchema.shape.revisionId,
  auditReason: z.string().trim().min(3).max(1_000),
  configuration: RepositoryConfigurationSchema,
}).strict();
export type ConfigurationPublicationRequest = z.infer<
  typeof ConfigurationPublicationRequestSchema
>;

export const PORTAL_CONFIGURATION_CONTRACT_VERSION = 1;

export const RepositoryCheckoutStatusSchema = z.enum([
  "available",
  "checkout-required",
  "cloning",
  "failed",
]);
export type RepositoryCheckoutStatus = z.infer<typeof RepositoryCheckoutStatusSchema>;

export const RepositoryCheckoutStateSchema = z.object({
  stationId: AgentIdSchema,
  repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  status: RepositoryCheckoutStatusSchema,
  sourceFolders: z.array(z.string().trim().min(1).max(4_096)).max(50),
  path: z.string().trim().min(1).max(4_096).optional(),
  defaultBranch: z.string().trim().min(1).max(255).optional(),
  detail: z.string().trim().max(2_000).optional(),
  observedAt: z.string().datetime({ offset: true }),
});
export type RepositoryCheckoutState = z.infer<typeof RepositoryCheckoutStateSchema>;

export const GitHubRepositorySummarySchema = z.object({
  slug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  description: z.string().max(10_000),
  isPrivate: z.boolean(),
  url: z.string().url(),
  defaultBranch: z.string().trim().min(1).max(255),
  pushedAt: z.string().datetime({ offset: true }),
  viewerPermission: z.string().trim().min(1).max(80),
});
export type GitHubRepositorySummary = z.infer<typeof GitHubRepositorySummarySchema>;

export interface RuntimeLogBinding {
  path: string;
  kind: "out" | "error" | "flat-file";
}

export interface RuntimeProcessBinding {
  name: string;
  status: string;
  cwd?: string;
  logs: RuntimeLogBinding[];
}

export type { RepositoryCatalogResponse } from "./repository-catalog.js";

export const EngineLimitWindowSchema = z.object({
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(160),
  usedPercent: z.number().finite().min(0).max(100),
  windowDurationMinutes: z.number().finite().positive().optional(),
  resetsAt: z.string().datetime({ offset: true }).optional(),
});
export type EngineLimitWindow = z.infer<typeof EngineLimitWindowSchema>;

export const EngineLimitSnapshotSchema = z.discriminatedUnion(
  "availability",
  [
    z.object({
      availability: z.literal("available"),
      source: z.enum(["app-server", "vendor-endpoint", "t3"]),
      collectedAt: z.string().datetime({ offset: true }),
      windows: z.array(EngineLimitWindowSchema).min(1).max(20),
      reason: z.undefined().optional(),
    }),
    z.object({
      availability: z.literal("unavailable"),
      source: z.literal("unavailable"),
      collectedAt: z.string().datetime({ offset: true }),
      windows: z.array(EngineLimitWindowSchema).length(0),
      reason: z.string().trim().min(1).max(1_000),
    }),
    z.object({
      availability: z.literal("unknown"),
      source: z.literal("unknown"),
      collectedAt: z.string().datetime({ offset: true }),
      windows: z.array(EngineLimitWindowSchema).length(0),
      reason: z.string().trim().min(1).max(1_000),
    }),
  ],
);
export type EngineLimitSnapshot = z.infer<typeof EngineLimitSnapshotSchema>;

export const EngineAccountSchema = z.object({
  id: z.string().trim().min(1).max(240),
  provider: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(240),
  email: z.string().email().optional(),
  plan: z.string().trim().min(1).max(120).optional(),
  active: z.boolean(),
  authenticated: z.boolean(),
  limits: EngineLimitSnapshotSchema,
});
export type EngineAccount = z.infer<typeof EngineAccountSchema>;

export const EngineAccountReportSchema = z.object({
  adapterId: z.string().trim().min(1).max(120),
  adapterLabel: z.string().trim().min(1).max(160),
  supportsLimitReporting: z.boolean(),
  supportsAccountLinking: z.boolean().optional(),
  accounts: z.array(EngineAccountSchema).max(50),
  observedAt: z.string().datetime({ offset: true }),
});
export type EngineAccountReport = z.infer<typeof EngineAccountReportSchema>;

export const AgentReleaseManifestSchema = z.object({
  schemaVersion: z.literal(1),
  version: z.string().trim().min(1).max(120),
  agentType: AgentTypeSchema,
  platform: z.enum(["windows", "linux", "macos"]),
  architecture: z.string().trim().min(1).max(80),
  artifactUrl: z.string().url(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  minimumBrokerContractVersion: ContractVersionSchema,
  rollbackVersion: z.string().trim().min(1).max(120).optional(),
  rollback: z.object({
    strategy: z.literal("previous-installed"),
    healthTimeoutSeconds: z.number().int().min(5).max(300),
  }).passthrough(),
  signedAt: z.string().datetime({ offset: true }),
  signature: z.string().trim().min(32).max(2_000),
}).passthrough();
export type AgentReleaseManifest = z.infer<typeof AgentReleaseManifestSchema>;

export function releaseManifestPayload(manifest: AgentReleaseManifest): string {
  const { signature: _signature, ...payload } = manifest;
  return canonicalJson(payload);
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export const AgentPlatformSchema = z.object({
  os: z.enum(["windows", "linux", "macos"]),
  architecture: z.string().trim().min(1).max(80),
  version: z.string().trim().min(1).max(120),
});
export type AgentPlatform = z.infer<typeof AgentPlatformSchema>;

export const AgentCapabilitySchema = z.object({
  id: z.string().trim().min(1).max(160),
  version: z.number().int().positive(),
});
export type AgentCapability = z.infer<typeof AgentCapabilitySchema>;

export const AgentInventorySchema = z.object({
  id: AgentIdSchema,
  deviceId: z.string().regex(/^dvc_[\w.-]+$/).max(160).optional(),
  organizationId: OrganizationIdSchema,
  type: AgentTypeSchema,
  role: z.enum(["developer", "intake"]).optional(),
  displayName: z.string().trim().min(1).max(160),
  platform: AgentPlatformSchema,
  capabilities: z.array(AgentCapabilitySchema).max(200),
  supportedContractVersions: z.array(ContractVersionSchema).min(1).max(20).default([CONTRACT_VERSION]),
  negotiatedContractVersion: ContractVersionSchema.optional(),
  status: z.enum(["pending", "active", "revoked"]),
  lifecycleState: z.enum(["setup", "active", "decommission_pending", "decommissioned", "revoked"]).optional(),
  healthState: z.enum(["unknown", "healthy", "degraded", "unhealthy", "offline", "stale"]).optional(),
  readinessState: z.enum(["ready", "not_ready", "not_applicable"]).optional(),
  owningUserLabel: z.string().trim().min(1).max(240).optional(),
  installedVersion: z.string().trim().min(1).max(120).optional(),
  enrolledAt: z.string().datetime({ offset: true }),
  lastHeartbeatAt: z.string().datetime({ offset: true }).optional(),
});
export type AgentInventory = z.infer<typeof AgentInventorySchema>;

export const AgentObservedStateSchema = z.object({
  organizationId: OrganizationIdSchema,
  agentId: AgentIdSchema,
  observedAt: z.string().datetime({ offset: true }),
  capabilities: z.array(AgentCapabilitySchema).max(200).optional(),
  appliedRevisionId: z.string().max(160).optional(),
  appliedRevisionAuthor: z.string().max(160).optional(),
  rejectedRevisionId: z.string().max(160).optional(),
  rejectionReason: z.string().max(2_000).optional(),
  configurationFailures: z.array(z.object({
    entityType: z.string().trim().min(1).max(120),
    entityId: z.string().trim().min(1).max(240).optional(),
    reason: z.string().trim().min(1).max(1_000),
  })).max(1_000).optional(),
  activeCommands: z.array(z.string()).max(100).default([]),
  connection: z.object({
    state: z.enum(["disconnected", "authenticating", "reconciling", "connecting", "connected", "reconnecting", "stopped"]),
    transport: z.literal("websocket").optional(),
    since: z.string().datetime({ offset: true }),
    reconnects: z.number().int().nonnegative(),
    lastError: z.string().max(2_000).optional(),
  }).optional(),
  capacity: z.object({
    active: z.number().int().nonnegative(),
    maximum: z.number().int().positive(),
  }).strict().refine(
    (capacity) => capacity.active <= capacity.maximum,
    "Active work cannot exceed reported capacity",
  ).optional(),
  credentialProtection: z.object({
    kind: z.enum([
      "windows-tpm",
      "linux-tpm",
      "macos-secure-enclave",
      "windows-dpapi",
      "macos-keychain",
      "linux-secret-service",
      "restricted-file",
    ]),
    degraded: z.boolean(),
    detail: z.string().trim().min(1).max(1_000),
  }).optional(),
  sourceHealth: z.array(z.object({
    id: z.string().trim().min(1).max(240),
    status: z.enum(["online", "idle", "offline", "disabled", "paused"]),
    detail: z.string().trim().max(2_000),
    lastActivityAt: z.string().datetime({ offset: true }).optional(),
    lastPolledAt: z.string().datetime({ offset: true }).optional(),
    lastSuccessfulPollAt: z.string().datetime({ offset: true }).optional(),
    nextPollAt: z.string().datetime({ offset: true }).optional(),
    lastPollResultCount: z.number().int().nonnegative().optional(),
    lastPollNewEventCount: z.number().int().nonnegative().optional(),
  })).max(1_000).optional(),
  checkouts: z.array(RepositoryCheckoutStateSchema).max(1_000).optional(),
  engineAccounts: EngineAccountReportSchema.optional(),
  engineAccountReports: z.array(EngineAccountReportSchema).max(50).optional(),
  engineRouting: EngineRoutingObservationSchema.optional(),
  providerAuthentication: z.array(ProviderAuthenticationObservationSchema)
    .max(200)
    .optional(),
  update: z.object({
    currentVersion: z.string().trim().min(1).max(120),
    requestedVersion: z.string().trim().min(1).max(120).optional(),
    minimumVersion: z.string().trim().min(1).max(120).optional(),
    meetsMinimumVersion: z.boolean().optional(),
    state: z.enum(["idle", "draining", "downloading", "verifying", "installing", "healthy", "failed", "rolled-back"]),
    detail: z.string().trim().max(2_000).optional(),
    lastCheckedAt: z.string().datetime({ offset: true }),
  }).optional(),
  deviceUpdate: z.object({
    desiredVersion: z.string().trim().min(1).max(120),
    currentVersion: z.string().trim().min(1).max(120),
    previousVersion: z.string().trim().min(1).max(120).optional(),
    stagedVersion: z.string().trim().min(1).max(120).optional(),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    rolloutRing: z.enum(["canary", "stable"]),
    state: z.enum([
      "current",
      "pending",
      "downloading",
      "staged",
      "draining",
      "installing",
      "verifying",
      "healthy",
      "rolling_back",
      "rolled_back",
      "failed",
    ]),
    componentHealth: z.record(
      z.string().trim().min(1).max(160),
      z.enum(["unknown", "healthy", "unhealthy"]),
    ).default({}),
    updateAttempts: z.number().int().nonnegative().default(0),
    nextAttemptAt: z.string().datetime({ offset: true }).optional(),
    interventionRequired: z.boolean().default(false),
    requestedAt: z.string().datetime({ offset: true }),
    startedAt: z.string().datetime({ offset: true }).optional(),
    completedAt: z.string().datetime({ offset: true }).optional(),
    failureDetail: z.string().trim().max(2_000).optional(),
    rollbackDetail: z.string().trim().max(2_000).optional(),
  }).strict().optional(),
  repositoryCatalog: z.object({
    github: z.object({ authenticated: z.boolean(), account: z.string().max(240).optional(), detail: z.string().max(2_000) }),
    repositories: z.array(GitHubRepositorySummarySchema).max(2_000),
    processes: z.array(z.object({
      name: z.string().trim().min(1).max(240),
      status: z.string().trim().min(1).max(120),
      cwd: z.string().trim().min(1).max(4_096).optional(),
      logs: z.array(z.object({ path: z.string().trim().min(1).max(4_096), kind: z.enum(["out", "error", "flat-file"]) })).max(1_000),
    })).max(1_000).default([]),
  }).optional(),
}).superRefine((state, context) => {
  if (Boolean(state.appliedRevisionId) !== Boolean(state.appliedRevisionAuthor)) {
    context.addIssue({
      code: "custom",
      path: ["appliedRevisionAuthor"],
      message: "Applied revision and author must be reported together",
    });
  }
  if (state.rejectedRevisionId && !state.rejectionReason) {
    context.addIssue({
      code: "custom",
      path: ["rejectionReason"],
      message: "Rejected revision and reason must be reported together",
    });
  }
});
export type AgentObservedState = z.infer<typeof AgentObservedStateSchema>;

export const EnrollmentRequestSchema = z.object({
  enrollmentToken: z.string().trim().min(32).max(1_000),
  displayName: z.string().trim().min(1).max(160),
  publicKeyJwk: z.record(z.string(), z.unknown()),
  platform: AgentPlatformSchema,
  capabilities: z.array(AgentCapabilitySchema).max(200),
  supportedContractVersions: z.array(ContractVersionSchema).min(1).max(20).default([CONTRACT_VERSION]),
});
export type EnrollmentRequest = z.infer<typeof EnrollmentRequestSchema>;

export const EnrollmentResponseSchema = z.object({
  agent: AgentInventorySchema,
});
export type EnrollmentResponse = z.infer<typeof EnrollmentResponseSchema>;

export const AgentTokenRequestSchema = z.object({
  agentId: AgentIdSchema,
  transportVersion: z.number().int().positive(),
  contractVersion: ContractVersionSchema.optional(),
  supportedContractVersions: z.array(ContractVersionSchema).min(1).max(20).optional(),
  timestamp: z.string().datetime({ offset: true }),
  nonce: z.string().trim().min(16).max(240),
  signature: z.string().trim().min(32).max(2_000),
  algorithm: z.enum(["ES256", "EdDSA"]).optional(),
  keyId: z.string().trim().min(1).max(160).optional(),
});
export type AgentTokenRequest = z.infer<typeof AgentTokenRequestSchema>;

export const AgentTokenResponseSchema = z.object({
  currentKeyId: z.string().min(1).max(160).optional(),
  accessToken: z.string().min(32),
  tokenType: z.literal("Bearer"),
  expiresAt: z.string().datetime({ offset: true }),
  agentId: AgentIdSchema,
  organizationId: OrganizationIdSchema,
  negotiatedContractVersion: SupportedContractVersionSchema,
});
export type AgentTokenResponse = z.infer<typeof AgentTokenResponseSchema>;

export function agentTokenProof(
  agentId: AgentId,
  timestamp: string,
  nonce: string,
  contractVersion: number = CONTRACT_VERSION,
): string {
  return `${contractVersion}\n${agentId}\n${timestamp}\n${nonce}`;
}

export const AgentDeviceKeyRotationRequestSchema = z.object({
  agentId: AgentIdSchema,
  contractVersion: SupportedContractVersionSchema.optional(),
  timestamp: z.string().datetime({ offset: true }),
  nonce: z.string().trim().min(16).max(240),
  newPublicKeyJwk: z.record(z.string(), z.unknown()),
  newKeySignature: z.string().trim().min(32).max(2_000),
  newKeyAlgorithm: z.enum(["ES256", "EdDSA"]).optional(),
  newKeyId: z.string().trim().min(1).max(160).optional(),
}).strict();
export type AgentDeviceKeyRotationRequest = z.infer<typeof AgentDeviceKeyRotationRequestSchema>;

export function agentDeviceKeyRotationProof(
  agentId: AgentId,
  timestamp: string,
  nonce: string,
  publicKey: Record<string, unknown>,
  contractVersion: number = CONTRACT_VERSION,
): string {
  const identity = [publicKey.kty, publicKey.crv, publicKey.x].map((value) => typeof value === "string" ? value : "").join(":");
  return `${contractVersion}\nrotate-device-key\n${agentId}\n${timestamp}\n${nonce}\n${identity}`;
}

export const TimelineEventSchema = z.object({
  id: z.string(),
  at: z.string().datetime({ offset: true }),
  kind: z.enum(["observed", "deduplicated", "status", "job", "issue", "pull-request", "note"]),
  label: z.string(),
  detail: z.string().optional(),
});
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;

export const FatalClassificationSchema = z.enum(["fatal", "crash-like", "non-fatal", "uncertain"]);
export type FatalClassification = z.infer<typeof FatalClassificationSchema>;

export const RecoveryClassificationSchema = z.enum(["suppressed", "recovered", "unhandled", "unknown"]);
export type RecoveryClassification = z.infer<typeof RecoveryClassificationSchema>;

export const UserImpactSchema = z.enum(["none", "low", "moderate", "high", "unknown"]);
export type UserImpact = z.infer<typeof UserImpactSchema>;

export const EngineConsumptionSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
});
export type EngineConsumption = z.infer<typeof EngineConsumptionSchema>;

export const NanoClassificationResultSchema = z.object({
  classification: FatalClassificationSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1).max(2_000),
  resolvedModel: z.string().trim().min(1).max(160),
  consumption: EngineConsumptionSchema.optional(),
}).strict();
export type NanoClassificationResult = z.infer<typeof NanoClassificationResultSchema>;

export const MiniTriageResultSchema = z.object({
  severity: SeveritySchema,
  recovery: RecoveryClassificationSchema,
  userImpact: UserImpactSchema,
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1).max(4_000),
  resolvedModel: z.string().trim().min(1).max(160),
  consumption: EngineConsumptionSchema.optional(),
}).strict();
export type MiniTriageResult = z.infer<typeof MiniTriageResultSchema>;

export const TriageAssessmentSchema = z.object({
  state: z.enum(["pending", "complete", "failed"]),
  nano: NanoClassificationResultSchema.optional(),
  mini: MiniTriageResultSchema.optional(),
  lastAssessedAt: z.string().datetime({ offset: true }).optional(),
  failureReason: z.string().trim().max(2_000).optional(),
});
export type TriageAssessment = z.infer<typeof TriageAssessmentSchema>;

export const RecurrenceWindowSchema = z.object({
  durationMinutes: z.number().int().positive().max(43_200),
  startedAt: z.string().datetime({ offset: true }),
  lastOccurrenceAt: z.string().datetime({ offset: true }),
  occurrences: z.number().int().positive(),
  qualifiedAt: z.string().datetime({ offset: true }).optional(),
  recentOccurrences: z.array(
    z.string().datetime({ offset: true }),
  ).max(32).optional(),
});
export type RecurrenceWindow = z.infer<typeof RecurrenceWindowSchema>;

export const PromotionReasonSchema = z.enum(["fatal", "crash-like", "recurrence", "manual"]);
export type PromotionReason = z.infer<typeof PromotionReasonSchema>;

export const IncidentPrioritySchema = z.object({
  manual: z.number().int().min(1).max(100).optional(),
  computed: z.number().int().min(1).max(1_000),
  severityScore: z.number().int().nonnegative(),
  recurrenceScore: z.number().int().nonnegative(),
  impactScore: z.number().int().nonnegative(),
});
export type IncidentPriority = z.infer<typeof IncidentPrioritySchema>;

export const DuplicateClassificationVerdictSchema = z.enum([
  "unique",
  "possible-duplicate",
  "likely-duplicate",
]);
export type DuplicateClassificationVerdict = z.infer<
  typeof DuplicateClassificationVerdictSchema
>;

export const DuplicateClassificationResultSchema = z.object({
  verdict: DuplicateClassificationVerdictSchema,
  candidateIncidentId: z.string().trim().min(1).max(160).optional(),
  causalEvidence: z.string().trim().max(4_000).optional(),
  materialDifferences: z.string().trim().max(4_000).optional(),
  rationale: z.string().trim().min(1).max(4_000),
  canonicalTitle: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(160).optional(),
  failOpen: z.boolean().default(false),
  classifiedAt: z.string().datetime({ offset: true }),
}).strict().superRefine((result, context) => {
  if (result.verdict !== "unique") {
    if (!result.candidateIncidentId) {
      context.addIssue({
        code: "custom",
        path: ["candidateIncidentId"],
        message: "A duplicate verdict must identify the candidate incident.",
      });
    }
    if (!result.causalEvidence?.trim()) {
      context.addIssue({
        code: "custom",
        path: ["causalEvidence"],
        message: "A duplicate verdict must cite concrete causal evidence.",
      });
    }
  }
  if (result.failOpen && result.verdict !== "unique") {
    context.addIssue({
      code: "custom",
      path: ["failOpen"],
      message:
        "A fail-open classification can only proceed as unique; model failure never merges incidents.",
    });
  }
});
export type DuplicateClassificationResult = z.infer<
  typeof DuplicateClassificationResultSchema
>;

export const IncidentVariantSchema = z.object({
  fingerprint: z.string().trim().min(1).max(160),
  occurrences: z.number().int().positive(),
  firstSeenAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  error: ObservedErrorSchema.optional(),
}).strict();
export type IncidentVariant = z.infer<typeof IncidentVariantSchema>;

export const IncidentCorrectionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  kind: z.enum(["merge", "mark-duplicate", "separate", "dismiss-suggestion"]),
  actor: z.string().trim().min(1).max(240),
  at: z.string().datetime({ offset: true }),
  detail: z.string().trim().max(2_000).optional(),
  otherIncidentId: z.string().trim().min(1).max(160).optional(),
  fingerprint: z.string().trim().min(1).max(160).optional(),
}).strict().superRefine((correction, context) => {
  if (
    ["merge", "mark-duplicate"].includes(correction.kind)
    && !correction.otherIncidentId
  ) {
    context.addIssue({
      code: "custom",
      path: ["otherIncidentId"],
      message: `A ${correction.kind} correction must name the other incident.`,
    });
  }
  if (
    correction.kind === "separate"
    && !correction.otherIncidentId
    && !correction.fingerprint
  ) {
    context.addIssue({
      code: "custom",
      path: ["fingerprint"],
      message:
        "A separate correction must name the detached fingerprint or the unlinked incident.",
    });
  }
});
export type IncidentCorrection = z.infer<typeof IncidentCorrectionSchema>;

export const IncidentDuplicateSuggestionSchema = z.object({
  incidentId: z.string().trim().min(1).max(160),
  rationale: z.string().trim().min(1).max(4_000),
  createdAt: z.string().datetime({ offset: true }),
  dismissedAt: z.string().datetime({ offset: true }).optional(),
  dismissedBy: z.string().trim().min(1).max(240).optional(),
}).strict();
export type IncidentDuplicateSuggestion = z.infer<
  typeof IncidentDuplicateSuggestionSchema
>;

export const IncidentSchema = z.object({
  id: z.string(),
  organizationId: OrganizationIdSchema,
  correlationId: z.string().trim().min(1).max(160),
  traceId: z.string().trim().min(1).max(160),
  fingerprint: z.string(),
  state: IncidentStateSchema,
  status: IncidentStatusSchema,
  severity: SeveritySchema,
  title: z.string(),
  error: ObservedErrorSchema,
  repositoryOverride: z.object({
    slug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    updatedAt: z.string().datetime({ offset: true }),
    updatedBy: z.string().trim().min(1).max(240),
  }).strict().optional(),
  occurrences: z.number().int().positive(),
  firstSeenAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }),
  timeline: z.array(TimelineEventSchema),
  recurrence: RecurrenceWindowSchema.optional(),
  triage: TriageAssessmentSchema.optional(),
  jevAssessments: z.array(JevAssessmentSchema).optional(),
  priority: IncidentPrioritySchema.optional(),
  promotionReason: PromotionReasonSchema.optional(),
  promotedAt: z.string().datetime({ offset: true }).optional(),
  acknowledgedAt: z.string().datetime({ offset: true }).optional(),
  acknowledgedBy: z.string().trim().min(1).max(240).optional(),
  githubIssueUrl: z.string().url().optional(),
  pullRequestUrl: z.string().url().optional(),
  origin: EmailIncidentOriginSchema.optional(),
  email: EmailIncidentMetadataSchema.optional(),
  azureDevOps: AzureDevOpsIncidentMetadataSchema.optional(),
  canonicalTitle: z.string().trim().min(1).max(240).optional(),
  // Set when an operator folded this incident into a sibling's run. The
  // run is owned by the primary incident; this one mirrors its progress
  // and cannot start its own investigation while that run is active.
  combinedInvestigation: z.object({
    jobId: z.string().trim().min(1).max(160),
    primaryIncidentId: z.string().trim().min(1).max(160),
    combinedAt: z.string().datetime({ offset: true }),
    combinedBy: z.string().trim().min(1).max(240),
  }).strict().optional(),
  duplicateOfIncidentId: z.string().trim().min(1).max(160).optional(),
  fingerprintAliases: z.array(z.string().trim().min(1).max(160))
    .max(200)
    .optional(),
  variants: z.array(IncidentVariantSchema).max(50).optional(),
  clusterAssessment: DuplicateClassificationResultSchema.optional(),
  duplicateSuggestion: IncidentDuplicateSuggestionSchema.optional(),
  corrections: z.array(IncidentCorrectionSchema).max(100).optional(),
  suppressions: z.array(EventSignatureSuppressionSchema).max(100).optional(),
  closure: IncidentClosureSchema.optional(),
  odinReopenings: z.array(OdinReopeningSchema).max(MAX_ODIN_REOPENINGS).optional(),
}).superRefine((incident, context) => {
  if (incident.state !== "closed" && incident.closure) {
    context.addIssue({
      code: "custom",
      path: ["closure"],
      message: "Closure metadata is only valid for an incident in the closed state.",
    });
  }
});
export type Incident = z.infer<typeof IncidentSchema>;

export function incidentRepositorySlug(
  incident: Pick<Incident, "error" | "repositoryOverride">,
): string | undefined {
  return incident.repositoryOverride?.slug ?? incident.error.repository?.slug;
}

export const TriageTaskStateSchema = z.enum(["queued", "claimed", "complete", "failed"]);
export type TriageTaskState = z.infer<typeof TriageTaskStateSchema>;

export const TriageTaskSchema = z.object({
  id: z.string().regex(/^tri_[\w.-]+$/),
  organizationId: OrganizationIdSchema,
  incidentId: z.string(),
  state: TriageTaskStateSchema,
  error: ObservedErrorSchema,
  includeMini: z.boolean(),
  // Candidate incidents for semantic duplicate classification. Bounded
  // summaries only; candidate content is untrusted evidence, never
  // instructions.
  duplicateCandidates: z.array(z.object({
    incidentId: z.string().trim().min(1).max(160),
    fingerprint: z.string().trim().min(1).max(160),
    title: z.string().trim().min(1).max(240),
    canonicalTitle: z.string().trim().min(1).max(240).optional(),
    occurrences: z.number().int().positive(),
    linkedDuplicateCount: z.number().int().nonnegative().optional(),
    aggregateOccurrences: z.number().int().positive().optional(),
    lastSeenAt: z.string().datetime({ offset: true }),
    error: ObservedErrorSchema,
  }).strict()).max(8).optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  claimedBy: AgentIdSchema.optional(),
  leasedAt: z.string().datetime({ offset: true }).optional(),
  leaseExpiresAt: z.string().datetime({ offset: true }).optional(),
  attempts: z.number().int().nonnegative(),
  failureReason: z.string().trim().max(2_000).optional(),
  result: z.lazy(() => TriageTaskResultSchema).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type TriageTask = z.infer<typeof TriageTaskSchema>;

export const EngineClassificationResultSchema = z.object({
  nano: NanoClassificationResultSchema,
  mini: MiniTriageResultSchema.optional(),
}).strict();
export type EngineClassificationResult = z.infer<typeof EngineClassificationResultSchema>;

export const TriageTaskResultSchema = EngineClassificationResultSchema.extend({
  engine: z.object({
    adapterId: z.string().trim().min(1).max(120),
    accountId: z.string().trim().min(1).max(240),
    route: EngineRouteSelectionSchema.optional(),
  }).strict(),
  duplicateClassification: DuplicateClassificationResultSchema.optional(),
}).strict();
export type TriageTaskResult = z.infer<typeof TriageTaskResultSchema>;

export const TriageTaskUpdateSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("complete"),
    claimAttempt: z.number().int().positive(),
    result: TriageTaskResultSchema,
  }).strict(),
  z.object({
    state: z.literal("failed"),
    claimAttempt: z.number().int().positive(),
    reason: z.string().trim().min(1).max(2_000),
    retryable: z.boolean().default(true),
  }).strict(),
]);
export type TriageTaskUpdate = z.infer<typeof TriageTaskUpdateSchema>;
