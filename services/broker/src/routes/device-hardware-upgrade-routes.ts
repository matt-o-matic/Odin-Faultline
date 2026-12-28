import { DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeStatusRequestSchema, type DeviceHardwareUpgradeFailure } from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { DeviceHardwareUpgradeError } from "../store-device-hardware-upgrade.js";

export function registerDeviceHardwareUpgradeRoutes({ app, store, broadcast }: BrokerRouteContext): void {
  app.post("/api/device-hardware-upgrades", async (request, reply) => {
    const parsed = DeviceHardwareUpgradeRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "rejected", error: "Invalid Device hardware-upgrade request." });
    try {
      const result = await store.upgradeDeviceHardware(parsed.data);
      broadcast("device.updated", { deviceId: result.deviceId, operationId: result.operationId }, result.organizationId);
      return reply.code(202).send(result);
    } catch (error) {
      return reply.code(409).send(failure(error, "Device hardware protection could not be enabled."));
    }
  });

  app.post("/api/device-hardware-upgrades/status", async (request, reply) => {
    const parsed = DeviceHardwareUpgradeStatusRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ code: "rejected", error: "Invalid Device hardware-upgrade status request." });
    try {
      return await store.deviceHardwareUpgradeStatus(parsed.data);
    } catch (error) {
      return reply.code(409).send(failure(error, "Device hardware-upgrade status is unavailable."));
    }
  });
}

function failure(error: unknown, fallback: string): DeviceHardwareUpgradeFailure {
  return error instanceof DeviceHardwareUpgradeError ? { code: error.code, error: error.message } : { code: "rejected", error: fallback };
}
