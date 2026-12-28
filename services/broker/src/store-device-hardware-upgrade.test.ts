import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID, DeviceHardwareUpgradeRequestSchema, DeviceHardwareUpgradeResponseSchema,
  deviceEnrollmentFinalizationPayload, deviceEnrollmentProofPayload, deviceHardwareUpgradeProof, deviceHardwareUpgradeStatusProof,
  type DeviceBindingPublicKey, type DeviceHardwareUpgradeRequest, type DeviceHardwareUpgradeStatusRequest,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import type { BrokerData } from "./store-data.js";
import { registerDeviceHardwareUpgradeRoutes } from "./routes/device-hardware-upgrade-routes.js";
import type { BrokerRouteContext } from "./routes/route-context.js";

const directories: string[] = [];
const applications: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("signed Device hardware upgrade", () => {
  it("preserves enrolled identity and endpoint keys while atomically queueing endpoint-owned upgrades", async () => {
    const value = await enrolledDevice();
    const before = (await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId))!;
    const result = await value.store.upgradeDeviceHardware(value.request());
    expect(DeviceHardwareUpgradeResponseSchema.safeParse(result).success).toBe(true);
    expect(result.endpoints.map((entry) => entry.state)).toEqual(["pending", "pending"]);
    const after = (await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId))!;
    expect(after).toMatchObject({
      deviceId: before.deviceId, organizationId: before.organizationId, endpointIds: before.endpointIds,
      machineCommitment: before.machineCommitment, hostname: before.hostname, enrolledAt: before.enrolledAt,
      assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave",
      assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false },
      bindingKey: value.intent.newBindingKey,
      hardwareUpgrade: { operationId: value.intent.operationId, expectedBindingKey: value.intent.expectedBindingKey },
    });
    expect(after.endpoints).toEqual(before.endpoints);
    const commands = await value.store.listCommands(DEFAULT_ORGANIZATION_ID);
    expect(commands).toHaveLength(2);
    expect(commands.map((entry) => entry.envelope.type)).toEqual(["agent.identity.hardware.enable", "agent.identity.hardware.enable"]);
    expect(commands.map((entry) => entry.envelope.target)).toEqual(value.intent.endpointIds.map((agentId) => ({ kind: "agent", agentId })));
    expect(commands.every((entry) => entry.envelope.payload.type === "agent.identity.hardware.enable"
      && entry.envelope.payload.data.operationId === value.intent.operationId && entry.envelope.payload.data.deviceId === value.deviceId)).toBe(true);
    expect(JSON.stringify(after.hardwareUpgrade)).not.toContain("Signature");
    expect(JSON.stringify(after.hardwareUpgrade)).not.toContain('"d"');
  });

  it("verifies proofs on idempotent retries and rejects other operations or replacement keys", async () => {
    const value = await enrolledDevice();
    const request = value.request();
    const first = await value.store.upgradeDeviceHardware(request);
    expect(await value.store.upgradeDeviceHardware(request)).toEqual(first);
    expect(await value.store.upgradeDeviceHardware(value.request())).toEqual(first);
    await expect(value.store.upgradeDeviceHardware({ ...request, oldKeySignature: "A".repeat(96) })).rejects.toThrow("prove possession");
    await expect(value.store.upgradeDeviceHardware(value.request({ operationId: `hwu_${randomUUID()}` }))).rejects.toThrow("different hardware-upgrade operation");
    await expect(value.store.upgradeDeviceHardware(value.request({ newKeyId: "another-handle" }))).rejects.toThrow("different hardware-upgrade operation");
    expect(await value.store.listCommands(DEFAULT_ORGANIZATION_ID)).toHaveLength(2);
  });

  it("rejects foreign tenants, stale proofs, changed endpoint sets and mismatched old bindings without mutation", async () => {
    const value = await enrolledDevice();
    const before = await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId);
    await expect(value.store.upgradeDeviceHardware(value.request({ organizationId: "org_other" }))).rejects.toThrow("active, bound macOS");
    await expect(value.store.upgradeDeviceHardware(value.request({ timestamp: new Date(Date.now() - 301_000).toISOString() }))).rejects.toThrow("expired");
    await expect(value.store.upgradeDeviceHardware(value.request({ endpointIds: [value.intent.endpointIds[0]!] }))).rejects.toThrow("active endpoints changed");
    const stranger = keyPair();
    await expect(value.store.upgradeDeviceHardware(value.request({ expectedBindingKey: publicKey(stranger.publicKey) }, stranger.privateKey))).rejects.toThrow("binding no longer matches");
    expect(await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId)).toEqual(before);
    expect(await value.store.listCommands(DEFAULT_ORGANIZATION_ID)).toEqual([]);
  });

  it("rejects private material, unsorted endpoints and claims of remote attestation", async () => {
    const value = await enrolledDevice();
    const request = value.request();
    expect(DeviceHardwareUpgradeRequestSchema.safeParse({ ...request, newBindingKey: {
      ...request.newBindingKey, publicJwk: { ...request.newBindingKey.publicJwk, d: "private-material" },
    } }).success).toBe(false);
    expect(DeviceHardwareUpgradeRequestSchema.safeParse({ ...request, endpointIds: [...request.endpointIds].reverse() }).success).toBe(false);
    expect(DeviceHardwareUpgradeRequestSchema.safeParse({ ...request, assuranceEvidence: { ...request.assuranceEvidence, attested: true } }).success).toBe(false);
    expect(DeviceHardwareUpgradeRequestSchema.safeParse({ ...request, command: "arbitrary" }).success).toBe(false);
  });

  it("requires active macOS enrollment, updated endpoints, and a different public key", async () => {
    const value = await enrolledDevice();
    const sameKey = value.request({ newBindingKey: {
      ...value.intent.expectedBindingKey, publicJwk: { ...value.intent.expectedBindingKey.publicJwk, kid: "renamed-only" },
    } });
    sameKey.newKeySignature = sign("sha256", Buffer.from(deviceHardwareUpgradeProof(sameKey)), value.binding.privateKey).toString("base64url");
    await expect(value.store.upgradeDeviceHardware(sameKey)).rejects.toMatchObject({ code: "identity_conflict" });
    await value.edit((data) => { data.agents[0]!.capabilities = []; });
    await expect(value.store.upgradeDeviceHardware(value.request())).rejects.toMatchObject({ code: "endpoints_need_update" });
    await value.edit((data) => { data.devices[0]!.platform.os = "linux"; });
    await expect(value.store.upgradeDeviceHardware(value.request())).rejects.toMatchObject({ code: "identity_conflict" });
    await value.edit((data) => { data.devices[0]!.platform.os = "macos"; data.devices[0]!.lifecycleState = "revoked"; });
    await expect(value.store.upgradeDeviceHardware(value.request())).rejects.toMatchObject({ code: "identity_conflict" });
    expect(await value.store.listCommands(DEFAULT_ORGANIZATION_ID)).toEqual([]);
  });

  it("requires an explicit fresh retry to replace failed, dead-letter or missing commands and never duplicates active work", async () => {
    const value = await enrolledDevice();
    const initial = await value.store.upgradeDeviceHardware(value.request());
    await value.edit((data) => { data.commands[0]!.state = "failed"; data.commands[1]!.state = "running"; });
    expect((await value.store.upgradeDeviceHardware(value.request())).endpointCommandIds).toEqual(initial.endpointCommandIds);
    const retry = value.request({ retryFailed: true });
    const retried = await value.store.upgradeDeviceHardware(retry);
    expect(retried.endpointCommandIds[0]!.commandId).not.toBe(initial.endpointCommandIds[0]!.commandId);
    expect(retried.endpointCommandIds[1]!.commandId).toBe(initial.endpointCommandIds[1]!.commandId);
    await value.edit((data) => { data.commands.find((entry) => entry.envelope.commandId === retried.endpointCommandIds[0]!.commandId)!.state = "dead-letter"; });
    expect((await value.store.upgradeDeviceHardware(retry)).endpointCommandIds).toEqual(retried.endpointCommandIds);
    const again = await value.store.upgradeDeviceHardware(value.request({ retryFailed: true }));
    expect(again.endpointCommandIds[0]!.commandId).not.toBe(retried.endpointCommandIds[0]!.commandId);
    await value.edit((data) => { data.commands = data.commands.filter((entry) => entry.envelope.commandId !== again.endpointCommandIds[0]!.commandId); });
    const missing = await value.store.upgradeDeviceHardware(value.request({ retryFailed: true }));
    expect(missing.endpointCommandIds[0]!.commandId).not.toBe(again.endpointCommandIds[0]!.commandId);
    expect(missing.endpointCommandIds[1]!.commandId).toBe(initial.endpointCommandIds[1]!.commandId);
  });

  it("returns signed read-only progress through old or new binding keys and requires actual endpoint success confirmation", async () => {
    const value = await enrolledDevice();
    const accepted = await value.store.upgradeDeviceHardware(value.request());
    await value.edit((data) => {
      data.commands[0]!.state = "succeeded";
      data.commands[0]!.message = "secret-token=fixture-secret";
      data.commands[0]!.result = { operationId: value.intent.operationId, deviceId: value.deviceId, hardwareBacked: true, provider: "macos_secure_enclave" };
      data.commands[1]!.state = "succeeded";
      data.commands[1]!.result = { hardwareBacked: true };
    });
    const before = await readFile(value.storePath, "utf8");
    const old = await value.store.deviceHardwareUpgradeStatus(value.status(value.binding.privateKey));
    const next = await value.store.deviceHardwareUpgradeStatus(value.status(value.replacement.privateKey));
    expect(next).toEqual(old);
    expect(next.endpoints.map((entry) => entry.state)).toEqual(["succeeded", "failed"]);
    expect(JSON.stringify(next)).not.toContain("fixture-secret");
    expect(await readFile(value.storePath, "utf8")).toBe(before);
    await expect(value.store.deviceHardwareUpgradeStatus(value.status(keyPair().privateKey))).rejects.toThrow("prove possession");
    const retry = await value.store.upgradeDeviceHardware(value.request({ retryFailed: true }));
    expect(retry.endpointCommandIds[0]).toEqual(accepted.endpointCommandIds[0]);
    expect(retry.endpointCommandIds[1]!.commandId).not.toBe(accepted.endpointCommandIds[1]!.commandId);
  });

  it("rolls back the binding and all commands when the command quota prevents the complete batch", async () => {
    const value = await enrolledDevice(1);
    const before = await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId);
    await expect(value.store.upgradeDeviceHardware(value.request())).rejects.toThrow();
    expect(await value.store.getDevice(DEFAULT_ORGANIZATION_ID, value.deviceId)).toEqual(before);
    expect(await value.store.listCommands(DEFAULT_ORGANIZATION_ID)).toEqual([]);
  });

  it("requires the signed local route rather than generic portal command creation", async () => {
    const value = await enrolledDevice();
    const app = Fastify({ logger: false });
    applications.push(app);
    registerDeviceHardwareUpgradeRoutes({
      app, store: value.store, broadcast: () => {},
      safeError: (error: unknown) => error instanceof Error ? error.message : "Failure",
    } as unknown as BrokerRouteContext);
    const response = await app.inject({ method: "POST", url: "/api/device-hardware-upgrades", payload: value.request() });
    expect(response.statusCode).toBe(202);
    const status = await app.inject({ method: "POST", url: "/api/device-hardware-upgrades/status", payload: value.status(value.replacement.privateKey) });
    expect(status.statusCode).toBe(200);
    const command = (await value.store.listCommands(DEFAULT_ORGANIZATION_ID))[0]!;
    await expect(value.store.createCommand({ ...command.envelope, commandId: `cmd_${randomUUID()}`, idempotencyKey: randomUUID() })).rejects.toThrow("signed local Device");
    const invalid = await app.inject({ method: "POST", url: "/api/device-hardware-upgrades", payload: { ...value.request(), arbitrary: "private" } });
    expect(invalid.statusCode).toBe(400);
    const expired = await app.inject({ method: "POST", url: "/api/device-hardware-upgrades", payload: value.request({ timestamp: new Date(Date.now() - 301_000).toISOString() }) });
    expect(expired.json()).toMatchObject({ code: "expired_proof" });
    await value.edit((data) => { data.agents[0]!.capabilities = []; });
    const unsupported = await app.inject({ method: "POST", url: "/api/device-hardware-upgrades", payload: value.request({ retryFailed: true }) });
    expect(unsupported.json()).toMatchObject({ code: "endpoints_need_update" });
  });
});

