import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import {
  CONTRACT_VERSION, CommandEnvelopeSchema, DeviceHardwareUpgradeRecordSchema,
  DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeResponseSchema, DeviceHardwareUpgradeStatusRequestSchema,
  canonicalJson, deviceHardwareUpgradeProof, deviceHardwareUpgradeStatusProof,
  type DeviceHardwareUpgradeRequest, type DeviceHardwareUpgradeResponse, type DeviceHardwareUpgradeStatusRequest,
  type DeviceRecord,
  type CommandRecord,
  type DeviceHardwareUpgradeFailure,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { appendAudit, type BrokerData } from "./store-data.js";
import { appendCommandRecords } from "./store-control.js";

const failedStates = new Set(["failed", "rejected", "cancelled", "expired", "dead-letter"]);
const proofWindowMs = 5 * 60_000;

export class DeviceHardwareUpgradeError extends Error {
  constructor(readonly code: DeviceHardwareUpgradeFailure["code"], message: string) { super(message); }
}

export class DeviceHardwareUpgradeStore {
  constructor(private readonly context: StoreContext) {}

  async upgradeDeviceHardware(input: DeviceHardwareUpgradeRequest): Promise<DeviceHardwareUpgradeResponse> {
    const request = DeviceHardwareUpgradeRequestSchema.parse(input);
    assertFresh(request.timestamp);
    const proof = deviceHardwareUpgradeProof(request);
    if (!validSignature(request.expectedBindingKey, proof, request.oldKeySignature)
      || !validSignature(request.newBindingKey, proof, request.newKeySignature)) {
      throw new DeviceHardwareUpgradeError("invalid_proof", "The old and new Device binding keys must both prove possession.");
    }
    const result = await this.context.mutate((data) => {
      const device = activeDevice(data, request.organizationId, request.deviceId);
      const activeEndpoints = data.deviceEndpoints.filter((endpoint) => endpoint.organizationId === request.organizationId
        && endpoint.deviceId === request.deviceId && endpoint.lifecycleState === "active");
      const actualIds = activeEndpoints.map((endpoint) => endpoint.endpointId).sort();
      if (canonicalJson(actualIds) !== canonicalJson(request.endpointIds)
        || canonicalJson([...device.endpointIds].sort()) !== canonicalJson(actualIds)) {
        throw new DeviceHardwareUpgradeError("identity_conflict", "The Device's active endpoints changed. Refresh local installation state before upgrading.");
      }
      for (const endpoint of activeEndpoints) {
        const agent = data.agents.find((candidate) => candidate.id === endpoint.endpointId
          && candidate.organizationId === request.organizationId && candidate.deviceId === request.deviceId);
        if (!agent || agent.status !== "active" || !agent.capabilities.some((capability) => capability.id === "agent.identity.hardware" && capability.version >= 1)) {
          throw new DeviceHardwareUpgradeError("endpoints_need_update", "Update every active Device endpoint before enabling hardware protection.");
        }
      }
      const previous = device.hardwareUpgrade;
      if (previous) {
        if (previous.operationId !== request.operationId || previous.newKeyId !== request.newKeyId
          || canonicalJson(previous.expectedBindingKey) !== canonicalJson(request.expectedBindingKey)
          || canonicalJson(previous.newBindingKey) !== canonicalJson(request.newBindingKey)
          || canonicalJson(previous.endpointIds) !== canonicalJson(request.endpointIds)
          || canonicalJson(device.bindingKey) !== canonicalJson(previous.newBindingKey)) {
          throw new DeviceHardwareUpgradeError("identity_conflict", "This Device has a different hardware-upgrade operation or binding key.");
        }
      } else if (canonicalJson(device.bindingKey) !== canonicalJson(request.expectedBindingKey)
        || (request.expectedBindingKey.publicJwk.x === request.newBindingKey.publicJwk.x
          && request.expectedBindingKey.publicJwk.y === request.newBindingKey.publicJwk.y)
        || device.assuranceLevel !== "reduced") {
        throw new DeviceHardwareUpgradeError("identity_conflict", "The expected reduced-assurance Device binding no longer matches.");
      }
      const now = new Date().toISOString();
      const hash = createHash("sha256").update(proof).digest("hex");
      const acceptedProofs = (previous?.acceptedProofs ?? []).filter((entry) => entry.expiresAt >= now);
      const replayed = acceptedProofs.some((entry) => entry.hash === hash);
      if (previous && replayed) return { response: progress(data, device), targets: [] };
      if (acceptedProofs.length >= 128) throw new DeviceHardwareUpgradeError("rejected", "Too many hardware-upgrade requests. Wait before retrying.");
      acceptedProofs.push({ hash, expiresAt: new Date(Date.parse(request.timestamp) + proofWindowMs).toISOString() });
      const replacements = request.endpointIds.filter((endpointId) => {
        if (!previous) return true;
        const reference = previous.endpointCommandIds.find((entry) => entry.endpointId === endpointId)!;
        const command = data.commands.find((entry) => entry.organizationId === request.organizationId && entry.envelope.commandId === reference.commandId);
        return request.retryFailed && (!command || failedStates.has(command.state)
          || (command.state === "succeeded" && !hardwareConfirmed(command, request.deviceId, request.operationId)));
      });
      const envelopes = replacements.map((endpointId) => CommandEnvelopeSchema.parse({
        schemaVersion: CONTRACT_VERSION, organizationId: request.organizationId,
        commandId: `cmd_${randomUUID()}`, target: { kind: "agent", agentId: endpointId },
        type: "agent.identity.hardware.enable",
        payload: { type: "agent.identity.hardware.enable", data: { deviceId: request.deviceId, operationId: request.operationId } },
        requestedBy: `device:${request.deviceId}`, requestedAt: now,
        idempotencyKey: `hardware:${hash}:${endpointId}`, correlationId: request.operationId,
        traceId: request.operationId, approvalIds: [],
      }));
      const commands = appendCommandRecords(data, envelopes, this.context.tenantLimits, { deviceHardwareUpgrade: true });
      const endpointCommandIds = request.endpointIds.map((endpointId) => ({
        endpointId,
        commandId: commands.find((command) => command.envelope.target.kind === "agent" && command.envelope.target.agentId === endpointId)?.envelope.commandId
          ?? previous!.endpointCommandIds.find((entry) => entry.endpointId === endpointId)!.commandId,
      }));
      device.hardwareUpgrade = DeviceHardwareUpgradeRecordSchema.parse({
        operationId: request.operationId, expectedBindingKey: request.expectedBindingKey, newBindingKey: request.newBindingKey,
        newKeyId: request.newKeyId, endpointIds: request.endpointIds, acceptedAt: previous?.acceptedAt ?? now,
        endpointCommandIds, acceptedProofs,
      });
      device.bindingKey = request.newBindingKey;
      device.assuranceLevel = "hardware_bound";
      device.assuranceProvider = "macos_secure_enclave";
      device.assuranceEvidence = request.assuranceEvidence;
      if (!previous || commands.length) appendAudit(data, {
        organizationId: request.organizationId, actor: `device:${request.deviceId}`,
        action: previous ? "device.hardware-upgrade.retry" : "device.hardware-upgrade.accept",
        targetType: "device", targetId: request.deviceId, outcome: "succeeded", correlationId: request.operationId,
      });
      return { response: progress(data, device), targets: commands.map((command) => command.envelope.target) };
    }, {
      organizationId: request.organizationId,
      collections: ["devices", "deviceEndpoints", "agents", "commands", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "devices", ids: [request.deviceId] }, { collection: "deviceEndpoints" }, { collection: "agents" }, { collection: "commands" }],
    });
    for (const target of result.targets) this.context.notifyCommandAvailable({ organizationId: request.organizationId, target });
    return result.response;
  }

  async deviceHardwareUpgradeStatus(input: DeviceHardwareUpgradeStatusRequest): Promise<DeviceHardwareUpgradeResponse> {
    const request = DeviceHardwareUpgradeStatusRequestSchema.parse(input);
    assertFresh(request.timestamp);
    // Devices poll this while an upgrade runs; read the one Device and its endpoint commands, not every command in the tenant.
    const data = await this.context.read({ organizationId: request.organizationId, collections: ["devices"], ids: { devices: [request.deviceId] } });
    const device = activeDevice(data, request.organizationId, request.deviceId);
    const operation = device.hardwareUpgrade;
    if (!operation || operation.operationId !== request.operationId) throw new DeviceHardwareUpgradeError("operation_not_found", "The Device hardware-upgrade operation was not found.");
    if (canonicalJson(device.bindingKey) !== canonicalJson(operation.newBindingKey)) {
      throw new DeviceHardwareUpgradeError("identity_conflict", "The Device binding changed after this hardware-upgrade operation.");
    }
    const proof = deviceHardwareUpgradeStatusProof(request);
    if (!validSignature(device.bindingKey!, proof, request.signature)
      && !validSignature(operation.expectedBindingKey, proof, request.signature)) {
      throw new DeviceHardwareUpgradeError("invalid_proof", "The Device binding key did not prove possession.");
    }
    const { commands } = await this.context.read({ organizationId: request.organizationId, collections: ["commands"],
      ids: { commands: operation.endpointCommandIds.map((reference) => reference.commandId) } });
    return progress({ ...data, commands }, device);
  }
}

