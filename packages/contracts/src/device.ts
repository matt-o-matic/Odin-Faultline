import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { DeviceHardwareUpgradeRecordSchema } from "./device-hardware-upgrade.js";

import {
  AgentCapabilitySchema,
  AgentIdSchema,
  AgentPlatformSchema,
  OrganizationIdSchema,
} from "./fabric.js";

export const DEVICE_STATE_SCHEMA_VERSION = 1 as const;

export const DeviceIdSchema = z.string().regex(/^dvc_[\w.-]+$/).max(160);
export type DeviceId = z.infer<typeof DeviceIdSchema>;

export const PairingKeyIdSchema = z.string().regex(/^pkey_[\w.-]+$/).max(160);
export type PairingKeyId = z.infer<typeof PairingKeyIdSchema>;

export const EnrollmentTransactionIdSchema = z.string().regex(/^enr_[\w.-]+$/).max(160);
export type EnrollmentTransactionId = z.infer<typeof EnrollmentTransactionIdSchema>;

export const DecommissionRequestIdSchema = z.string().regex(/^dcm_[\w.-]+$/).max(160);
export type DecommissionRequestId = z.infer<typeof DecommissionRequestIdSchema>;

export const DeviceReleaseIdSchema = z.string().regex(/^drel_[\w.-]+$/).max(160);
export type DeviceReleaseId = z.infer<typeof DeviceReleaseIdSchema>;

export const DeviceRoleSchema = z.enum(["developer", "intake"]);
export type DeviceRole = z.infer<typeof DeviceRoleSchema>;

export const DeviceLifecycleStateSchema = z.enum([
  "setup",
  "active",
  "decommission_pending",
  "decommissioned",
  "revoked",
]);
export type DeviceLifecycleState = z.infer<typeof DeviceLifecycleStateSchema>;

export const DeviceHealthStateSchema = z.enum([
  "unknown",
  "healthy",
  "degraded",
  "unhealthy",
  "offline",
  "stale",
]);
export type DeviceHealthState = z.infer<typeof DeviceHealthStateSchema>;

export const EndpointReadinessStateSchema = z.enum(["ready", "not_ready", "not_applicable"]);
export type EndpointReadinessState = z.infer<typeof EndpointReadinessStateSchema>;

export const DeviceAssuranceLevelSchema = z.enum(["hardware_bound", "reduced"]);
export type DeviceAssuranceLevel = z.infer<typeof DeviceAssuranceLevelSchema>;

export const DeviceAssuranceProviderSchema = z.enum([
  "windows_tpm",
  "linux_tpm",
  "macos_secure_enclave",
  "windows_dpapi",
  "linux_restricted_file",
  "macos_keychain",
  "legacy_unbound",
]);
export type DeviceAssuranceProvider = z.infer<typeof DeviceAssuranceProviderSchema>;

const P256PublicJwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(40).max(100),
  y: z.string().min(40).max(100),
  kid: z.string().trim().min(1).max(160).optional(),
}).passthrough();

const Ed25519PublicJwkSchema = z.object({
  kty: z.literal("OKP"),
  crv: z.literal("Ed25519"),
  x: z.string().min(40).max(100),
  kid: z.string().trim().min(1).max(160).optional(),
}).passthrough();

export const AlgorithmTaggedPublicKeySchema = z.discriminatedUnion("algorithm", [
  z.object({ algorithm: z.literal("ES256"), publicJwk: P256PublicJwkSchema }).strict(),
  z.object({ algorithm: z.literal("EdDSA"), publicJwk: Ed25519PublicJwkSchema }).strict(),
]);
export type AlgorithmTaggedPublicKey = z.infer<typeof AlgorithmTaggedPublicKeySchema>;

export const DeviceBindingPublicKeySchema = z.object({
  algorithm: z.literal("ES256"),
  publicJwk: P256PublicJwkSchema,
}).strict();
export type DeviceBindingPublicKey = z.infer<typeof DeviceBindingPublicKeySchema>;

export const SafeAssuranceEvidenceSchema = z.object({
  provider: DeviceAssuranceProviderSchema,
  hardwareBacked: z.boolean(),
  attested: z.boolean().optional(),
  providerVersion: z.string().trim().max(160).optional(),
  platformDetail: z.string().trim().max(500).optional(),
}).strict();
export type SafeAssuranceEvidence = z.infer<typeof SafeAssuranceEvidenceSchema>;

