import { z } from "zod";

export const PORTS = {
  console: 9680,
  broker: 9681,
  intake: 9682,
  // Contract-1/2 clients still refer to the Intake endpoint as monitor.
  monitor: 9682,
  developer: 9683,
  codexBridge: 9684,
  mobileRelay: 9685,
  telemetryIngress: 9686,
} as const;

export const CONTRACT_VERSION = 2 as const;
export const MINIMUM_SUPPORTED_CONTRACT_VERSION = 1 as const;
export const AGENT_TRANSPORT_VERSION = 2 as const;
export const DESIRED_STATE_SCHEMA_VERSION = 1 as const;
export const SUPPORTED_CONTRACT_VERSIONS = [
  CONTRACT_VERSION,
  MINIMUM_SUPPORTED_CONTRACT_VERSION,
] as const;
export const DEFAULT_ORGANIZATION_ID = "org_local";

export const ContractVersionSchema = z.number().int().positive();
export type ContractVersion = z.infer<typeof ContractVersionSchema>;
export const SupportedContractVersionSchema = ContractVersionSchema.refine(
  (version) => (SUPPORTED_CONTRACT_VERSIONS as readonly number[]).includes(version),
  `Contract version must be one of ${SUPPORTED_CONTRACT_VERSIONS.join(", ")}`,
);

export const CompatibilityOfferSchema = z.object({
  supportedVersions: z.array(ContractVersionSchema).min(1).max(20),
  agentVersion: z.string().trim().min(1).max(120),
}).strict();
export type CompatibilityOffer = z.infer<typeof CompatibilityOfferSchema>;

export const CompatibilityResultSchema = z.discriminatedUnion("compatible", [
  z.object({ compatible: z.literal(true), selectedVersion: ContractVersionSchema }),
  z.object({ compatible: z.literal(false), reason: z.string().trim().min(1).max(1_000) }),
]);
export type CompatibilityResult = z.infer<typeof CompatibilityResultSchema>;

export function negotiateContractVersion(supportedVersions: readonly number[]): CompatibilityResult {
  const selectedVersion = [...supportedVersions]
    .filter((version) => (SUPPORTED_CONTRACT_VERSIONS as readonly number[]).includes(version))
    .sort((left, right) => right - left)[0];
  return selectedVersion
    ? { compatible: true, selectedVersion }
    : { compatible: false, reason: `No compatible contract version. Broker supports ${SUPPORTED_CONTRACT_VERSIONS.join(", ")}.` };
}

export const OrganizationIdSchema = z.string().regex(/^org_[\w.-]+$/).max(120);
export type OrganizationId = z.infer<typeof OrganizationIdSchema>;

export const AgentIdSchema = z.string().regex(/^(?:mon|dev)_[\w.-]+$/).max(160);
export type AgentId = z.infer<typeof AgentIdSchema>;

export const ErrorSourceSchema = z.enum(["pm2", "flat-file", "app-insights", "manual"]);
export type ErrorSource = z.infer<typeof ErrorSourceSchema>;

export const SeveritySchema = z.enum(["warning", "error", "critical"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const RepositoryRefSchema = z.object({
  slug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  defaultBranch: z.string().min(1).optional(),
});
export type RepositoryRef = z.infer<typeof RepositoryRefSchema>;

export const RepositoryAssociationsSchema = z.object({
  services: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
  processes: z.array(z.string().trim().min(1).max(120)).max(100).default([]),
  logPaths: z.array(z.string().trim().min(1).max(4_096)).max(200).default([]),
}).strict();
export type RepositoryAssociations = z.infer<typeof RepositoryAssociationsSchema>;
