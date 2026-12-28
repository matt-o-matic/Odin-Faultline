import { z } from "zod";
import {
  DeviceAssuranceLevelSchema,
  DeviceAssuranceProviderSchema,
  DeviceIdSchema,
  DeviceReleaseStateSchema,
  DecommissionRequestSchema,
  PairingKeySummarySchema,
  PublicEnrollmentTransactionSchema,
} from "./device.js";
import { AuditEventSchema } from "./fabric.js";

export const EnrollmentTransactionSummarySchema =
  PublicEnrollmentTransactionSchema.extend({
    createdAt: z.string().datetime({ offset: true }),
    existingDeviceId: DeviceIdSchema.optional(),
    completedDeviceId: DeviceIdSchema.optional(),
    hostname: z.string().trim().min(1).max(255),
    proposedFriendlyName: z.string().trim().min(1).max(255),
    platform: z.object({
      os: z.enum(["windows", "macos", "linux"]),
      architecture: z.string().trim().min(1).max(120),
      version: z.string().trim().min(1).max(240),
    }).strict(),
    installerVersion: z.string().trim().min(1).max(120),
    assuranceLevel: DeviceAssuranceLevelSchema,
    assuranceProvider: DeviceAssuranceProviderSchema,
  }).strict();
export type EnrollmentTransactionSummary = z.infer<
  typeof EnrollmentTransactionSummarySchema
>;

export const EnrollmentTransactionListSchema = z.object({
  items: z.array(EnrollmentTransactionSummarySchema).max(200),
}).strict();
export type EnrollmentTransactionList = z.infer<
  typeof EnrollmentTransactionListSchema
>;

export const DeviceLifecycleDetailSchema = z.object({
  deviceId: DeviceIdSchema,
  pairingKeys: z.array(PairingKeySummarySchema).max(100),
  enrollments: z.array(EnrollmentTransactionSummarySchema).max(100),
  releaseState: DeviceReleaseStateSchema.optional(),
  decommissions: z.array(DecommissionRequestSchema).max(100),
  audits: z.array(AuditEventSchema).max(100),
}).strict();
export type DeviceLifecycleDetail = z.infer<
  typeof DeviceLifecycleDetailSchema
>;