export const DeviceEndpointRecordSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  endpointId: AgentIdSchema,
  deviceId: DeviceIdSchema,
  organizationId: OrganizationIdSchema,
  role: DeviceRoleSchema,
  lifecycleState: DeviceLifecycleStateSchema,
  healthState: DeviceHealthStateSchema,
  readinessState: EndpointReadinessStateSchema,
  credential: AlgorithmTaggedPublicKeySchema,
  owningUserLabel: z.string().trim().min(1).max(240).optional(),
  capabilities: z.array(AgentCapabilitySchema).max(200).default([]),
  installedVersion: z.string().trim().min(1).max(120),
  lastSeenAt: z.string().datetime({ offset: true }).optional(),
  decommissionRequestId: DecommissionRequestIdSchema.optional(),
  pendingReleaseId: DeviceReleaseIdSchema.optional(),
}).strict();
export type DeviceEndpointRecord = z.infer<typeof DeviceEndpointRecordSchema>;

export const DeviceRecordSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  deviceId: DeviceIdSchema,
  organizationId: OrganizationIdSchema,
  hostname: z.string().trim().min(1).max(255),
  friendlyName: z.string().trim().min(1).max(255),
  platform: AgentPlatformSchema,
  assuranceLevel: DeviceAssuranceLevelSchema,
  assuranceProvider: DeviceAssuranceProviderSchema,
  assuranceEvidence: SafeAssuranceEvidenceSchema,
  reducedAssuranceAcknowledgedAt: z.string().datetime({ offset: true }).optional(),
  reducedAssuranceAcknowledgedBy: z.string().trim().min(1).max(240).optional(),
  identityState: z.enum(["bound", "legacy_unbound"]).default("bound"),
  bindingKey: DeviceBindingPublicKeySchema.optional(),
  hardwareUpgrade: DeviceHardwareUpgradeRecordSchema.optional(),
  machineCommitment: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  lifecycleState: DeviceLifecycleStateSchema,
  healthState: DeviceHealthStateSchema,
  endpointIds: z.array(AgentIdSchema).max(2).default([]),
  currentReleaseVersion: z.string().trim().min(1).max(120),
  desiredReleaseVersion: z.string().trim().min(1).max(120).optional(),
  previousReleaseVersion: z.string().trim().min(1).max(120).optional(),
  pendingReleaseVersion: z.string().trim().min(1).max(120).optional(),
  rolloutRing: z.enum(["canary", "stable"]),
  enrolledAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }).optional(),
  replacementOfDeviceId: DeviceIdSchema.optional(),
  decommissionRequestId: DecommissionRequestIdSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.identityState === "bound" && !value.bindingKey) {
    context.addIssue({ code: "custom", path: ["bindingKey"], message: "A bound Device requires its binding public key." });
  }
  if (value.identityState === "bound" && !value.machineCommitment) {
    context.addIssue({ code: "custom", path: ["machineCommitment"], message: "A bound Device requires its privacy-preserving machine commitment." });
  }
  if (value.identityState === "legacy_unbound" && value.assuranceProvider !== "legacy_unbound") {
    context.addIssue({ code: "custom", path: ["assuranceProvider"], message: "Legacy-unbound identity must carry the legacy assurance provider." });
  }
});
export type DeviceRecord = z.infer<typeof DeviceRecordSchema>;

export const DeviceRenameRequestSchema = z.object({
  friendlyName: z.string().trim().min(1).max(255),
}).strict();
export type DeviceRenameRequest = z.infer<typeof DeviceRenameRequestSchema>;

export const PairingKeyStatusSchema = z.enum(["available", "reserved", "consumed", "revoked", "expired"]);
export type PairingKeyStatus = z.infer<typeof PairingKeyStatusSchema>;

export const PairingKeyRecordSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  pairingKeyId: PairingKeyIdSchema,
  organizationId: OrganizationIdSchema,
  roles: z.array(DeviceRoleSchema).min(1).max(2),
  createdAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  createdBy: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(1_000).optional(),
  existingDeviceId: DeviceIdSchema.optional(),
  status: PairingKeyStatusSchema,
  secretHash: z.string().trim().min(32).max(500).optional(),
  sealedDisplaySecret: z.string().trim().min(32).max(8_192).optional(),
  reservationTransactionId: EnrollmentTransactionIdSchema.optional(),
  consumedAt: z.string().datetime({ offset: true }).optional(),
  revokedAt: z.string().datetime({ offset: true }).optional(),
  retentionPrunedAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  if (new Set(value.roles).size !== value.roles.length) {
    context.addIssue({ code: "custom", path: ["roles"], message: "Pairing-key roles must be unique." });
  }
  if (["available", "reserved"].includes(value.status) && !value.secretHash) {
    context.addIssue({ code: "custom", path: ["secretHash"], message: "An active pairing key requires its validation hash." });
  }
  if (!["available", "reserved"].includes(value.status)
    && !value.secretHash
    && !value.retentionPrunedAt) {
    context.addIssue({ code: "custom", path: ["retentionPrunedAt"], message: "A pairing key without its validation hash must record retention pruning." });
  }
});
export type PairingKeyRecord = z.infer<typeof PairingKeyRecordSchema>;

