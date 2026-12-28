import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID, agentDeviceKeyRotationProof, agentTokenProof,
  deviceEnrollmentFinalizationPayload, deviceEnrollmentProofPayload,
  type AgentDeviceKeyRotationRequest, type DeviceBindingPublicKey,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("enrolled Device endpoint key rotation", () => {
  it.each(["ES256", "EdDSA"] as const)("synchronizes %s credentials without changing Device identity or assurance", async (algorithm) => {
    const { store, result, developer, developerKey } = await enrolledDevice();
    const before = (await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId))!;
    const replacement = replacementKey(algorithm);
    const request = rotation(developer.id, replacement, algorithm);
    await store.rotateAgentDeviceKey(developer, request);
    const after = (await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId))!;
    expect(after.endpoints.find((endpoint) => endpoint.endpointId === developer.id)?.credential).toEqual({
      algorithm, publicJwk: { ...request.newPublicKeyJwk, kid: request.newKeyId },
    });
    expect(after.endpoints.find((endpoint) => endpoint.role === "intake"))
      .toEqual(before.endpoints.find((endpoint) => endpoint.role === "intake"));
    expect({ ...after, endpoints: [] }).toEqual({ ...before, endpoints: [] });
    expect(after.assuranceLevel).toBe("reduced");
    const timestamp = new Date().toISOString();
    const overlapNonce = "previous-endpoint-authentication";
    const overlapAccess = await store.mintAgentAccessToken({
      agentId: developer.id, timestamp, nonce: overlapNonce, algorithm: "ES256",
      signature: sign("sha256", Buffer.from(agentTokenProof(developer.id, timestamp, overlapNonce)), developerKey.privateKey).toString("base64url"),
    });
    expect(overlapAccess).toMatchObject({ currentKeyId: request.newKeyId });
    const nonce = "new-endpoint-authentication";
    const access = await store.mintAgentAccessToken({
      agentId: developer.id, timestamp, nonce, algorithm,
      signature: sign(algorithm === "ES256" ? "sha256" : null,
        Buffer.from(agentTokenProof(developer.id, timestamp, nonce)), replacement.privateKey).toString("base64url"),
    });
    expect(access.agent.id).toBe(developer.id);
    expect(access).toMatchObject({ currentKeyId: request.newKeyId });
    await store.rotateAgentDeviceKey(developer, request);
    expect(await store.authenticateAgent(access.accessToken)).toMatchObject({ id: developer.id });
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID)).filter((audit) => audit.action === "agent.device-key.rotate")).toHaveLength(1);
  });

  it("repairs an older stale endpoint projection on a same-key retry", async () => {
    const { store, storePath, result, developer } = await enrolledDevice();
    const prior = result.endpoints.find((endpoint) => endpoint.endpointId === developer.id)!.credential;
    const replacement = replacementKey("ES256");
    const request = rotation(developer.id, replacement, "ES256");
    await store.rotateAgentDeviceKey(developer, request);
    const stored = JSON.parse(await readFile(storePath, "utf8"));
    stored.deviceEndpoints.find((endpoint: { endpointId: string }) => endpoint.endpointId === developer.id).credential = prior;
    await writeFile(storePath, JSON.stringify(stored));
    await store.rotateAgentDeviceKey(developer, { ...request, newKeyId: "ignored-same-key-handle" });
    const after = await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId);
    expect(after!.endpoints.find((endpoint) => endpoint.endpointId === developer.id)?.credential)
      .toEqual({ algorithm: "ES256", publicJwk: { ...request.newPublicKeyJwk, kid: request.newKeyId } });
  });

  it("leaves the endpoint credential unchanged when the replacement proof is invalid", async () => {
    const { store, result, developer } = await enrolledDevice();
    const before = await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId);
    const replacement = replacementKey("ES256");
    await expect(store.rotateAgentDeviceKey(developer, {
      ...rotation(developer.id, replacement, "ES256"), newKeySignature: "invalid-signature",
    })).rejects.toThrow("did not prove possession");
    expect(await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId)).toEqual(before);
  });

  it("does not retain the previous key handle when rotation supplies no replacement handle", async () => {
    const { store, result, developer } = await enrolledDevice();
    const request = rotation(developer.id, replacementKey("ES256"), "ES256");
    delete request.newKeyId;
    await store.rotateAgentDeviceKey(developer, request);
    const after = await store.getDevice(DEFAULT_ORGANIZATION_ID, result.device.deviceId);
    expect(after!.endpoints.find((endpoint) => endpoint.endpointId === developer.id)?.credential.publicJwk)
      .toEqual(request.newPublicKeyJwk);
    expect(after!.endpoints.find((endpoint) => endpoint.endpointId === developer.id)?.credential.publicJwk.kid)
      .toBeUndefined();
  });
});