function activeDevice(data: BrokerData, organizationId: string, deviceId: string): DeviceRecord {
  const device = data.devices.find((entry) => entry.deviceId === deviceId && entry.organizationId === organizationId);
  if (!device || device.lifecycleState !== "active" || device.identityState !== "bound"
    || device.platform.os !== "macos" || !device.bindingKey || !device.machineCommitment) {
    throw new DeviceHardwareUpgradeError("identity_conflict", "An active, bound macOS Device is required.");
  }
  return device;
}

function assertFresh(timestamp: string): void {
  if (Math.abs(Date.now() - Date.parse(timestamp)) > proofWindowMs) throw new DeviceHardwareUpgradeError("expired_proof", "The Device hardware-upgrade proof expired. Sign a fresh request.");
}

function validSignature(key: DeviceHardwareUpgradeRequest["expectedBindingKey"], proof: string, signature: string): boolean {
  try {
    return verify("sha256", Buffer.from(proof), createPublicKey({ key: key.publicJwk, format: "jwk" }), Buffer.from(signature, "base64url"));
  } catch { return false; }
}

function progress(data: BrokerData, device: DeviceRecord): DeviceHardwareUpgradeResponse {
  const operation = device.hardwareUpgrade!;
  return DeviceHardwareUpgradeResponseSchema.parse({
    schemaVersion: 1, operationId: operation.operationId, organizationId: device.organizationId, deviceId: device.deviceId,
    acceptedAt: operation.acceptedAt, bindingKey: device.bindingKey, newKeyId: operation.newKeyId,
    endpointCommandIds: operation.endpointCommandIds,
    endpoints: operation.endpointCommandIds.map((reference) => {
      const command = data.commands.find((entry) => entry.organizationId === device.organizationId && entry.envelope.commandId === reference.commandId);
      const confirmed = hardwareConfirmed(command, device.deviceId, operation.operationId);
      const state = !command || failedStates.has(command.state) || (command.state === "succeeded" && !confirmed) ? "failed"
        : command.state === "succeeded" ? "succeeded" : command.state === "running" ? "running" : "pending";
      const message = state === "failed" ? "Endpoint hardware protection needs attention. Resume to retry."
        : state === "succeeded" ? "Endpoint hardware protection enabled."
        : state === "running" ? "Enabling endpoint hardware protection." : "Waiting for the endpoint.";
      return { ...reference, state, message };
    }),
  });
}

function hardwareConfirmed(command: CommandRecord | undefined, deviceId: string, operationId: string): boolean {
  return command?.result?.operationId === operationId && command.result.deviceId === deviceId
    && command.result.provider === "macos_secure_enclave" && command.result.hardwareBacked === true;
}