export const PairingKeySummarySchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  pairingKeyId: PairingKeyIdSchema,
  organizationId: OrganizationIdSchema,
  roles: z.array(DeviceRoleSchema).min(1).max(2),
  createdAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  createdBy: z.string().trim().min(1).max(240),
  reason: z.string().trim().max(1_000).optional(),
  existingDeviceId: DeviceIdSchema.optional(),
  status: PairingKeyStatusSchema,
  consumedAt: z.string().datetime({ offset: true }).optional(),
  revokedAt: z.string().datetime({ offset: true }).optional(),
}).strip();
export type PairingKeySummary = z.infer<typeof PairingKeySummarySchema>;

export const PairingKeySecretSchema = z.string().regex(/^flk_[A-Za-z0-9_-]{32,240}$/);
export type PairingKeySecret = z.infer<typeof PairingKeySecretSchema>;

export const PairingKeyCreateRequestSchema = z.object({
  roles: z.array(DeviceRoleSchema).min(1).max(2),
  existingDeviceId: DeviceIdSchema.optional(),
  reason: z.string().trim().max(1_000).optional(),
}).strict().superRefine((value, context) => {
  if (new Set(value.roles).size !== value.roles.length) {
    context.addIssue({ code: "custom", path: ["roles"], message: "Requested roles must be unique." });
  }
});
export type PairingKeyCreateRequest = z.infer<typeof PairingKeyCreateRequestSchema>;

export const PairingKeyCreateResponseSchema = z.object({
  pairingKeyId: PairingKeyIdSchema,
  secret: PairingKeySecretSchema,
  expiresAt: z.string().datetime({ offset: true }),
  roles: z.array(DeviceRoleSchema).min(1).max(2),
}).strict();
export type PairingKeyCreateResponse = z.infer<typeof PairingKeyCreateResponseSchema>;

export const EnrollmentTransactionStateSchema = z.enum([
  "reserved",
  "installing",
  "verifying",
  "finalizing",
  "completed",
  "cancelled",
  "abandoned",
]);
export type EnrollmentTransactionState = z.infer<typeof EnrollmentTransactionStateSchema>;

export const EnrollmentStepNameSchema = z.enum([
  "manager_installed",
  "developer_installed",
  "intake_installed",
  "supervision_configured",
  "health_verified",
]);
export type EnrollmentStepName = z.infer<typeof EnrollmentStepNameSchema>;

export const EnrollmentStepResultSchema = z.object({
  step: EnrollmentStepNameSchema,
  state: z.enum(["pending", "succeeded", "failed"]),
  completedAt: z.string().datetime({ offset: true }).optional(),
  failureCode: z.string().trim().max(160).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
}).strict();
export type EnrollmentStepResult = z.infer<typeof EnrollmentStepResultSchema>;

const EndpointKeySetSchema = z.object({
  developer: AlgorithmTaggedPublicKeySchema.optional(),
  intake: AlgorithmTaggedPublicKeySchema.optional(),
}).strict();

export const EnrollmentTransactionRecordSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  enrollmentTransactionId: EnrollmentTransactionIdSchema,
  pairingKeyId: PairingKeyIdSchema,
  organizationId: OrganizationIdSchema,
  requestedRoles: z.array(DeviceRoleSchema).min(1).max(2),
  existingDeviceId: DeviceIdSchema.optional(),
  completedDeviceId: DeviceIdSchema.optional(),
  state: EnrollmentTransactionStateSchema,
  reservationOwner: z.string().trim().min(1).max(240),
  leaseExpiresAt: z.string().datetime({ offset: true }),
  lastRenewedAt: z.string().datetime({ offset: true }),
  idempotencyKey: z.string().trim().min(8).max(240),
  platform: AgentPlatformSchema,
  hostname: z.string().trim().min(1).max(255),
  proposedFriendlyName: z.string().trim().min(1).max(255),
  installerVersion: z.string().trim().min(1).max(120),
  bindingKey: DeviceBindingPublicKeySchema,
  machineCommitment: z.string().regex(/^[a-f0-9]{64}$/),
  machineCommitmentProof: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  assuranceLevel: DeviceAssuranceLevelSchema,
  assuranceEvidence: SafeAssuranceEvidenceSchema,
  reducedAssuranceAcknowledged: z.boolean(),
  steps: z.array(EnrollmentStepResultSchema).max(10).default([]),
  endpointKeys: EndpointKeySetSchema,
  proofNonceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  proofNonceExpiresAt: z.string().datetime({ offset: true }).optional(),
  proofVerifiedAt: z.string().datetime({ offset: true }).optional(),
  setupTokenHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  setupTokenExpiresAt: z.string().datetime({ offset: true }).optional(),
  finalizeNonceHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  finalizeNonceExpiresAt: z.string().datetime({ offset: true }).optional(),
  failureCode: z.string().trim().max(160).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
  createdAt: z.string().datetime({ offset: true }),
  completedAt: z.string().datetime({ offset: true }).optional(),
  cancelledAt: z.string().datetime({ offset: true }).optional(),
  retentionPrunedAt: z.string().datetime({ offset: true }).optional(),
}).strict().superRefine((value, context) => {
  if (new Set(value.requestedRoles).size !== value.requestedRoles.length) {
    context.addIssue({ code: "custom", path: ["requestedRoles"], message: "Requested roles must be unique." });
  }
  if (value.assuranceLevel === "reduced" && !value.reducedAssuranceAcknowledged) {
    context.addIssue({ code: "custom", path: ["reducedAssuranceAcknowledged"], message: "Reduced assurance requires acknowledgment." });
  }
  if (!["completed", "cancelled", "abandoned"].includes(value.state)
    && (!value.proofNonceHash || !value.proofNonceExpiresAt)) {
    context.addIssue({ code: "custom", path: ["proofNonceHash"], message: "An active enrollment requires its proof nonce." });
  }
  if (["completed", "cancelled", "abandoned"].includes(value.state)
    && (!value.proofNonceHash || !value.proofNonceExpiresAt)
    && !value.retentionPrunedAt) {
    context.addIssue({ code: "custom", path: ["retentionPrunedAt"], message: "An enrollment without its proof nonce must record retention pruning." });
  }
});
export type EnrollmentTransactionRecord = z.infer<typeof EnrollmentTransactionRecordSchema>;

export const PublicEnrollmentTransactionSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  enrollmentTransactionId: EnrollmentTransactionIdSchema,
  pairingKeyId: PairingKeyIdSchema,
  requestedRoles: z.array(DeviceRoleSchema).min(1).max(2),
  state: EnrollmentTransactionStateSchema,
  leaseExpiresAt: z.string().datetime({ offset: true }),
  steps: z.array(EnrollmentStepResultSchema).max(10),
  failureCode: z.string().trim().max(160).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  cancelledAt: z.string().datetime({ offset: true }).optional(),
}).strip();
export type PublicEnrollmentTransaction = z.infer<typeof PublicEnrollmentTransactionSchema>;

export const DeviceEnrollmentBeginRequestSchema = z.object({
  pairingKey: PairingKeySecretSchema,
  requestedRoles: z.array(DeviceRoleSchema).min(1).max(2).optional(),
  existingDeviceId: DeviceIdSchema.optional(),
  bindingKey: DeviceBindingPublicKeySchema,
  platform: AgentPlatformSchema,
  hostname: z.string().trim().min(1).max(255),
  friendlyName: z.string().trim().min(1).max(255),
  machineCommitment: z.string().regex(/^[a-f0-9]{64}$/),
  machineCommitmentProof: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  assuranceLevel: DeviceAssuranceLevelSchema,
  assuranceEvidence: SafeAssuranceEvidenceSchema,
  reducedAssuranceAcknowledged: z.boolean(),
  installerVersion: z.string().trim().min(1).max(120),
  idempotencyKey: z.string().trim().min(8).max(240),
}).strict();
export type DeviceEnrollmentBeginRequest = z.infer<typeof DeviceEnrollmentBeginRequestSchema>;

export const DeviceEnrollmentBeginResponseSchema = z.object({
  enrollmentTransactionId: EnrollmentTransactionIdSchema,
  requestedRoles: z.array(DeviceRoleSchema).min(1).max(2),
  existingDeviceId: DeviceIdSchema.optional(),
  proofNonce: z.string().trim().min(16).max(500),
  proofNonceExpiresAt: z.string().datetime({ offset: true }),
  leaseExpiresAt: z.string().datetime({ offset: true }),
}).strict();
export type DeviceEnrollmentBeginResponse = z.infer<typeof DeviceEnrollmentBeginResponseSchema>;

export const DeviceEnrollmentProofRequestSchema = z.object({
  nonce: z.string().trim().min(16).max(500),
  signature: z.string().trim().min(40).max(2_000),
  keyId: z.string().trim().max(160).optional(),
}).strict();
export type DeviceEnrollmentProofRequest = z.infer<typeof DeviceEnrollmentProofRequestSchema>;

export const SetupSessionResponseSchema = z.object({
  enrollmentTransactionId: EnrollmentTransactionIdSchema,
  setupToken: z.string().trim().min(32).max(4_096),
  setupTokenExpiresAt: z.string().datetime({ offset: true }),
  leaseExpiresAt: z.string().datetime({ offset: true }),
  finalizeNonce: z.string().trim().min(16).max(500),
  finalizeNonceExpiresAt: z.string().datetime({ offset: true }),
}).strict();
export type SetupSessionResponse = z.infer<typeof SetupSessionResponseSchema>;

