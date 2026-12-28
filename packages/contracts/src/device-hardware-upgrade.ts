import { z } from "zod";
import { AgentIdSchema, OrganizationIdSchema } from "./fabric-core.js";
import { canonicalJson } from "./canonical-json.js";

const DeviceId = z.string().regex(/^dvc_[\w.-]+$/u).max(160);
export const DeviceHardwareUpgradeOperationIdSchema = z.string().regex(/^hwu_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
export const HardwareUpgradeBindingKeySchema = z.object({
  algorithm: z.literal("ES256"),
  publicJwk: z.object({
    kty: z.literal("EC"), crv: z.literal("P-256"),
    x: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
    y: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u),
    kid: z.string().trim().min(1).max(160).optional(),
  }).strict(),
}).strict();

const endpointIds = z.array(AgentIdSchema).min(1).max(2).refine(
  (ids) => ids.every((id, index) => index === 0 || ids[index - 1]! < id),
  "Endpoint IDs must be unique and sorted.",
);
const scope = {
  schemaVersion: z.literal(1), operationId: DeviceHardwareUpgradeOperationIdSchema,
  organizationId: OrganizationIdSchema, deviceId: DeviceId,
};
const freshProof = {
  timestamp: z.string().datetime({ offset: true }),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,240}$/u),
};
const signature = z.string().regex(/^[A-Za-z0-9_-]{64,512}$/u);
const intent = z.object({
  ...scope, ...freshProof,
  expectedBindingKey: HardwareUpgradeBindingKeySchema,
  newBindingKey: HardwareUpgradeBindingKeySchema,
  newKeyId: z.string().trim().min(1).max(160), endpointIds,
  assuranceEvidence: z.object({
    provider: z.literal("macos_secure_enclave"), hardwareBacked: z.literal(true), attested: z.literal(false),
  }).strict(),
  retryFailed: z.boolean().default(false),
}).strict();
export const DeviceHardwareUpgradeRequestSchema = intent.extend({ oldKeySignature: signature, newKeySignature: signature });
export type DeviceHardwareUpgradeRequest = z.infer<typeof DeviceHardwareUpgradeRequestSchema>;

export function deviceHardwareUpgradeProof(input: Omit<DeviceHardwareUpgradeRequest, "oldKeySignature" | "newKeySignature">): string {
  return `faultline:device-hardware-upgrade:v1\n${canonicalJson(intent.strip().parse(input))}`;
}

const statusIntent = z.object({ ...scope, ...freshProof }).strict();
export const DeviceHardwareUpgradeStatusRequestSchema = statusIntent.extend({ signature });
export type DeviceHardwareUpgradeStatusRequest = z.infer<typeof DeviceHardwareUpgradeStatusRequestSchema>;
export function deviceHardwareUpgradeStatusProof(input: Omit<DeviceHardwareUpgradeStatusRequest, "signature">): string {
  return `faultline:device-hardware-upgrade-status:v1\n${canonicalJson(statusIntent.strip().parse(input))}`;
}

const commandReference = z.object({ endpointId: AgentIdSchema, commandId: z.string().regex(/^cmd_[\w.-]+$/u).max(160) }).strict();
export const DeviceHardwareUpgradeRecordSchema = z.object({
  operationId: DeviceHardwareUpgradeOperationIdSchema,
  expectedBindingKey: HardwareUpgradeBindingKeySchema, newBindingKey: HardwareUpgradeBindingKeySchema,
  newKeyId: z.string().trim().min(1).max(160), endpointIds,
  acceptedAt: z.string().datetime({ offset: true }),
  endpointCommandIds: z.array(commandReference).min(1).max(2),
  acceptedProofs: z.array(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/u), expiresAt: z.string().datetime({ offset: true }) }).strict()).max(128),
}).strict();
export type DeviceHardwareUpgradeRecord = z.infer<typeof DeviceHardwareUpgradeRecordSchema>;

export const DeviceHardwareUpgradeResponseSchema = z.object({
  ...scope, acceptedAt: z.string().datetime({ offset: true }),
  bindingKey: HardwareUpgradeBindingKeySchema, newKeyId: z.string().trim().min(1).max(160),
  endpointCommandIds: z.array(commandReference).min(1).max(2),
  endpoints: z.array(commandReference.extend({
    state: z.enum(["pending", "running", "succeeded", "failed"]), message: z.string().max(240),
  })).min(1).max(2),
}).strict();
export type DeviceHardwareUpgradeResponse = z.infer<typeof DeviceHardwareUpgradeResponseSchema>;

export const DeviceHardwareUpgradeFailureSchema = z.object({
  code: z.enum(["endpoints_need_update", "identity_conflict", "expired_proof", "operation_not_found", "invalid_proof", "rejected"]),
  error: z.string().min(1).max(240),
}).strict();
export type DeviceHardwareUpgradeFailure = z.infer<typeof DeviceHardwareUpgradeFailureSchema>;
