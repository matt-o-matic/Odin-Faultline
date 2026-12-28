import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  agentTokenProof,
  deviceEnrollmentCancellationPayload,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
  deviceSelfDecommissionProof,
  type DeviceEnrollmentBeginRequest,
  type DeviceRole,
} from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { projectDeviceConnectivity } from "./store-device-helpers.js";

const temporaryDirectories: string[] = [];
const displaySecret = "test-only-pairing-display-secret-with-32-characters";

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("DeviceStore", () => {
  it("keeps pairing authorization reusable until final setup succeeds, then consumes it", async () => {
    const store = await temporaryStore();
    const binding = p256Key();
    const developerEndpoint = p256Key();
    const intakeEndpoint = p256Key();
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["developer", "intake"] },
      "oidc:tenant-admin",
    );
    const beginInput = enrollmentBegin(pairing.secret, binding, ["developer", "intake"]);
    const reserved = await store.beginEnrollment(beginInput);

    const retriedReservation = await store.beginEnrollment(beginInput);
    expect(retriedReservation.enrollmentTransactionId).toBe(reserved.enrollmentTransactionId);

    const setup = await store.proveEnrollment(reserved.enrollmentTransactionId, {
      nonce: retriedReservation.proofNonce,
      signature: signature(
        binding.privateKey,
        deviceEnrollmentProofPayload(reserved.enrollmentTransactionId, retriedReservation.proofNonce),
      ),
    });
    for (const step of ["manager_installed", "developer_installed", "intake_installed", "supervision_configured", "health_verified"] as const) {
      await store.updateEnrollmentStep(reserved.enrollmentTransactionId, setup.setupToken, step, {
        state: "succeeded",
        completedAt: new Date().toISOString(),
      });
    }
    const completed = await store.finalizeEnrollment(reserved.enrollmentTransactionId, setup.setupToken, {
      endpointKeys: {
        developer: developerEndpoint.publicKey,
        intake: intakeEndpoint.publicKey,
      },
      endpointHealth: {
        developer: {
          healthy: true,
          installedVersion: "0.1.0",
          capabilities: [{ id: "developer.status", version: 1 }],
          supportedContractVersions: [CONTRACT_VERSION],
        },
        intake: {
          healthy: true,
          installedVersion: "0.1.0",
          capabilities: [{ id: "monitor.status", version: 1 }],
          supportedContractVersions: [CONTRACT_VERSION],
        },
      },
      bindingNonce: setup.finalizeNonce,
      bindingSignature: signature(
        binding.privateKey,
        deviceEnrollmentFinalizationPayload(reserved.enrollmentTransactionId, setup.finalizeNonce),
      ),
    });

    expect(completed.device.friendlyName).toBe("test-host");
    expect(completed.endpoints).toHaveLength(2);
    const enrolledAgents = await store.listAgents(DEFAULT_ORGANIZATION_ID);
    expect((await store.listDevices(DEFAULT_ORGANIZATION_ID))[0]).toMatchObject({
      healthState: "offline",
      endpoints: [
        { healthState: "offline", readinessState: "not_ready" },
        { healthState: "offline", readinessState: "not_ready" },
      ],
    });
    const developerAgent = enrolledAgents.find((agent) =>
      agent.role === "developer")!;
    const intakeAgent = enrolledAgents.find((agent) =>
      agent.role === "intake")!;
    await store.openAgentSession(developerAgent, {
      sessionId: `ses_${"d".repeat(24)}`,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    expect((await store.listDevices(DEFAULT_ORGANIZATION_ID))[0])
      .toMatchObject({ healthState: "degraded" });
    await store.openAgentSession(intakeAgent, {
      sessionId: `ses_${"i".repeat(24)}`,
      transport: "websocket",
      brokerInstanceId: "broker_one",
    });
    expect((await store.listDevices(DEFAULT_ORGANIZATION_ID))[0])
      .toMatchObject({ healthState: "healthy" });
    const current = (await store.listDevices(DEFAULT_ORGANIZATION_ID))[0]!;
    const agentMap = new Map(enrolledAgents.map((agent) => [agent.id, agent]));
    const connected = new Set(enrolledAgents.map((agent) => agent.id));
    const attention = new Map([[developerAgent.id, {
      adapterId: "t3", code: "needs-auth" as const, message: "T3 authorization is required.",
    }]]);
    const needsAuth = projectDeviceConnectivity(current, current.endpoints, agentMap, connected, attention);
    expect(needsAuth.healthState).toBe("degraded");
    expect(needsAuth.engineAttention).toMatchObject({ agentId: developerAgent.id, code: "needs-auth" });
    expect(needsAuth.endpoints.find((endpoint) => endpoint.role === "developer")?.readinessState).toBe("not_ready");
    expect(projectDeviceConnectivity(current, current.endpoints, agentMap, new Set(), attention).healthState).toBe("offline");
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 46_000);
    expect((await store.listDevices(DEFAULT_ORGANIZATION_ID))[0]).toMatchObject({
      healthState: "offline",
      endpoints: [
        { healthState: "offline", readinessState: "not_ready" },
        { healthState: "offline", readinessState: "not_ready" },
      ],
    });
    vi.useRealTimers();
    const developer = completed.endpoints.find((candidate) =>
      candidate.role === "developer")!;
    const staged = await store.stageAgentRelease({
      version: "0.2.0",
      canaryAgentId: developer.endpointId,
      minimumVersion: "0.1.0",
      updatePolicy: "drain",
    }, "oidc:tenant-admin", DEFAULT_ORGANIZATION_ID);
    expect(staged.configuration.stations.filter((station) =>
      station.requestedVersion === "0.2.0"
      && station.rolloutRing === "canary")).toHaveLength(2);
    const timestamp = new Date().toISOString();
    const nonce = "p256-token-request-nonce";
    const access = await store.mintAgentAccessToken({
      agentId: developer.endpointId,
      timestamp,
      nonce,
      algorithm: "ES256",
      signature: signature(
        developerEndpoint.privateKey,
        agentTokenProof(developer.endpointId, timestamp, nonce),
      ),
    });
    expect(access.agent.id).toBe(completed.endpoints[0]!.endpointId);
    expect(access.accessToken).toMatch(/^agent_/);
    await store.updateObservedState(access.agent, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: access.agent.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      update: {
        currentVersion: "0.2.0",
        requestedVersion: "0.2.0",
        state: "healthy",
        lastCheckedAt: new Date().toISOString(),
      },
      deviceUpdate: {
        desiredVersion: "0.2.0",
        currentVersion: "0.2.0",
        previousVersion: "0.1.0",
        manifestSha256: "a".repeat(64),
        rolloutRing: "canary",
        state: "healthy",
        componentHealth: {
          "developer-agent": "healthy",
          "local-manager": "healthy",
        },
        updateAttempts: 0,
        interventionRequired: false,
        requestedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
    });
    expect((await store.getDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId))
      ?.endpoints.find((endpoint) => endpoint.endpointId === access.agent.id)?.installedVersion)
      .toBe("0.2.0");
    const genuineFailure = await store.updateObservedState(access.agent, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: access.agent.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      deviceUpdate: {
        desiredVersion: "0.2.0",
        currentVersion: "0.1.0",
        previousVersion: "0.1.0",
        stagedVersion: "0.2.0",
        manifestSha256: "a".repeat(64),
        rolloutRing: "canary",
        state: "failed",
        componentHealth: {
          "developer-agent": "unhealthy",
          "local-manager": "healthy",
        },
        updateAttempts: 4,
        interventionRequired: true,
        requestedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        failureDetail: "The developer agent did not become healthy.",
      },
    });
    expect(genuineFailure.deviceUpdate).toMatchObject({
      currentVersion: "0.1.0",
      desiredVersion: "0.2.0",
      state: "failed",
      failureDetail: "The developer agent did not become healthy.",
    });
    const corrected = await store.updateObservedState(access.agent, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: access.agent.id,
      observedAt: new Date().toISOString(),
      activeCommands: [],
      deviceUpdate: {
        desiredVersion: "0.2.0",
        currentVersion: "0.2.0",
        previousVersion: "0.1.0",
        stagedVersion: "0.2.0",
        manifestSha256: "a".repeat(64),
        rolloutRing: "canary",
        state: "failed",
        componentHealth: {
          "developer-agent": "healthy",
          "local-manager": "healthy",
        },
        updateAttempts: 1,
        interventionRequired: false,
        requestedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        failureDetail: "A late staging attempt failed after installation completed.",
      },
    });
    expect(corrected.deviceUpdate).toMatchObject({
      currentVersion: "0.2.0",
      desiredVersion: "0.2.0",
      state: "healthy",
    });
    expect(corrected.deviceUpdate?.stagedVersion).toBeUndefined();
    expect(corrected.deviceUpdate?.failureDetail).toBeUndefined();
    expect(await store.getDevice(
      DEFAULT_ORGANIZATION_ID,
      completed.device.deviceId,
    )).toMatchObject({
      currentReleaseVersion: "0.2.0",
      desiredReleaseVersion: "0.2.0",
      previousReleaseVersion: "0.1.0",
      rolloutRing: "canary",
    });
    expect((await store.promoteAgentRelease(
      { version: "0.2.0" },
      "oidc:tenant-admin",
      DEFAULT_ORGANIZATION_ID,
    )).configuration.agentRelease?.phase).toBe("stable");
    expect((await store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status).toBe("consumed");
    const transactions = await store.listEnrollmentTransactions(
      DEFAULT_ORGANIZATION_ID,
    );
    expect(transactions.items[0]).toMatchObject({
      enrollmentTransactionId: reserved.enrollmentTransactionId,
      pairingKeyId: pairing.pairingKeyId,
      completedDeviceId: completed.device.deviceId,
      hostname: "test-host",
      assuranceLevel: "hardware_bound",
      assuranceProvider: "linux_tpm",
      state: "completed",
    });
    expect(transactions.items[0]).not.toHaveProperty("machineCommitment");
    expect(transactions.items[0]).not.toHaveProperty("setupTokenHash");
    const lifecycle = await store.getDeviceLifecycle(
      DEFAULT_ORGANIZATION_ID,
      completed.device.deviceId,
    );
    expect(lifecycle).toMatchObject({
      deviceId: completed.device.deviceId,
      pairingKeys: [{
        pairingKeyId: pairing.pairingKeyId,
        status: "consumed",
      }],
      enrollments: [{
        enrollmentTransactionId: reserved.enrollmentTransactionId,
        completedDeviceId: completed.device.deviceId,
        state: "completed",
      }],
      releaseState: {
        currentVersion: "0.2.0",
        desiredVersion: "0.2.0",
        previousVersion: "0.1.0",
        state: "healthy",
      },
    });
    expect(lifecycle?.audits.some((audit) =>
      audit.action === "device-enrollment.complete")).toBe(true);
    await expect(store.beginEnrollment({
      ...beginInput,
      idempotencyKey: "a-different-install-attempt",
    })).rejects.toThrow("invalid, expired, consumed, or revoked");
  });

  it("locks a reserved pairing key to the first machine commitment", async () => {
    const store = await temporaryStore();
    const binding = p256Key();
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"] },
      "oidc:tenant-admin",
    );
    const beginInput = enrollmentBegin(pairing.secret, binding, ["intake"]);
    await store.beginEnrollment(beginInput);

    await expect(store.beginEnrollment({
      ...beginInput,
      machineCommitment: "b".repeat(64),
      idempotencyKey: "copied-installer-attempt",
    })).rejects.toThrow("reserved by another installation");
  });

  it("atomically awards a pairing reservation to only one concurrent machine", async () => {
    const store = await temporaryStore();
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["developer"] },
      "oidc:tenant-admin",
    );
    const first = enrollmentBegin(pairing.secret, p256Key(), ["developer"]);
    const second = {
      ...enrollmentBegin(pairing.secret, p256Key(), ["developer"]),
      machineCommitment: "b".repeat(64),
      idempotencyKey: "second-install-attempt",
    };

    const outcomes = await Promise.allSettled([
      store.beginEnrollment(first),
      store.beginEnrollment(second),
    ]);

    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("lets only the reserved Device binding cancel setup without a live setup token", async () => {
    const store = await temporaryStore();
    const binding = p256Key();
    const unrelated = p256Key();
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["developer"] },
      "oidc:tenant-admin",
    );
    const reserved = await store.beginEnrollment(
      enrollmentBegin(pairing.secret, binding, ["developer"]),
    );
    const reason = "Expired local setup cancelled";
    const payload = deviceEnrollmentCancellationPayload(
      reserved.enrollmentTransactionId,
      reason,
    );

    await expect(store.cancelEnrollmentWithBinding(
      reserved.enrollmentTransactionId,
      {
        reason,
        bindingSignature: signature(unrelated.privateKey, payload),
      },
    )).rejects.toThrow("Device binding proof is invalid.");

    const request = {
      reason,
      bindingSignature: signature(binding.privateKey, payload),
    };
    await expect(store.cancelEnrollmentWithBinding(
      reserved.enrollmentTransactionId,
      request,
    )).resolves.toMatchObject({ state: "cancelled" });
    await expect(store.cancelEnrollmentWithBinding(
      reserved.enrollmentTransactionId,
      request,
    )).resolves.toMatchObject({ state: "cancelled" });
    expect((await store.listPairingKeys(DEFAULT_ORGANIZATION_ID))[0]?.status)
      .toBe("available");
  });

  it("derives authorized roles from the pairing key and binds add-role setup to the existing Device", async () => {
    const store = await temporaryStore();
    const existing = await enroll(store, ["developer"]);
    const pairing = await store.createPairingKey(
      DEFAULT_ORGANIZATION_ID,
      { roles: ["intake"], existingDeviceId: existing.device.deviceId },
      "oidc:tenant-admin",
    );
    const valid = enrollmentBegin(pairing.secret, existing.binding, []);
    valid.requestedRoles = undefined;
    valid.existingDeviceId = existing.device.deviceId;
    const reserved = await store.beginEnrollment(valid);

    expect(reserved.requestedRoles).toEqual(["intake"]);
    expect(reserved.existingDeviceId).toBe(existing.device.deviceId);
    await store.releaseEnrollmentReservation(
      DEFAULT_ORGANIZATION_ID,
      reserved.enrollmentTransactionId,
      "oidc:tenant-admin",
    );
    await expect(store.beginEnrollment({
      ...valid,
      existingDeviceId: existing.device.deviceId,
      bindingKey: p256Key().publicKey,
      idempotencyKey: "copied-add-role-attempt",
    })).rejects.toThrow("does not match the existing Device identity");
    await expect(store.beginEnrollment({
      ...valid,
      existingDeviceId: undefined,
      idempotencyKey: "unbound-add-role-attempt",
    })).rejects.toThrow("does not target the installed Device");
  });

  it("authorizes local removal with the Device key and rejects replay or foreign scope", async () => {
    const store = await temporaryStore();
    const completed = await enroll(store, ["developer", "intake"]);
    const developer = completed.endpoints.find((endpoint) =>
      endpoint.role === "developer")!;
    const request = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      deviceId: completed.device.deviceId,
      endpointId: developer.endpointId,
      timestamp: new Date().toISOString(),
      nonce: "local-removal-proof-nonce",
      removeWorktrees: false,
      removeMetadata: true,
    };
    const signed = {
      ...request,
      signature: signature(
        completed.binding.privateKey,
        deviceSelfDecommissionProof(request),
      ),
    };

    await expect(store.authorizeSelfDecommission(signed)).resolves
      .toMatchObject(request);
    await expect(store.authorizeSelfDecommission(signed)).rejects
      .toThrow(/nonce was already used/i);
    const foreign = {
      ...request,
      nonce: "local-removal-foreign-scope",
      organizationId: "org_foreign",
    };
    await expect(store.authorizeSelfDecommission({
      ...foreign,
      signature: signature(
        completed.binding.privateKey,
        deviceSelfDecommissionProof(foreign),
      ),
    })).rejects.toThrow(/unavailable/i);
  });

  it("keeps endpoint-only decommission scoped to that endpoint and supports cancellation", async () => {
    const store = await temporaryStore();
    const completed = await enroll(store, ["developer", "intake"]);
    const developer = completed.endpoints.find((endpoint) => endpoint.role === "developer")!;
    const request = await store.createDecommission(
      DEFAULT_ORGANIZATION_ID,
      completed.device.deviceId,
      { endpointId: developer.endpointId, mode: "drain", removeWorktrees: false, removeMetadata: true },
      "oidc:tenant-admin",
    );

    const pending = await store.getDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId);
    expect(pending?.lifecycleState).toBe("active");
    expect(pending?.endpoints.find((endpoint) => endpoint.endpointId === developer.endpointId)?.lifecycleState)
      .toBe("decommission_pending");

    await store.cancelDecommission(DEFAULT_ORGANIZATION_ID, request.decommissionRequestId, "oidc:tenant-admin");
    const restored = await store.getDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId);
    expect(restored?.lifecycleState).toBe("active");
    expect(restored?.endpoints.every((endpoint) => endpoint.lifecycleState === "active")).toBe(true);
  });

  it("revokes all endpoint access when an administrator force-removes a stale Device", async () => {
    const store = await temporaryStore();
    const completed = await enroll(store, ["developer"]);

    await store.forceRemoveDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId, "oidc:tenant-admin");

    const removed = await store.getDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId);
    expect(removed?.lifecycleState).toBe("revoked");
    expect(removed?.endpoints[0]?.lifecycleState).toBe("revoked");
    expect(await store.listDevices(DEFAULT_ORGANIZATION_ID)).toEqual([]);
    expect((await store.listAgents(DEFAULT_ORGANIZATION_ID))[0]?.status).toBe("revoked");
  });

  it("revokes broker credentials before authorizing local decommission cleanup", async () => {
    const store = await temporaryStore();
    const completed = await enroll(store, ["developer", "intake"]);
    const request = await store.createDecommission(
      DEFAULT_ORGANIZATION_ID,
      completed.device.deviceId,
      { mode: "force", removeWorktrees: false, removeMetadata: true },
      "oidc:tenant-admin",
    );
    const reportingAgent = (await store.listAgents(DEFAULT_ORGANIZATION_ID))
      .find((agent) => agent.id === completed.endpoints[0]!.endpointId)!;
    await store.createCommand({
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_decommission-test",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: {
        kind: "device",
        deviceId: completed.device.deviceId,
        endpointId: reportingAgent.id,
      },
      type: "device.decommission",
      payload: {
        type: "device.decommission",
        data: {
          decommissionRequestId: request.decommissionRequestId,
          mode: "force",
          removeWorktrees: false,
          removeMetadata: true,
        },
      },
      requestedBy: "oidc:tenant-admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "decommission-command-test",
      correlationId: "cor_decommission-test",
      traceId: "trace_decommission-test",
      approvalIds: [],
    });
    const leased = await store.leaseNextCommand(reportingAgent);
    expect(leased?.envelope.commandId).toBe("cmd_decommission-test");
    await store.updateCommand(reportingAgent, "cmd_decommission-test", "acknowledged");
    await store.updateCommand(reportingAgent, "cmd_decommission-test", "running");

    expect(request.state).toBe("requested");
    const authorization = await store.reportDecommission(reportingAgent, request.decommissionRequestId, {
      state: "ready_for_revocation",
      progress: "Local services stopped; cleanup staged.",
    });

    expect(authorization).toMatchObject({
      authorized: true,
      removeWorktrees: false,
      removeMetadata: true,
    });
    expect("revokedEndpointIds" in authorization! ? authorization.revokedEndpointIds : []).toHaveLength(2);
    expect((await store.getDevice(DEFAULT_ORGANIZATION_ID, completed.device.deviceId))?.lifecycleState)
      .toBe("decommissioned");
    expect((await store.listAgents(DEFAULT_ORGANIZATION_ID)).every((agent) => agent.status === "revoked")).toBe(true);
    expect((await store.listCommands(DEFAULT_ORGANIZATION_ID))[0]).toMatchObject({
      state: "succeeded",
      result: { authorized: true },
    });
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-device-store-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"), { pairingDisplaySecret: displaySecret });
  await store.initialize();
  return store;
}