export const DeviceEnrollmentRenewRequestSchema = z.object({
  nonce: z.string().trim().min(16).max(500),
  signature: z.string().trim().min(40).max(2_000),
}).strict();
export type DeviceEnrollmentRenewRequest = z.infer<typeof DeviceEnrollmentRenewRequestSchema>;

export const DeviceEnrollmentCancelRequestSchema = z.object({
  reason: z.string().trim().min(1).max(1_000).optional(),
}).strict();
export type DeviceEnrollmentCancelRequest = z.infer<typeof DeviceEnrollmentCancelRequestSchema>;

export const DeviceEnrollmentBindingCancelRequestSchema =
  DeviceEnrollmentCancelRequestSchema.extend({
    bindingSignature: z.string().trim().min(40).max(2_000),
  }).strict();
export type DeviceEnrollmentBindingCancelRequest = z.infer<
  typeof DeviceEnrollmentBindingCancelRequestSchema
>;

export const EnrollmentStepUpdateSchema = EnrollmentStepResultSchema.omit({ step: true });
export type EnrollmentStepUpdate = z.infer<typeof EnrollmentStepUpdateSchema>;

export const DeviceEnrollmentFinalizeRequestSchema = z.object({
  endpointKeys: EndpointKeySetSchema,
  endpointHealth: z.object({
    developer: z.object({
      healthy: z.boolean(),
      installedVersion: z.string().trim().min(1).max(120),
      owningUserLabel: z.string().trim().min(1).max(240).optional(),
      capabilities: z.array(AgentCapabilitySchema).max(200),
      supportedContractVersions: z.array(z.number().int().positive()).min(1).max(20),
    }).strict().optional(),
    intake: z.object({
      healthy: z.boolean(),
      installedVersion: z.string().trim().min(1).max(120),
      owningUserLabel: z.string().trim().min(1).max(240).optional(),
      capabilities: z.array(AgentCapabilitySchema).max(200),
      supportedContractVersions: z.array(z.number().int().positive()).min(1).max(20),
    }).strict().optional(),
  }).strict(),
  bindingNonce: z.string().trim().min(16).max(500),
  bindingSignature: z.string().trim().min(40).max(2_000),
}).strict();
export type DeviceEnrollmentFinalizeRequest = z.infer<typeof DeviceEnrollmentFinalizeRequestSchema>;

export const DeviceEnrollmentFinalizeResponseSchema = z.object({
  device: DeviceRecordSchema,
  endpoints: z.array(DeviceEndpointRecordSchema).min(1).max(2),
}).strict();
export type DeviceEnrollmentFinalizeResponse = z.infer<typeof DeviceEnrollmentFinalizeResponseSchema>;

export function deviceEnrollmentProofPayload(
  enrollmentTransactionId: EnrollmentTransactionId,
  nonce: string,
): string {
  return `faultline-device-enrollment:${enrollmentTransactionId}:${nonce}`;
}

export function deviceEnrollmentFinalizationPayload(
  enrollmentTransactionId: EnrollmentTransactionId,
  nonce: string,
): string {
  return `faultline-device-finalization:${enrollmentTransactionId}:${nonce}`;
}

export function deviceEnrollmentRenewalPayload(
  enrollmentTransactionId: EnrollmentTransactionId,
  nonce: string,
): string {
  return `faultline-device-enrollment-renewal:${enrollmentTransactionId}:${nonce}`;
}

export function deviceEnrollmentCancellationPayload(
  enrollmentTransactionId: EnrollmentTransactionId,
  reason?: string,
): string {
  return `faultline-device-enrollment-cancellation:${enrollmentTransactionId}:${JSON.stringify(reason?.trim() ?? "")}`;
}

const enrollmentTransitions: Record<EnrollmentTransactionState, readonly EnrollmentTransactionState[]> = {
  reserved: ["installing", "cancelled", "abandoned"],
  installing: ["verifying", "cancelled", "abandoned"],
  verifying: ["finalizing", "cancelled", "abandoned"],
  finalizing: ["completed"],
  completed: [],
  cancelled: [],
  abandoned: [],
};

export function canTransitionEnrollment(
  from: EnrollmentTransactionState,
  to: EnrollmentTransactionState,
): boolean {
  return enrollmentTransitions[from].includes(to);
}

export const DecommissionModeSchema = z.enum(["force", "drain"]);
export type DecommissionMode = z.infer<typeof DecommissionModeSchema>;

export const DecommissionStateSchema = z.enum([
  "requested",
  "draining",
  "ready_for_revocation",
  "cancelled",
  "revoked",
  "failed",
]);
export type DecommissionState = z.infer<typeof DecommissionStateSchema>;