const keyPair = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
function publicKey(key: KeyObject): DeviceHardwareUpgradeRequest["newBindingKey"] {
  return { algorithm: "ES256", publicJwk: key.export({ format: "jwk" }) as DeviceHardwareUpgradeRequest["newBindingKey"]["publicJwk"] };
}

async function enrolledDevice(pendingCommands = 100) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-device-hardware-"));
  directories.push(directory);
  const storePath = join(directory, "store.json");
  const store = new BrokerStore(storePath, { tenantLimits: { pendingCommands }, pairingDisplaySecret: "test-only-pairing-display-secret-with-32-characters" });
  await store.initialize();
  const binding = keyPair();
  const pairing = await store.createPairingKey(DEFAULT_ORGANIZATION_ID, { roles: ["developer", "intake"] }, "oidc:tenant-admin");
  const reserved = await store.beginEnrollment({
    pairingKey: pairing.secret, requestedRoles: ["developer", "intake"], bindingKey: publicKey(binding.publicKey),
    platform: { os: "macos", architecture: "arm64", version: "fixture" }, hostname: "fixture-mac", friendlyName: "Fixture Mac",
    machineCommitment: "a".repeat(64), assuranceLevel: "reduced",
    assuranceEvidence: { provider: "macos_keychain", hardwareBacked: false }, reducedAssuranceAcknowledged: true,
    installerVersion: "0.1.0", idempotencyKey: "hardware-fixture-enrollment",
  });
  const setup = await store.proveEnrollment(reserved.enrollmentTransactionId, {
    nonce: reserved.proofNonce,
    signature: sign("sha256", Buffer.from(deviceEnrollmentProofPayload(reserved.enrollmentTransactionId, reserved.proofNonce)), binding.privateKey).toString("base64url"),
  });
  for (const step of ["manager_installed", "developer_installed", "intake_installed", "supervision_configured", "health_verified"] as const) {
    await store.updateEnrollmentStep(reserved.enrollmentTransactionId, setup.setupToken, step, { state: "succeeded", completedAt: new Date().toISOString() });
  }
  const health = { healthy: true, installedVersion: "0.1.0", capabilities: [{ id: "agent.identity.hardware", version: 1 }], supportedContractVersions: [CONTRACT_VERSION] };
  const result = await store.finalizeEnrollment(reserved.enrollmentTransactionId, setup.setupToken, {
    endpointKeys: { developer: publicKey(keyPair().publicKey) as DeviceBindingPublicKey, intake: publicKey(keyPair().publicKey) as DeviceBindingPublicKey },
    endpointHealth: { developer: health, intake: health }, bindingNonce: setup.finalizeNonce,
    bindingSignature: sign("sha256", Buffer.from(deviceEnrollmentFinalizationPayload(reserved.enrollmentTransactionId, setup.finalizeNonce)), binding.privateKey).toString("base64url"),
  });
  const replacement = keyPair();
  const intent: Omit<DeviceHardwareUpgradeRequest, "oldKeySignature" | "newKeySignature"> = {
    schemaVersion: 1, operationId: `hwu_${randomUUID()}`, organizationId: DEFAULT_ORGANIZATION_ID, deviceId: result.device.deviceId,
    timestamp: new Date().toISOString(), nonce: randomUUID(), expectedBindingKey: publicKey(binding.publicKey), newBindingKey: publicKey(replacement.publicKey),
    newKeyId: `faultline-se-device-${"a".repeat(32)}`, endpointIds: [...result.device.endpointIds].sort(),
    assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false }, retryFailed: false,
  };
  const request = (changes: Partial<typeof intent> = {}, old = binding.privateKey): DeviceHardwareUpgradeRequest => {
    const input = { ...intent, timestamp: new Date().toISOString(), nonce: randomUUID(), ...changes };
    const proof = Buffer.from(deviceHardwareUpgradeProof(input));
    return { ...input, oldKeySignature: sign("sha256", proof, old).toString("base64url"), newKeySignature: sign("sha256", proof, replacement.privateKey).toString("base64url") };
  };
  const status = (key: KeyObject): DeviceHardwareUpgradeStatusRequest => {
    const input = { schemaVersion: 1 as const, operationId: intent.operationId, organizationId: intent.organizationId, deviceId: intent.deviceId, timestamp: new Date().toISOString(), nonce: randomUUID() };
    return { ...input, signature: sign("sha256", Buffer.from(deviceHardwareUpgradeStatusProof(input)), key).toString("base64url") };
  };
  const edit = async (change: (data: BrokerData) => void) => {
    const data = JSON.parse(await readFile(storePath, "utf8")) as BrokerData;
    change(data);
    await writeFile(storePath, JSON.stringify(data));
  };
  return { store, storePath, result, deviceId: result.device.deviceId, binding, replacement, intent, request, status, edit };
}