async function enroll(store: BrokerStore, roles: DeviceRole[]) {
  const binding = p256Key();
  const pairing = await store.createPairingKey(DEFAULT_ORGANIZATION_ID, { roles }, "oidc:tenant-admin");
  const reserved = await store.beginEnrollment(enrollmentBegin(pairing.secret, binding, roles));
  const setup = await store.proveEnrollment(reserved.enrollmentTransactionId, {
    nonce: reserved.proofNonce,
    signature: signature(
      binding.privateKey,
      deviceEnrollmentProofPayload(reserved.enrollmentTransactionId, reserved.proofNonce),
    ),
  });
  const steps = ["manager_installed", "supervision_configured", "health_verified"] as const;
  for (const step of steps) {
    await store.updateEnrollmentStep(reserved.enrollmentTransactionId, setup.setupToken, step, {
      state: "succeeded",
      completedAt: new Date().toISOString(),
    });
  }
  for (const role of roles) {
    await store.updateEnrollmentStep(
      reserved.enrollmentTransactionId,
      setup.setupToken,
      role === "developer" ? "developer_installed" : "intake_installed",
      { state: "succeeded", completedAt: new Date().toISOString() },
    );
  }
  const keys = Object.fromEntries(roles.map((role) => [role, p256Key()]));
  const result = await store.finalizeEnrollment(reserved.enrollmentTransactionId, setup.setupToken, {
    endpointKeys: Object.fromEntries(roles.map((role) => [role, keys[role]!.publicKey])),
    endpointHealth: Object.fromEntries(roles.map((role) => [role, {
      healthy: true,
      installedVersion: "0.1.0",
      capabilities: [{ id: `${role}.status`, version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    }])),
    bindingNonce: setup.finalizeNonce,
    bindingSignature: signature(
      binding.privateKey,
      deviceEnrollmentFinalizationPayload(reserved.enrollmentTransactionId, setup.finalizeNonce),
    ),
  });
  return { ...result, binding };
}

function enrollmentBegin(
  pairingKey: string,
  binding: ReturnType<typeof p256Key>,
  requestedRoles: DeviceRole[],
): DeviceEnrollmentBeginRequest {
  return {
    pairingKey,
    requestedRoles,
    bindingKey: binding.publicKey,
    platform: { os: "linux", architecture: "x64", version: "test" },
    hostname: "test-host",
    friendlyName: "test-host",
    machineCommitment: "a".repeat(64),
    assuranceLevel: "hardware_bound",
    assuranceEvidence: { provider: "linux_tpm", hardwareBacked: true },
    reducedAssuranceAcknowledged: false,
    installerVersion: "0.1.0",
    idempotencyKey: "test-install-attempt",
  };
}

function p256Key() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey: pair.privateKey,
    publicKey: {
      algorithm: "ES256" as const,
      publicJwk: pair.publicKey.export({ format: "jwk" }) as JsonWebKey & Record<string, unknown> & {
        kty: "EC";
        crv: "P-256";
        x: string;
        y: string;
      },
    },
  };
}

function signature(privateKey: KeyObject, payload: string): string {
  return sign("sha256", Buffer.from(payload, "utf8"), privateKey).toString("base64url");
}