export const DecommissionRequestSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  decommissionRequestId: DecommissionRequestIdSchema,
  organizationId: OrganizationIdSchema,
  deviceId: DeviceIdSchema,
  endpointId: AgentIdSchema.optional(),
  mode: DecommissionModeSchema,
  removeWorktrees: z.boolean().default(false),
  removeMetadata: z.boolean().default(true),
  state: DecommissionStateSchema,
  requestedBy: z.string().trim().min(1).max(240),
  requestedAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  progress: z.string().trim().max(2_000).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
}).strict();
export type DecommissionRequest = z.infer<typeof DecommissionRequestSchema>;

export const DecommissionCreateRequestSchema = z.object({
  endpointId: AgentIdSchema.optional(),
  mode: DecommissionModeSchema,
  removeWorktrees: z.boolean().default(false),
  removeMetadata: z.boolean().default(true),
}).strict();
export type DecommissionCreateRequest = z.infer<typeof DecommissionCreateRequestSchema>;

export const DeviceSelfDecommissionRequestSchema = z.object({
  organizationId: OrganizationIdSchema,
  deviceId: DeviceIdSchema,
  endpointId: AgentIdSchema.optional(),
  timestamp: z.string().datetime({ offset: true }),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,240}$/),
  removeWorktrees: z.boolean().default(false),
  removeMetadata: z.boolean().default(true),
  signature: z.string().regex(/^[A-Za-z0-9_-]{40,2000}$/),
}).strict();
export type DeviceSelfDecommissionRequest = z.infer<
  typeof DeviceSelfDecommissionRequestSchema
>;

export function deviceSelfDecommissionProof(
  input: Omit<DeviceSelfDecommissionRequest, "signature">,
): string {
  return [
    "faultline-device-self-decommission",
    input.organizationId,
    input.deviceId,
    input.endpointId ?? "device",
    input.timestamp,
    input.nonce,
    input.removeWorktrees ? "remove-worktrees" : "keep-worktrees",
    input.removeMetadata ? "remove-metadata" : "keep-metadata",
  ].join(":");
}

export const DecommissionAgentUpdateSchema = z.object({
  state: z.enum(["ready_for_revocation", "failed"]),
  progress: z.string().trim().max(2_000).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
}).strict().superRefine((value, context) => {
  if (value.state === "failed" && !value.failureDetail) {
    context.addIssue({ code: "custom", path: ["failureDetail"], message: "A failed decommission requires safe failure detail." });
  }
});
export type DecommissionAgentUpdate = z.infer<typeof DecommissionAgentUpdateSchema>;

export const DecommissionCleanupAuthorizationSchema = z.object({
  decommissionRequestId: DecommissionRequestIdSchema,
  authorized: z.literal(true),
  removeWorktrees: z.boolean(),
  removeMetadata: z.boolean(),
  revokedEndpointIds: z.array(AgentIdSchema).min(1).max(2),
}).strict();
export type DecommissionCleanupAuthorization = z.infer<typeof DecommissionCleanupAuthorizationSchema>;

const decommissionTransitions: Record<DecommissionState, readonly DecommissionState[]> = {
  requested: ["draining", "ready_for_revocation", "cancelled", "failed"],
  draining: ["ready_for_revocation", "cancelled", "failed"],
  ready_for_revocation: ["revoked", "failed"],
  cancelled: [],
  revoked: [],
  failed: [],
};

export function canTransitionDecommission(from: DecommissionState, to: DecommissionState): boolean {
  return decommissionTransitions[from].includes(to);
}

export const DeviceReleaseStateNameSchema = z.enum([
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
]);
export type DeviceReleaseStateName = z.infer<typeof DeviceReleaseStateNameSchema>;

export const DeviceReleaseComponentSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9.-]{0,79}$/),
  version: z.string().trim().min(1).max(120),
  relativePath: z.string().trim().min(1).max(1_024).refine(
    (value) => !value.startsWith("/") && !value.startsWith("\\")
      && !value.split(/[\\/]/).includes(".."),
    "Release component paths must be relative and cannot traverse parent directories.",
  ),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  installScope: z.enum(["user", "machine"]),
  roles: z.array(DeviceRoleSchema).max(2).default([]),
  executable: z.boolean().default(false),
}).passthrough();
export type DeviceReleaseComponent = z.infer<typeof DeviceReleaseComponentSchema>;

