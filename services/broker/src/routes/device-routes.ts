import { randomUUID } from "node:crypto";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  DeviceEnrollmentBeginRequestSchema,
  DeviceEnrollmentCancelRequestSchema,
  DeviceEnrollmentBindingCancelRequestSchema,
  DeviceEnrollmentFinalizeRequestSchema,
  DeviceEnrollmentProofRequestSchema,
  DeviceEnrollmentRenewRequestSchema,
  DeviceRenameRequestSchema,
  DeviceSelfDecommissionRequestSchema,
  DecommissionAgentUpdateSchema,
  EnrollmentStepNameSchema,
  EnrollmentStepUpdateSchema,
  PairingKeyCreateRequestSchema,
  PublicEnrollmentTransactionSchema,
  type EnrollmentTransactionRecord,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import { firstHeader } from "./route-utils.js";
import { registerDeviceHardwareUpgradeRoutes } from "./device-hardware-upgrade-routes.js";

export function registerDeviceRoutes(context: BrokerRouteContext): void {
  registerDeviceHardwareUpgradeRoutes(context);
  const {
    app,
    store,
    requirePortalPermission,
    requirePortalMutation,
    portalAuthor,
    portalOrganization,
    requestCorrelation,
    safeError,
    broadcast,
    activeAgentSockets,
    authenticatedAgent,
  } = context;

  app.get("/api/devices", { preHandler: requirePortalPermission("devices:view") }, async (request) =>
    store.listDevices(portalOrganization(request)));

  app.get<{ Params: { id: string } }>(
    "/api/devices/:id",
    { preHandler: requirePortalPermission("devices:view") },
    async (request, reply) => {
      const device = await store.getDevice(portalOrganization(request), request.params.id);
      return device ?? reply.code(404).send({ error: "Device not found" });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/devices/:id/lifecycle",
    { preHandler: requirePortalPermission("devices:view") },
    async (request, reply) => {
      const detail = await store.getDeviceLifecycle(
        portalOrganization(request),
        request.params.id,
      );
      return detail
        ?? reply.code(404).send({ error: "Device not found" });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/devices/:id",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      const parsed = DeviceRenameRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid friendly name", issues: parsed.error.issues });
      const device = await store.renameDevice(
        portalOrganization(request),
        request.params.id,
        parsed.data.friendlyName,
        portalAuthor(request),
      );
      if (!device) return reply.code(404).send({ error: "Device not found" });
      broadcast("device.updated", device);
      return device;
    },
  );

  app.get("/api/pairing-keys", { preHandler: requirePortalPermission("devices:manage") }, async (request) =>
    store.listPairingKeys(portalOrganization(request)));

  app.get(
    "/api/enrollment-transactions",
    { preHandler: requirePortalPermission("devices:manage") },
    async (request) =>
      store.listEnrollmentTransactions(portalOrganization(request)),
  );

  app.post(
    "/api/pairing-keys",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      const parsed = PairingKeyCreateRequestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid pairing-key request", issues: parsed.error.issues });
      try {
        const result = await store.createPairingKey(portalOrganization(request), parsed.data, portalAuthor(request));
        broadcast("pairing-key.created", { pairingKeyId: result.pairingKeyId, roles: result.roles, expiresAt: result.expiresAt });
        return reply.code(201).send(result);
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Pairing key could not be created") });
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/pairing-keys/:id",
    { preHandler: requirePortalPermission("devices:manage") },
    async (request, reply) => {
      try {
        const result = await store.revealPairingKey(
          portalOrganization(request),
          request.params.id,
          portalAuthor(request),
        );
        return result ?? reply.code(404).send({ error: "Pairing key not found" });
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Pairing key cannot be displayed") });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/pairing-keys/:id/revoke",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      try {
        const result = await store.revokePairingKey(
          portalOrganization(request),
          request.params.id,
          portalAuthor(request),
        );
        if (!result) return reply.code(404).send({ error: "Pairing key not found" });
        broadcast("pairing-key.updated", result);
        return result;
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Pairing key cannot be revoked") });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/enrollment-transactions/:id/release",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      const body = (request.body ?? {}) as { reason?: unknown };
      const reason = typeof body.reason === "string" ? body.reason.slice(0, 1_000) : undefined;
      try {
        const transaction = await store.releaseEnrollmentReservation(
          portalOrganization(request),
          request.params.id,
          portalAuthor(request),
          reason,
        );
        if (!transaction) return reply.code(404).send({ error: "Enrollment transaction not found" });
        broadcast("device-enrollment.cancelled", publicEnrollment(transaction));
        return publicEnrollment(transaction);
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Enrollment reservation cannot be released") });
      }
    },
  );

  app.post("/api/device-enrollment/begin", async (request, reply) => {
    const parsed = DeviceEnrollmentBeginRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid enrollment request", issues: parsed.error.issues });
    try {
      return reply.code(201).send(await store.beginEnrollment(parsed.data));
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Enrollment could not begin") });
    }
  });

  app.post<{ Params: { id: string } }>("/api/device-enrollment/:id/prove", async (request, reply) => {
    const parsed = DeviceEnrollmentProofRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid binding proof", issues: parsed.error.issues });
    try {
      return await store.proveEnrollment(request.params.id, parsed.data);
    } catch (error) {
      return reply.code(401).send({ error: safeError(error, "Enrollment proof failed") });
    }
  });

  app.post<{ Params: { id: string } }>("/api/device-enrollment/:id/renew", async (request, reply) => {
    const token = setupBearer(request.headers.authorization);
    if (!token) return reply.code(401).send({ error: "A setup-scoped bearer token is required" });
    const parsed = DeviceEnrollmentRenewRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid renewal proof", issues: parsed.error.issues });
    try {
      return await store.renewEnrollment(request.params.id, token, parsed.data);
    } catch (error) {
      return reply.code(401).send({ error: safeError(error, "Setup lease could not be renewed") });
    }
  });

  app.put<{ Params: { id: string; step: string } }>("/api/device-enrollment/:id/steps/:step", async (request, reply) => {
    const token = setupBearer(request.headers.authorization);
    if (!token) return reply.code(401).send({ error: "A setup-scoped bearer token is required" });
    const step = EnrollmentStepNameSchema.safeParse(request.params.step);
    const update = EnrollmentStepUpdateSchema.safeParse(request.body);
    if (!step.success || !update.success) return reply.code(400).send({ error: "Invalid enrollment step result" });
    try {
      return publicEnrollment(await store.updateEnrollmentStep(request.params.id, token, step.data, update.data));
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Enrollment step could not be recorded") });
    }
  });

  app.post<{ Params: { id: string } }>("/api/device-enrollment/:id/finalize", async (request, reply) => {
    const token = setupBearer(request.headers.authorization);
    if (!token) return reply.code(401).send({ error: "A setup-scoped bearer token is required" });
    const parsed = DeviceEnrollmentFinalizeRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid enrollment finalization", issues: parsed.error.issues });
    try {
      const result = await store.finalizeEnrollment(request.params.id, token, parsed.data);
      broadcast("device.enrolled", result.device, result.device.organizationId);
      return reply.code(201).send(result);
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Enrollment could not be finalized") });
    }
  });

  app.post<{ Params: { id: string } }>("/api/device-enrollment/:id/cancel", async (request, reply) => {
    const token = setupBearer(request.headers.authorization);
    if (!token) return reply.code(401).send({ error: "A setup-scoped bearer token is required" });
    const parsed = DeviceEnrollmentCancelRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid cancellation request", issues: parsed.error.issues });
    try {
      return publicEnrollment(await store.cancelEnrollment(request.params.id, token, parsed.data));
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Enrollment could not be cancelled") });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/device-enrollment/:id/binding-cancel",
    async (request, reply) => {
      const parsed = DeviceEnrollmentBindingCancelRequestSchema.safeParse(
        request.body ?? {},
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid binding cancellation request",
          issues: parsed.error.issues,
        });
      }
      try {
        const transaction = await store.cancelEnrollmentWithBinding(
          request.params.id,
          parsed.data,
        );
        broadcast(
          "device-enrollment.cancelled",
          publicEnrollment(transaction),
        );
        return publicEnrollment(transaction);
      } catch (error) {
        return reply.code(409).send({
          error: safeError(error, "Enrollment could not be cancelled"),
        });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/devices/:id/decommission",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      try {
        const organizationId = portalOrganization(request);
        const { decommission, command } = await queueDeviceDecommission(
          context,
          organizationId,
          request.params.id,
          request.body,
          portalAuthor(request),
          requestCorrelation(request),
          firstHeader(request.headers["idempotency-key"]),
        );
        broadcast("device.decommission.requested", { decommission, command });
        return reply.code(202).send({ decommission, command });
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Device decommission could not be requested") });
      }
    },
  );

  app.post("/api/device-self-decommission", async (request, reply) => {
    const parsed = DeviceSelfDecommissionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Invalid local Device decommission request",
        issues: parsed.error.issues,
      });
    }
    try {
      const authorized = await store.authorizeSelfDecommission(parsed.data);
      const actor = `device:${authorized.deviceId}`;
      const { decommission, command } = await queueDeviceDecommission(
        context,
        authorized.organizationId,
        authorized.deviceId,
        {
          endpointId: authorized.endpointId,
          mode: "force",
          removeWorktrees: authorized.removeWorktrees,
          removeMetadata: authorized.removeMetadata,
        },
        actor,
        requestCorrelation(request),
        `local-${authorized.nonce}`,
      );
      broadcast(
        "device.decommission.requested",
        { decommission, command },
        authorized.organizationId,
      );
      return reply.code(202).send({ decommission, command });
    } catch (error) {
      return reply.code(409).send({
        error: safeError(
          error,
          "Local Device decommission could not be requested",
        ),
      });
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/decommission/:id/cancel",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      try {
        const organizationId = portalOrganization(request);
        const decommission = await store.cancelDecommission(organizationId, request.params.id, portalAuthor(request));
        if (!decommission) return reply.code(404).send({ error: "Decommission request not found" });
        const device = await store.getDevice(organizationId, decommission.deviceId);
        const coordinatorEndpointId = decommission.endpointId
          ?? device?.endpoints.find((endpoint) => endpoint.role === "intake")?.endpointId
          ?? device?.endpoints.find((endpoint) => endpoint.role === "developer")?.endpointId;
        if (!coordinatorEndpointId) {
          throw new Error("Device has no endpoint available to coordinate cancellation.");
        }
        const command = await store.createCommand(CommandEnvelopeSchema.parse({
          schemaVersion: CONTRACT_VERSION,
          commandId: `cmd_${randomUUID()}`,
          organizationId,
          target: {
            kind: "device",
            deviceId: decommission.deviceId,
            endpointId: coordinatorEndpointId,
          },
          type: "device.decommission.cancel",
          payload: {
            type: "device.decommission.cancel",
            data: { decommissionRequestId: decommission.decommissionRequestId },
          },
          requestedBy: portalAuthor(request),
          requestedAt: new Date().toISOString(),
          idempotencyKey: firstHeader(request.headers["idempotency-key"]),
          correlationId: requestCorrelation(request),
          traceId: requestCorrelation(request),
          approvalIds: [],
        }));
        broadcast("device.decommission.cancelled", { decommission, command });
        return { decommission, command };
      } catch (error) {
        return reply.code(409).send({ error: safeError(error, "Device decommission cannot be cancelled") });
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/devices/:id/force-remove",
    { preHandler: requirePortalMutation("devices:manage") },
    async (request, reply) => {
      const organizationId = portalOrganization(request);
      const before = await store.getDevice(organizationId, request.params.id);
      if (!before) return reply.code(404).send({ error: "Device not found" });
      const removed = await store.forceRemoveDevice(organizationId, request.params.id, portalAuthor(request));
      for (const endpoint of before.endpoints) {
        for (const socket of activeAgentSockets.get(
          `${organizationId}:${endpoint.endpointId}`,
        )?.values() ?? []) {
          socket.close(1008, "Device access revoked");
        }
      }
      broadcast("device.revoked", removed);
      return removed;
    },
  );

  app.post<{ Params: { id: string } }>("/api/decommission/:id/status", async (request, reply) => {
    const agent = await authenticatedAgent(request);
    if (!agent) return reply.code(401).send({ error: "A valid endpoint access token is required" });
    const parsed = DecommissionAgentUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid decommission status", issues: parsed.error.issues });
    try {
      const result = await store.reportDecommission(agent, request.params.id, parsed.data);
      if (!result) return reply.code(404).send({ error: "Decommission request not found" });
      if ("authorized" in result) {
        for (const endpointId of result.revokedEndpointIds) {
          for (const socket of activeAgentSockets.get(
            `${agent.organizationId}:${endpointId}`,
          )?.values() ?? []) {
            socket.close(1008, "Endpoint decommissioned");
          }
        }
      }
      broadcast("device.decommission.updated", result, agent.organizationId);
      return result;
    } catch (error) {
      return reply.code(409).send({ error: safeError(error, "Decommission status could not be applied") });
    }
  });
}

function setupBearer(value: string | string[] | undefined): string | undefined {
  const authorization = firstHeader(value);
  const match = authorization?.match(/^Bearer (setup_[A-Za-z0-9_-]+)$/);
  return match?.[1];
}

function publicEnrollment(transaction: EnrollmentTransactionRecord) {
  return PublicEnrollmentTransactionSchema.parse(transaction);
}

async function queueDeviceDecommission(
  context: BrokerRouteContext,
  organizationId: string,
  deviceId: string,
  input: unknown,
  actor: string,
  correlationId: string,
  idempotencyKey?: string,
) {
  const decommission = await context.store.createDecommission(
    organizationId,
    deviceId,
    input,
    actor,
  );
  const device = await context.store.getDevice(organizationId, deviceId);
  const coordinatorEndpointId = decommission.endpointId
    ?? device?.endpoints.find((endpoint) => endpoint.role === "intake")
      ?.endpointId
    ?? device?.endpoints.find((endpoint) => endpoint.role === "developer")
      ?.endpointId;
  if (!coordinatorEndpointId) {
    throw new Error("Device has no endpoint available to coordinate removal.");
  }
  const command = await context.store.createCommand(CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_${randomUUID()}`,
    organizationId,
    target: {
      kind: "device",
      deviceId,
      endpointId: coordinatorEndpointId,
    },
    type: "device.decommission",
    payload: {
      type: "device.decommission",
      data: {
        decommissionRequestId: decommission.decommissionRequestId,
        endpointId: decommission.endpointId,
        mode: decommission.mode,
        removeWorktrees: decommission.removeWorktrees,
        removeMetadata: decommission.removeMetadata,
      },
    },
    requestedBy: actor,
    requestedAt: new Date().toISOString(),
    idempotencyKey,
    correlationId,
    traceId: correlationId,
    approvalIds: [],
  }));
  return { decommission, command };
}