function replacementKey(algorithm: "ES256" | "EdDSA") {
  return algorithm === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519");
}

function rotation(agentId: string, replacement: { publicKey: KeyObject; privateKey: KeyObject }, algorithm: "ES256" | "EdDSA"): AgentDeviceKeyRotationRequest {
  const timestamp = new Date().toISOString();
  const nonce = "rotation-proof-nonce";
  const newPublicKeyJwk = replacement.publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return {
    agentId, timestamp, nonce, contractVersion: CONTRACT_VERSION,
    newPublicKeyJwk, newKeyAlgorithm: algorithm, newKeyId: `faultline-se-developer-${"a".repeat(32)}`,
    newKeySignature: sign(algorithm === "ES256" ? "sha256" : null,
      Buffer.from(agentDeviceKeyRotationProof(agentId, timestamp, nonce, newPublicKeyJwk, CONTRACT_VERSION)),
      replacement.privateKey).toString("base64url"),
  };
}

async function enrolledDevice() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-device-key-rotation-"));
  directories.push(directory);
  const storePath = join(directory, "store.json");
  const store = new BrokerStore(storePath, { pairingDisplaySecret: "test-only-pairing-display-secret-with-32-characters" });
  await store.initialize();
  const binding = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKey = (key: KeyObject): DeviceBindingPublicKey => ({
    algorithm: "ES256", publicJwk: key.export({ format: "jwk" }) as DeviceBindingPublicKey["publicJwk"],
  });
  const pairing = await store.createPairingKey(DEFAULT_ORGANIZATION_ID, { roles: ["developer", "intake"] }, "oidc:tenant-admin");
  const reserved = await store.beginEnrollment({
    pairingKey: pairing.secret, requestedRoles: ["developer", "intake"], bindingKey: publicKey(binding.publicKey),
    platform: { os: "macos", architecture: "arm64", version: "test" }, hostname: "fixture-mac", friendlyName: "Fixture Mac",
    machineCommitment: "a".repeat(64), assuranceLevel: "reduced",
    assuranceEvidence: { provider: "macos_keychain", hardwareBacked: false }, reducedAssuranceAcknowledged: true,
    installerVersion: "0.1.0", idempotencyKey: "rotation-fixture-enrollment",
  });
  const setup = await store.proveEnrollment(reserved.enrollmentTransactionId, {
    nonce: reserved.proofNonce,
    signature: sign("sha256", Buffer.from(deviceEnrollmentProofPayload(reserved.enrollmentTransactionId, reserved.proofNonce)), binding.privateKey).toString("base64url"),
  });
  for (const step of ["manager_installed", "developer_installed", "intake_installed", "supervision_configured", "health_verified"] as const) {
    await store.updateEnrollmentStep(reserved.enrollmentTransactionId, setup.setupToken, step, { state: "succeeded", completedAt: new Date().toISOString() });
  }
  const health = { healthy: true, installedVersion: "0.1.0", capabilities: [], supportedContractVersions: [CONTRACT_VERSION] };
  const developerKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const developerPublicKey = publicKey(developerKey.publicKey);
  developerPublicKey.publicJwk.kid = "pkey_developer-fixture";
  const result = await store.finalizeEnrollment(reserved.enrollmentTransactionId, setup.setupToken, {
    endpointKeys: {
      developer: developerPublicKey,
      intake: publicKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey),
    },
    endpointHealth: { developer: health, intake: health }, bindingNonce: setup.finalizeNonce,
    bindingSignature: sign("sha256", Buffer.from(deviceEnrollmentFinalizationPayload(reserved.enrollmentTransactionId, setup.finalizeNonce)), binding.privateKey).toString("base64url"),
  });
  const developer = (await store.listAgents(DEFAULT_ORGANIZATION_ID)).find((agent) => agent.role === "developer")!;
  return { store, storePath, result, developer, developerKey };
}