export const DeviceReleaseManifestSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  releaseId: DeviceReleaseIdSchema,
  version: z.string().trim().min(1).max(120),
  builtAt: z.string().datetime({ offset: true }),
  platform: z.enum(["windows", "macos", "linux"]),
  architecture: z.enum(["x64", "arm64"]),
  minimumBrokerContractVersion: z.number().int().positive(),
  maximumBrokerContractVersion: z.number().int().positive(),
  components: z.array(DeviceReleaseComponentSchema).min(1).max(100),
  lifecycleRunnerVersion: z.string().trim().min(1).max(120),
  rollback: z.object({
    compatibleFrom: z.array(z.string().trim().min(1).max(120)).max(100),
    minimumRetainedVersion: z.string().trim().min(1).max(120),
  }).passthrough(),
  signingKeyId: z.string().trim().min(1).max(160),
  signature: z.string().trim().min(40).max(2_000),
}).passthrough().superRefine((manifest, context) => {
  if (manifest.maximumBrokerContractVersion < manifest.minimumBrokerContractVersion) {
    context.addIssue({
      code: "custom",
      path: ["maximumBrokerContractVersion"],
      message: "Maximum broker contract version cannot precede the minimum.",
    });
  }
  const names = new Set<string>();
  const paths = new Set<string>();
  manifest.components.forEach((component, index) => {
    const scopedPath = `${component.installScope}:${component.relativePath}`;
    if (names.has(component.name)) {
      context.addIssue({ code: "custom", path: ["components", index, "name"], message: "Component names must be unique." });
    }
    if (paths.has(scopedPath)) {
      context.addIssue({ code: "custom", path: ["components", index, "relativePath"], message: "Component paths must be unique within an install scope." });
    }
    names.add(component.name);
    paths.add(scopedPath);
  });
});
export type DeviceReleaseManifest = z.infer<typeof DeviceReleaseManifestSchema>;

export function deviceReleaseManifestPayload(manifest: DeviceReleaseManifest): string {
  const { signature: _signature, ...payload } = DeviceReleaseManifestSchema.parse(manifest);
  if (payload.minimumBrokerContractVersion === 1) {
    return JSON.stringify(payload);
  }
  return canonicalJson(payload);
}

export const DeviceReleaseCatalogRecordSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  releaseId: DeviceReleaseIdSchema,
  version: z.string().trim().min(1).max(120),
  platform: z.enum(["windows", "macos", "linux"]),
  architecture: z.enum(["x64", "arm64"]),
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  artifact: z.object({
    filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,239}$/),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    signature: z.string().trim().min(40).max(2_000),
    signingKeyId: z.string().trim().min(1).max(160),
  }).strict(),
  updateArtifact: z.object({
    filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,239}$/),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    signature: z.string().trim().min(40).max(2_000),
    signingKeyId: z.string().trim().min(1).max(160),
  }).strict(),
  builtAt: z.string().datetime({ offset: true }),
}).strict();
export type DeviceReleaseCatalogRecord = z.infer<typeof DeviceReleaseCatalogRecordSchema>;

export const DeviceInstallerArtifactSchema = DeviceReleaseCatalogRecordSchema
  .omit({ artifact: true, updateArtifact: true })
  .extend({
    compatibleFrom: z.array(
      z.string().trim().min(1).max(120),
    ).max(1_000).default([]),
    filename: DeviceReleaseCatalogRecordSchema.shape.artifact.shape.filename,
    size: DeviceReleaseCatalogRecordSchema.shape.artifact.shape.size,
    sha256: DeviceReleaseCatalogRecordSchema.shape.artifact.shape.sha256,
    signingKeyId: DeviceReleaseCatalogRecordSchema.shape.artifact.shape.signingKeyId,
    downloadPath: z.string().startsWith("/releases/device/").max(1_024),
    updateFilename: DeviceReleaseCatalogRecordSchema.shape.updateArtifact.shape.filename,
    updateSize: DeviceReleaseCatalogRecordSchema.shape.updateArtifact.shape.size,
    updateSha256: DeviceReleaseCatalogRecordSchema.shape.updateArtifact.shape.sha256,
    updateSigningKeyId: DeviceReleaseCatalogRecordSchema.shape.updateArtifact.shape.signingKeyId,
    updateDownloadPath: z.string().startsWith("/releases/device-update/").max(1_024),
  })
  .strict();
export type DeviceInstallerArtifact = z.infer<typeof DeviceInstallerArtifactSchema>;

export const DeviceInstallerCatalogSchema = z.object({
  releases: z.array(DeviceInstallerArtifactSchema).max(1_000),
}).strict();
export type DeviceInstallerCatalog = z.infer<typeof DeviceInstallerCatalogSchema>;

