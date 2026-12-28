import { z } from "zod";
import { AgentIdSchema } from "./fabric-core.js";
import { DeviceHardwareUpgradeOperationIdSchema } from "./device-hardware-upgrade.js";

export const DeviceHardwareUpgradeProgressSchema = z.object({
  operationId: DeviceHardwareUpgradeOperationIdSchema,
  phase: z.enum(["prepared", "hub-accepted", "records-updated", "waiting-endpoints", "complete", "failed"]),
  binding: z.enum(["software", "hardware", "pending"]),
  endpoints: z.array(z.object({
    endpointId: AgentIdSchema,
    role: z.enum(["developer", "intake"]),
    state: z.enum(["pending", "running", "succeeded", "failed"]),
    message: z.string().max(240).optional(),
  }).strict()).max(2),
  needsElevation: z.boolean(),
  detail: z.string().max(500),
}).strict();
export type DeviceHardwareUpgradeProgress = z.infer<typeof DeviceHardwareUpgradeProgressSchema>;