export const DeviceReleaseStateSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  deviceId: DeviceIdSchema,
  organizationId: OrganizationIdSchema,
  desiredVersion: z.string().trim().min(1).max(120),
  currentVersion: z.string().trim().min(1).max(120),
  previousVersion: z.string().trim().min(1).max(120).optional(),
  stagedVersion: z.string().trim().min(1).max(120).optional(),
  platform: AgentPlatformSchema,
  manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  rolloutRing: z.enum(["canary", "stable"]),
  state: DeviceReleaseStateNameSchema,
  componentHealth: z.record(z.string().trim().min(1).max(160), z.enum(["unknown", "healthy", "unhealthy"])).default({}),
  updateAttempts: z.number().int().nonnegative().default(0),
  nextAttemptAt: z.string().datetime({ offset: true }).optional(),
  interventionRequired: z.boolean().default(false),
  requestedAt: z.string().datetime({ offset: true }),
  startedAt: z.string().datetime({ offset: true }).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  failureDetail: z.string().trim().max(2_000).optional(),
  rollbackDetail: z.string().trim().max(2_000).optional(),
}).passthrough();
export type DeviceReleaseState = z.infer<typeof DeviceReleaseStateSchema>;

export const LocalEndpointStatusSchema = z.object({
  role: DeviceRoleSchema,
  installed: z.boolean(),
  lifecycleState: DeviceLifecycleStateSchema,
  healthState: DeviceHealthStateSchema,
  readinessState: EndpointReadinessStateSchema,
  installedVersion: z.string().trim().min(1).max(120).optional(),
  owningUserLabel: z.string().trim().min(1).max(240).optional(),
  connectionState: z.enum(["offline", "connecting", "online", "degraded"]),
  capabilitySummary: z.array(z.object({
    id: z.string().trim().min(1).max(160),
    state: z.enum(["ready", "unavailable", "not_configured"]),
    detail: z.string().trim().max(500).optional(),
  }).strict()).max(200).default([]),
}).passthrough();
export type LocalEndpointStatus = z.infer<typeof LocalEndpointStatusSchema>;

export const LocalUpdateHistoryEntrySchema = z.object({
  fromVersion: z.string().trim().min(1).max(120),
  toVersion: z.string().trim().min(1).max(120),
  state: z.enum(["healthy", "rolled_back", "failed"]),
  completedAt: z.string().datetime({ offset: true }),
  detail: z.string().trim().min(1).max(1_000).optional(),
}).passthrough();
export type LocalUpdateHistoryEntry = z.infer<
  typeof LocalUpdateHistoryEntrySchema
>;

export const LocalDeviceStatusProjectionSchema = z.object({
  schemaVersion: z.literal(DEVICE_STATE_SCHEMA_VERSION).default(DEVICE_STATE_SCHEMA_VERSION),
  deviceId: DeviceIdSchema.optional(),
  hostname: z.string().trim().min(1).max(255),
  friendlyName: z.string().trim().min(1).max(255),
  platform: AgentPlatformSchema,
  enrollmentState: z.enum(["not_enrolled", "setup", "active", "identity_mismatch", "decommissioned"]),
  assuranceLevel: DeviceAssuranceLevelSchema.optional(),
  assuranceProvider: DeviceAssuranceProviderSchema.optional(),
  managerVersion: z.string().trim().min(1).max(120),
  desiredVersion: z.string().trim().min(1).max(120).optional(),
  previousVersion: z.string().trim().min(1).max(120).optional(),
  updateState: z.enum(["idle", "pending", "updating", "healthy", "failed", "rolled_back"]),
  updateHistory: z.array(LocalUpdateHistoryEntrySchema).max(20).optional(),
  endpoints: z.array(LocalEndpointStatusSchema).max(2),
  brokerOrigin: z.string().url(),
  brokerConnection: z.enum(["offline", "connecting", "online", "degraded"]),
  safeDetail: z.string().trim().max(1_000).optional(),
  updatedAt: z.string().datetime({ offset: true }),
}).passthrough();
export type LocalDeviceStatusProjection = z.infer<typeof LocalDeviceStatusProjectionSchema>;

export const LocalDiagnosticResultSchema = z.object({
  id: z.string().trim().min(1).max(160),
  state: z.enum(["pass", "warning", "fail"]),
  summary: z.string().trim().min(1).max(500),
  detail: z.string().trim().max(2_000).optional(),
  repairable: z.boolean().default(false),
}).strict();
export type LocalDiagnosticResult = z.infer<typeof LocalDiagnosticResultSchema>;

const releaseTransitions: Record<DeviceReleaseStateName, readonly DeviceReleaseStateName[]> = {
  current: ["pending"],
  pending: ["downloading", "failed"],
  downloading: ["staged", "failed"],
  staged: ["draining", "installing", "failed"],
  draining: ["installing", "failed"],
  installing: ["verifying", "rolling_back", "failed"],
  verifying: ["healthy", "rolling_back", "failed"],
  healthy: ["current"],
  rolling_back: ["rolled_back", "failed"],
  rolled_back: ["current", "pending"],
  failed: ["pending", "rolling_back"],
};

export function canTransitionDeviceRelease(
  from: DeviceReleaseStateName,
  to: DeviceReleaseStateName,
): boolean {
  return releaseTransitions[from].includes(to);
}
