import {
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import {
  DecommissionCreateRequestSchema,
  DecommissionAgentUpdateSchema,
  DecommissionRequestSchema,
  DeviceEndpointRecordSchema,
  DeviceEnrollmentBeginRequestSchema,
  DeviceEnrollmentBindingCancelRequestSchema,
  DeviceEnrollmentCancelRequestSchema,
  DeviceEnrollmentFinalizeRequestSchema,
  DeviceEnrollmentRenewRequestSchema,
  DeviceRecordSchema,
  DeviceSelfDecommissionRequestSchema,
  EnrollmentStepUpdateSchema,
  EnrollmentTransactionRecordSchema,
  PairingKeyCreateRequestSchema,
  PairingKeyRecordSchema,
  canTransitionDecommission,
  canTransitionEnrollment,
  deviceEnrollmentCancellationPayload,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
  deviceEnrollmentRenewalPayload,
  deviceSelfDecommissionProof,
  type DecommissionRequest,
  type DecommissionAgentUpdate,
  type DecommissionCleanupAuthorization,
  type AgentInventory,
  type EngineAttention,
  type DeviceEnrollmentBeginRequest,
  type DeviceEnrollmentBeginResponse,
  type DeviceEnrollmentBindingCancelRequest,
  type DeviceEnrollmentFinalizeRequest,
  type DeviceEnrollmentFinalizeResponse,
  type DeviceEnrollmentProofRequest,
  type DeviceEnrollmentRenewRequest,
  type DeviceEndpointRecord,
  type DeviceRecord,
  type DeviceSelfDecommissionRequest,
  type EnrollmentStepName,
  type EnrollmentStepUpdate,
  type EnrollmentTransactionRecord,
  type PairingKeyCreateRequest,
  type PairingKeyCreateResponse,
  type PairingKeyRecord,
  type PairingKeySummary,
  type SetupSessionResponse,
} from "@faultline/contracts";
import { openToken, sealToken } from "./sealed-token.js";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  appendCommandAttempt,
  secretHash,
} from "./store-data.js";
import {
  activateDevice,
  activateEndpoints,
  assertAddRoleContinuity,
  assertBindingSignature,
  assertSameRoles,
  authenticatedSetupTransaction,
  cancelEnrollmentTransaction,
  projectDevices,
  enrollmentTransactionForProof,
  expirePairingKeys,
  hashPairingSecret,
  pairingSummary,
  pairingDisplaySecret,
  requiredSteps,
  restoreCancelledDecommission,
  revokeDecommissionTarget,
  sha256,
  setupEnrollmentTransaction,
  validateFinalization,
  verifyPairingSecret,
} from "./store-device-helpers.js";
const setupLeaseMilliseconds = 30 * 60_000;
const proofLifetimeMilliseconds = 10 * 60_000;
const setupTokenLifetimeMilliseconds = 60 * 60_000;

export class DeviceStore {
  constructor(private readonly context: StoreContext) {}

  async listDevices(
    organizationId: string,
    options?: { includeTerminal?: boolean },
  ): Promise<Array<DeviceRecord & { endpoints: DeviceEndpointRecord[]; engineAttention?: EngineAttention & { agentId: string } }>> {
    const data = await this.context.read({
      organizationId,
      collections: [
        "devices",
        "deviceEndpoints",
        "agents",
        "agentSessions",
        "observedStates",
        "repositoryDesiredStates",
      ],
    });
    return projectDevices(data, organizationId, options);
  }

  async getDevice(organizationId: string, deviceId: string): Promise<(DeviceRecord & { endpoints: DeviceEndpointRecord[] }) | undefined> {
    return (await this.listDevices(organizationId, { includeTerminal: true }))
      .find((device) => device.deviceId === deviceId);
  }

  async renameDevice(organizationId: string, deviceId: string, friendlyName: string, actor: string): Promise<DeviceRecord | undefined> {
    const normalized = friendlyName.trim();
    if (!normalized || normalized.length > 255) throw new Error("Friendly name must contain 1–255 characters.");
    return this.context.mutate((data) => {
      const device = data.devices.find((candidate) => candidate.organizationId === organizationId && candidate.deviceId === deviceId);
      if (!device) return undefined;
      const before = device.friendlyName;
      device.friendlyName = normalized;
      appendAudit(data, {
        organizationId,
        actor,
        action: "device.rename",
        targetType: "device",
        targetId: deviceId,
        reason: before === normalized ? "Friendly name unchanged." : "Friendly name updated.",
        outcome: "succeeded",
      });
      return DeviceRecordSchema.parse(device);
    }, {
      organizationId,
      locks: [
        { collection: "devices", ids: [deviceId] },
        { collection: "audits" },
      ],
    });
  }

  async createPairingKey(
    organizationId: string,
    input: PairingKeyCreateRequest,
    actor: string,
  ): Promise<PairingKeyCreateResponse> {
    const request = PairingKeyCreateRequestSchema.parse(input);
    const secret = `flk_${randomBytes(32).toString("base64url")}`;
    const secretHash = await hashPairingSecret(secret);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000).toISOString();
    const pairingKeyId = `pkey_${randomUUID()}`;
    const displaySecret = pairingDisplaySecret(this.context);
    await this.context.mutate((data) => {
      if (request.existingDeviceId) {
        const device = data.devices.find((candidate) =>
          candidate.organizationId === organizationId
          && candidate.deviceId === request.existingDeviceId
          && candidate.lifecycleState === "active");
        if (!device || device.identityState !== "bound" || !device.bindingKey || !device.machineCommitment) {
          throw new Error("The add-role pairing key targets a Device that requires re-enrollment.");
        }
        const installed = new Set(data.deviceEndpoints
          .filter((endpoint) => endpoint.deviceId === device.deviceId && endpoint.lifecycleState === "active")
          .map((endpoint) => endpoint.role));
        if (request.roles.some((role) => installed.has(role))) throw new Error("The requested role is already installed on this Device.");
      }
      data.pairingKeys.push(PairingKeyRecordSchema.parse({
        pairingKeyId,
        organizationId,
        roles: request.roles,
        existingDeviceId: request.existingDeviceId,
        createdAt: now.toISOString(),
        expiresAt,
        createdBy: actor,
        reason: request.reason,
        status: "available",
        secretHash,
        sealedDisplaySecret: sealToken({ secret }, displaySecret),
      }));
      appendAudit(data, {
        organizationId,
        actor,
        action: "pairing-key.create",
        targetType: "pairing-key",
        targetId: pairingKeyId,
        reason: request.reason,
        outcome: "succeeded",
      });
    }, {
      organizationId,
      locks: [
        { collection: "devices", ids: request.existingDeviceId ? [request.existingDeviceId] : [] },
        { collection: "deviceEndpoints" },
        { collection: "pairingKeys", ids: [pairingKeyId] },
        { collection: "audits" },
      ],
    });
    return { pairingKeyId, secret, expiresAt, roles: request.roles };
  }

  async listPairingKeys(organizationId: string): Promise<PairingKeySummary[]> {
    await expirePairingKeys(this.context, organizationId);
    const data = await this.context.read({
      organizationId,
      collections: ["pairingKeys"],
    });
    return data.pairingKeys
      .filter((key) => key.organizationId === organizationId)
      .map(pairingSummary)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async revealPairingKey(organizationId: string, pairingKeyId: string, actor: string): Promise<PairingKeyCreateResponse | undefined> {
    await expirePairingKeys(this.context, organizationId);
    const data = await this.context.read({
      organizationId,
      collections: ["pairingKeys"],
    });
    const key = data.pairingKeys.find((candidate) => candidate.organizationId === organizationId && candidate.pairingKeyId === pairingKeyId);
    if (!key) return undefined;
    if (!["available", "reserved"].includes(key.status) || !key.sealedDisplaySecret) {
      throw new Error("This pairing key can no longer be displayed.");
    }
    const opened = openToken<{ secret: string }>(
      key.sealedDisplaySecret,
      pairingDisplaySecret(this.context),
    );
    if (!opened?.secret) throw new Error("The pairing-key display secret cannot be decrypted.");
    await this.context.mutate((document) => {
      appendAudit(document, {
        organizationId,
        actor,
        action: "pairing-key.reveal",
        targetType: "pairing-key",
        targetId: pairingKeyId,
        outcome: "succeeded",
      });
    }, {
      organizationId,
      locks: [
        { collection: "pairingKeys", ids: [pairingKeyId] },
        { collection: "audits" },
      ],
    });
    return {
      pairingKeyId: key.pairingKeyId,
      secret: opened.secret,
      expiresAt: key.expiresAt,
      roles: key.roles,
    };
  }

  async revokePairingKey(organizationId: string, pairingKeyId: string, actor: string): Promise<PairingKeySummary | undefined> {
    return this.context.mutate((data) => {
      const key = data.pairingKeys.find((candidate) => candidate.organizationId === organizationId && candidate.pairingKeyId === pairingKeyId);
      if (!key) return undefined;
      if (key.status === "consumed") throw new Error("A consumed pairing key cannot be revoked.");
      if (key.status !== "revoked") {
        key.status = "revoked";
        key.revokedAt = new Date().toISOString();
        key.sealedDisplaySecret = undefined;
        const transaction = data.enrollmentTransactions.find((candidate) => candidate.pairingKeyId === key.pairingKeyId);
        if (transaction && !["completed", "cancelled", "abandoned"].includes(transaction.state)) {
          transaction.state = "cancelled";
          transaction.cancelledAt = key.revokedAt;
          transaction.setupTokenHash = undefined;
        }
        appendAudit(data, {
          organizationId,
          actor,
          action: "pairing-key.revoke",
          targetType: "pairing-key",
          targetId: pairingKeyId,
          outcome: "succeeded",
        });
      }
      return pairingSummary(key);
    }, {
      organizationId,
      locks: [
        { collection: "pairingKeys", ids: [pairingKeyId] },
        { collection: "enrollmentTransactions" },
        { collection: "audits" },
      ],
    });
  }

  async beginEnrollment(input: DeviceEnrollmentBeginRequest): Promise<DeviceEnrollmentBeginResponse> {
    const request = DeviceEnrollmentBeginRequestSchema.parse(input);
    const snapshot = await this.context.read({
      collections: ["pairingKeys"],
    });
    const candidates = snapshot.pairingKeys.filter((key) =>
      ["available", "reserved"].includes(key.status) && key.secretHash);
    let matched: PairingKeyRecord | undefined;
    for (const candidate of candidates) {
      if (candidate.secretHash && await verifyPairingSecret(request.pairingKey, candidate.secretHash)) {
        matched = candidate;
        break;
      }
    }
    if (!matched) throw new Error("Pairing key is invalid, expired, consumed, or revoked.");

    const proofNonce = randomBytes(32).toString("base64url");
    const now = new Date();
    const proofNonceExpiresAt = new Date(now.getTime() + proofLifetimeMilliseconds).toISOString();
    const leaseExpiresAt = new Date(now.getTime() + setupLeaseMilliseconds).toISOString();
    const transactionId = await this.context.mutate((data) => {
      const key = data.pairingKeys.find((candidate) => candidate.pairingKeyId === matched!.pairingKeyId);
      if (!key) throw new Error("Pairing key is unavailable.");
      if (key.status === "available" && key.expiresAt <= now.toISOString()) {
        key.status = "expired";
        key.sealedDisplaySecret = undefined;
        throw new Error("Pairing key has expired.");
      }
      if (request.requestedRoles) assertSameRoles(key.roles, request.requestedRoles);
      assertAddRoleContinuity(data, key, request);
      const existing = key.reservationTransactionId
        ? data.enrollmentTransactions.find((candidate) => candidate.enrollmentTransactionId === key.reservationTransactionId)
        : undefined;
      if (existing) {
        if (existing.machineCommitment !== request.machineCommitment
          || existing.idempotencyKey !== request.idempotencyKey
          || JSON.stringify(existing.bindingKey.publicJwk) !== JSON.stringify(request.bindingKey.publicJwk)) {
          throw new Error("Pairing key is reserved by another installation.");
        }
        if (existing.state !== "reserved") throw new Error("Enrollment setup has already advanced beyond reservation.");
        existing.proofNonceHash = sha256(proofNonce);
        existing.proofNonceExpiresAt = proofNonceExpiresAt;
        existing.leaseExpiresAt = leaseExpiresAt;
        existing.lastRenewedAt = now.toISOString();
        return existing.enrollmentTransactionId;
      }
      if (key.status !== "available") throw new Error("Pairing key is reserved by another installation.");
      const enrollmentTransactionId = `enr_${randomUUID()}`;
      const transaction = EnrollmentTransactionRecordSchema.parse({
        enrollmentTransactionId,
        pairingKeyId: key.pairingKeyId,
        organizationId: key.organizationId,
        requestedRoles: key.roles,
        existingDeviceId: key.existingDeviceId,
        state: "reserved",
        reservationOwner: request.machineCommitment.slice(0, 24),
        leaseExpiresAt,
        lastRenewedAt: now.toISOString(),
        idempotencyKey: request.idempotencyKey,
        platform: request.platform,
        hostname: request.hostname,
        proposedFriendlyName: request.friendlyName,
        installerVersion: request.installerVersion,
        bindingKey: request.bindingKey,
        machineCommitment: request.machineCommitment,
        machineCommitmentProof: request.machineCommitmentProof,
        assuranceLevel: request.assuranceLevel,
        assuranceEvidence: request.assuranceEvidence,
        reducedAssuranceAcknowledged: request.reducedAssuranceAcknowledged,
        steps: [],
        endpointKeys: {},
        proofNonceHash: sha256(proofNonce),
        proofNonceExpiresAt,
        createdAt: now.toISOString(),
      });
      data.enrollmentTransactions.push(transaction);
      key.status = "reserved";
      key.reservationTransactionId = enrollmentTransactionId;
      appendAudit(data, {
        organizationId: key.organizationId,
        actor: `installer:${request.machineCommitment.slice(0, 16)}`,
        action: "device-enrollment.reserve",
        targetType: "enrollment-transaction",
        targetId: enrollmentTransactionId,
        outcome: "succeeded",
      });
      return enrollmentTransactionId;
    }, {
      organizationId: matched.organizationId,
      locks: [
        { collection: "pairingKeys", ids: [matched.pairingKeyId] },
        { collection: "enrollmentTransactions" },
        { collection: "devices", ids: matched.existingDeviceId ? [matched.existingDeviceId] : [] },
        { collection: "deviceEndpoints" },
        { collection: "audits" },
      ],
    });
    return {
      enrollmentTransactionId: transactionId,
      requestedRoles: matched.roles,
      existingDeviceId: matched.existingDeviceId,
      proofNonce,
      proofNonceExpiresAt,
      leaseExpiresAt,
    };
  }

  async proveEnrollment(
    transactionId: string,
    input: DeviceEnrollmentProofRequest,
  ): Promise<SetupSessionResponse> {
    const snapshot = await enrollmentTransactionForProof(
      this.context,
      transactionId,
      input.nonce,
    );
    assertBindingSignature(snapshot, deviceEnrollmentProofPayload(snapshot.enrollmentTransactionId, input.nonce), input.signature);
    const setupToken = `setup_${randomBytes(32).toString("base64url")}`;
    const finalizeNonce = randomBytes(32).toString("base64url");
    const now = new Date();
    const setupTokenExpiresAt = new Date(now.getTime() + setupTokenLifetimeMilliseconds).toISOString();
    const finalizeNonceExpiresAt = setupTokenExpiresAt;
    const leaseExpiresAt = new Date(now.getTime() + setupLeaseMilliseconds).toISOString();
    await this.context.mutate((data) => {
      const transaction = data.enrollmentTransactions.find((candidate) => candidate.enrollmentTransactionId === transactionId);
      if (!transaction || transaction.state !== "reserved" || transaction.proofNonceHash !== sha256(input.nonce)) {
        throw new Error("Enrollment proof is stale or already used.");
      }
      if (!canTransitionEnrollment(transaction.state, "installing")) throw new Error("Enrollment cannot enter installation.");
      transaction.state = "installing";
      transaction.proofVerifiedAt = now.toISOString();
      transaction.setupTokenHash = sha256(setupToken);
      transaction.setupTokenExpiresAt = setupTokenExpiresAt;
      transaction.finalizeNonceHash = sha256(finalizeNonce);
      transaction.finalizeNonceExpiresAt = finalizeNonceExpiresAt;
      transaction.leaseExpiresAt = leaseExpiresAt;
      transaction.lastRenewedAt = now.toISOString();
    }, {
      organizationId: snapshot.organizationId,
      locks: [{ collection: "enrollmentTransactions", ids: [transactionId] }],
    });
    return { enrollmentTransactionId: transactionId, setupToken, setupTokenExpiresAt, leaseExpiresAt, finalizeNonce, finalizeNonceExpiresAt };
  }

  async renewEnrollment(
    transactionId: string,
    setupToken: string,
    input: DeviceEnrollmentRenewRequest,
  ): Promise<SetupSessionResponse> {
    const request = DeviceEnrollmentRenewRequestSchema.parse(input);
    const snapshot = await setupEnrollmentTransaction(
      this.context, transactionId, setupToken,
    );
    if (snapshot.finalizeNonceHash !== sha256(request.nonce)
      || !snapshot.finalizeNonceExpiresAt
      || snapshot.finalizeNonceExpiresAt <= new Date().toISOString()) {
      throw new Error("Enrollment renewal nonce is invalid or expired.");
    }
    assertBindingSignature(
      snapshot,
      deviceEnrollmentRenewalPayload(snapshot.enrollmentTransactionId, request.nonce),
      request.signature,
    );
    const recentProgress = snapshot.steps.some((step) =>
      step.state === "succeeded"
      && step.completedAt
      && Date.now() - new Date(step.completedAt).getTime() <= setupLeaseMilliseconds);
    if (!recentProgress) throw new Error("Enrollment lease renewal requires recent successful setup progress.");
    const renewedSetupToken = `setup_${randomBytes(32).toString("base64url")}`;
    const finalizeNonce = randomBytes(32).toString("base64url");
    const now = new Date();
    const setupTokenExpiresAt = new Date(now.getTime() + setupTokenLifetimeMilliseconds).toISOString();
    const finalizeNonceExpiresAt = setupTokenExpiresAt;
    const leaseExpiresAt = new Date(now.getTime() + setupLeaseMilliseconds).toISOString();
    await this.context.mutate((data) => {
      const transaction = authenticatedSetupTransaction(data.enrollmentTransactions, transactionId, setupToken);
      transaction.setupTokenHash = sha256(renewedSetupToken);
      transaction.setupTokenExpiresAt = setupTokenExpiresAt;
      transaction.finalizeNonceHash = sha256(finalizeNonce);
      transaction.finalizeNonceExpiresAt = finalizeNonceExpiresAt;
      transaction.leaseExpiresAt = leaseExpiresAt;
      transaction.lastRenewedAt = now.toISOString();
    }, {
      organizationId: snapshot.organizationId,
      locks: [{ collection: "enrollmentTransactions", ids: [transactionId] }],
    });
    return {
      enrollmentTransactionId: transactionId,
      setupToken: renewedSetupToken,
      setupTokenExpiresAt,
      leaseExpiresAt,
      finalizeNonce,
      finalizeNonceExpiresAt,
    };
  }

  async cancelEnrollment(
    transactionId: string,
    setupToken: string,
    input: unknown,
  ): Promise<EnrollmentTransactionRecord> {
    const request = DeviceEnrollmentCancelRequestSchema.parse(input);
    const snapshot = await setupEnrollmentTransaction(
      this.context, transactionId, setupToken,
    );
    return this.context.mutate(
      (data) => cancelEnrollmentTransaction(data, transactionId, `installer:${transactionId}`, request.reason),
      {
        organizationId: snapshot.organizationId,
        locks: [
          { collection: "enrollmentTransactions", ids: [transactionId] },
          { collection: "pairingKeys", ids: [snapshot.pairingKeyId] },
        ],
      },
    );
  }

  async cancelEnrollmentWithBinding(
    transactionId: string,
    input: DeviceEnrollmentBindingCancelRequest,
  ): Promise<EnrollmentTransactionRecord> {
    const request = DeviceEnrollmentBindingCancelRequestSchema.parse(input);
    const snapshot = (await this.context.read({
      collections: ["enrollmentTransactions"],
    })).enrollmentTransactions.find(
      (candidate) => candidate.enrollmentTransactionId === transactionId,
    );
    if (!snapshot) throw new Error("Enrollment transaction cannot be released.");
    assertBindingSignature(
      snapshot,
      deviceEnrollmentCancellationPayload(transactionId, request.reason),
      request.bindingSignature,
    );
    return this.context.mutate((data) => {
      const transaction = data.enrollmentTransactions.find(
        (candidate) => candidate.enrollmentTransactionId === transactionId,
      );
      if (!transaction) {
        throw new Error("Enrollment transaction cannot be released.");
      }
      assertBindingSignature(
        transaction,
        deviceEnrollmentCancellationPayload(transactionId, request.reason),
        request.bindingSignature,
      );
      if (transaction.state === "cancelled") {
        return EnrollmentTransactionRecordSchema.parse(transaction);
      }
      return cancelEnrollmentTransaction(
        data,
        transactionId,
        `device-binding:${transactionId}`,
        request.reason,
      );
    }, {
      organizationId: snapshot.organizationId,
      locks: [
        { collection: "enrollmentTransactions", ids: [transactionId] },
        { collection: "pairingKeys", ids: [snapshot.pairingKeyId] },
      ],
    });
  }

  async releaseEnrollmentReservation(
    organizationId: string,
    transactionId: string,
    actor: string,
    reason?: string,
  ): Promise<EnrollmentTransactionRecord | undefined> {
    return this.context.mutate((data) => {
      const transaction = data.enrollmentTransactions.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.enrollmentTransactionId === transactionId);
      if (!transaction) return undefined;
      return cancelEnrollmentTransaction(data, transactionId, actor, reason);
    }, {
      organizationId,
      locks: [
        { collection: "enrollmentTransactions", ids: [transactionId] },
        { collection: "pairingKeys" },
      ],
    });
  }

  async updateEnrollmentStep(
    transactionId: string,
    setupToken: string,
    step: EnrollmentStepName,
    input: EnrollmentStepUpdate,
  ): Promise<EnrollmentTransactionRecord> {
    const update = EnrollmentStepUpdateSchema.parse(input);
    const snapshot = await setupEnrollmentTransaction(
      this.context, transactionId, setupToken,
    );
    return this.context.mutate((data) => {
      const transaction = authenticatedSetupTransaction(data.enrollmentTransactions, transactionId, setupToken);
      const now = new Date();
      const result = {
        step,
        ...update,
        completedAt: update.state === "succeeded" ? now.toISOString() : undefined,
      };
      const existing = transaction.steps.findIndex((candidate) => candidate.step === step);
      if (existing >= 0) transaction.steps[existing] = result;
      else transaction.steps.push(result);
      const required = requiredSteps(transaction.requestedRoles);
      if (transaction.state === "installing"
        && [...required].filter((name) => name !== "health_verified")
          .every((name) => transaction.steps.some((candidate) => candidate.step === name && candidate.state === "succeeded"))) {
        transaction.state = "verifying";
      }
      if (update.state === "succeeded") {
        transaction.lastRenewedAt = now.toISOString();
        transaction.leaseExpiresAt = new Date(now.getTime() + setupLeaseMilliseconds).toISOString();
      }
      return EnrollmentTransactionRecordSchema.parse(transaction);
    }, {
      organizationId: snapshot.organizationId,
      locks: [{ collection: "enrollmentTransactions", ids: [transactionId] }],
    });
  }

  async finalizeEnrollment(
    transactionId: string,
    setupToken: string,
    input: DeviceEnrollmentFinalizeRequest,
  ): Promise<DeviceEnrollmentFinalizeResponse> {
    const request = DeviceEnrollmentFinalizeRequestSchema.parse(input);
    const snapshot = await setupEnrollmentTransaction(
      this.context, transactionId, setupToken,
    );
    if (snapshot.state !== "verifying") throw new Error("Enrollment is not ready for finalization.");
    if (snapshot.finalizeNonceHash !== sha256(request.bindingNonce)
      || !snapshot.finalizeNonceExpiresAt
      || snapshot.finalizeNonceExpiresAt <= new Date().toISOString()) {
      throw new Error("Finalization nonce is invalid or expired.");
    }
    assertBindingSignature(
      snapshot,
      deviceEnrollmentFinalizationPayload(snapshot.enrollmentTransactionId, request.bindingNonce),
      request.bindingSignature,
    );
    validateFinalization(snapshot, request);
    return this.context.mutate((data) => {
      const transaction = authenticatedSetupTransaction(data.enrollmentTransactions, transactionId, setupToken);
      if (transaction.state !== "verifying") throw new Error("Enrollment finalization is stale.");
      validateFinalization(transaction, request);
      const now = new Date().toISOString();
      const device = activateDevice(data, transaction, request, now);
      const endpoints = activateEndpoints(data, device, transaction, request, now);
      const key = data.pairingKeys.find((candidate) => candidate.pairingKeyId === transaction.pairingKeyId);
      if (!key || key.status !== "reserved") throw new Error("Pairing reservation is unavailable.");
      if (!canTransitionEnrollment(transaction.state, "finalizing")) throw new Error("Enrollment cannot finalize.");
      transaction.state = "finalizing";
      transaction.endpointKeys = request.endpointKeys;
      transaction.state = "completed";
      transaction.completedDeviceId = device.deviceId;
      transaction.completedAt = now;
      transaction.setupTokenHash = undefined;
      key.status = "consumed";
      key.consumedAt = now;
      key.sealedDisplaySecret = undefined;
      appendAudit(data, {
        organizationId: transaction.organizationId,
        actor: `device:${device.deviceId}`,
        action: "device-enrollment.complete",
        targetType: "device",
        targetId: device.deviceId,
        outcome: "succeeded",
      });
      return { device: DeviceRecordSchema.parse(device), endpoints: endpoints.map((endpoint) => DeviceEndpointRecordSchema.parse(endpoint)) };
    }, {
      organizationId: snapshot.organizationId,
      locks: [
        { collection: "enrollmentTransactions", ids: [transactionId] },
        { collection: "pairingKeys", ids: [snapshot.pairingKeyId] },
        { collection: "devices", ids: snapshot.existingDeviceId ? [snapshot.existingDeviceId] : [] },
        { collection: "deviceEndpoints" },
        { collection: "agents" },
        { collection: "deviceReleaseStates" },
        { collection: "audits" },
      ],
    });
  }

  async createDecommission(
    organizationId: string,
    deviceId: string,
    input: unknown,
    actor: string,
  ): Promise<DecommissionRequest> {
    const request = DecommissionCreateRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const device = data.devices.find((candidate) => candidate.organizationId === organizationId && candidate.deviceId === deviceId);
      if (!device || !["active", "decommission_pending"].includes(device.lifecycleState)) throw new Error("Device is unavailable.");
      if (request.endpointId && !data.deviceEndpoints.some((endpoint) =>
        endpoint.organizationId === organizationId && endpoint.deviceId === deviceId && endpoint.endpointId === request.endpointId)) {
        throw new Error("Endpoint is not part of this Device.");
      }
      const active = data.decommissionRequests.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.deviceId === deviceId
        && !["cancelled", "revoked", "failed"].includes(candidate.state));
      if (active) return active;
      const now = new Date().toISOString();
      const decommission = DecommissionRequestSchema.parse({
        decommissionRequestId: `dcm_${randomUUID()}`,
        organizationId,
        deviceId,
        endpointId: request.endpointId,
        mode: request.mode,
        removeWorktrees: request.removeWorktrees,
        removeMetadata: request.removeMetadata,
        state: request.mode === "drain" ? "draining" : "requested",
        requestedBy: actor,
        requestedAt: now,
        updatedAt: now,
      });
      data.decommissionRequests.push(decommission);
      if (!request.endpointId) {
        device.lifecycleState = "decommission_pending";
        device.decommissionRequestId = decommission.decommissionRequestId;
      }
      for (const endpoint of data.deviceEndpoints) {
        if (endpoint.deviceId === deviceId && (!request.endpointId || endpoint.endpointId === request.endpointId)) {
          endpoint.lifecycleState = "decommission_pending";
          endpoint.decommissionRequestId = decommission.decommissionRequestId;
          const agent = data.agents.find((candidate) => candidate.id === endpoint.endpointId);
          if (agent) agent.lifecycleState = "decommission_pending";
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: `device.decommission.${request.mode}`,
        targetType: request.endpointId ? "endpoint" : "device",
        targetId: request.endpointId ?? deviceId,
        outcome: "succeeded",
      });
      return decommission;
    }, {
      organizationId,
      locks: [
        { collection: "devices", ids: [deviceId] },
        { collection: "deviceEndpoints" },
        { collection: "agents" },
        { collection: "decommissionRequests" },
        { collection: "audits" },
      ],
    });
  }

  async authorizeSelfDecommission(
    input: DeviceSelfDecommissionRequest,
  ): Promise<DeviceSelfDecommissionRequest> {
    const request = DeviceSelfDecommissionRequestSchema.parse(input);
    return this.context.mutate((data) => {
      const device = data.devices.find((candidate) =>
        candidate.organizationId === request.organizationId
        && candidate.deviceId === request.deviceId
        && candidate.lifecycleState === "active"
        && candidate.identityState === "bound"
        && candidate.bindingKey);
      if (!device?.bindingKey) {
        throw new Error("The Device is unavailable for local decommission.");
      }
      const requestedAt = Date.parse(request.timestamp);
      if (!Number.isFinite(requestedAt)
        || Math.abs(Date.now() - requestedAt) > 5 * 60_000) {
        throw new Error(
          "The local decommission request timestamp is outside the allowed window.",
        );
      }
      if (request.endpointId && !data.deviceEndpoints.some((endpoint) =>
        endpoint.organizationId === request.organizationId
        && endpoint.deviceId === request.deviceId
        && endpoint.endpointId === request.endpointId
        && endpoint.lifecycleState === "active")) {
        throw new Error("The selected endpoint is unavailable on this Device.");
      }
      const nonceHash = secretHash(
        `${request.deviceId}:self-decommission:${request.nonce}`,
      );
      if (data.usedAgentNonces.some((nonce) =>
        nonce.organizationId === request.organizationId
        && nonce.agentId === request.deviceId
        && nonce.nonceHash === nonceHash)) {
        throw new Error("The local decommission request nonce was already used.");
      }
      const publicKey = createPublicKey({
        key: device.bindingKey.publicJwk as JsonWebKey,
        format: "jwk",
      });
      const { signature, ...proof } = request;
      if (!verify(
        "sha256",
        Buffer.from(deviceSelfDecommissionProof(proof)),
        publicKey,
        Buffer.from(signature, "base64url"),
      )) {
        throw new Error("The local decommission Device proof is invalid.");
      }
      const now = new Date().toISOString();
      data.usedAgentNonces.push({
        organizationId: request.organizationId,
        agentId: request.deviceId,
        nonceHash,
        usedAt: now,
      });
      data.usedAgentNonces = data.usedAgentNonces.filter((nonce) =>
        nonce.usedAt > new Date(Date.now() - 24 * 60 * 60_000).toISOString());
      appendAudit(data, {
        organizationId: request.organizationId,
        actor: `device:${request.deviceId}`,
        action: "device.decommission.local-authorize",
        targetType: request.endpointId ? "endpoint" : "device",
        targetId: request.endpointId ?? request.deviceId,
        outcome: "succeeded",
      });
      return request;
    }, {
      organizationId: request.organizationId,
      locks: [
        { collection: "devices", ids: [request.deviceId] },
        {
          collection: "deviceEndpoints",
          ids: request.endpointId ? [request.endpointId] : [],
        },
        { collection: "usedAgentNonces" },
        { collection: "audits" },
      ],
    });
  }

  async cancelDecommission(organizationId: string, requestId: string, actor: string): Promise<DecommissionRequest | undefined> {
    return this.context.mutate((data) => {
      const request = data.decommissionRequests.find((candidate) =>
        candidate.organizationId === organizationId && candidate.decommissionRequestId === requestId);
      if (!request) return undefined;
      if (!canTransitionDecommission(request.state, "cancelled")) throw new Error("Decommission can no longer be cancelled.");
      request.state = "cancelled";
      request.updatedAt = new Date().toISOString();
      restoreCancelledDecommission(data, request);
      appendAudit(data, {
        organizationId,
        actor,
        action: "device.decommission.cancel",
        targetType: "decommission-request",
        targetId: requestId,
        outcome: "succeeded",
      });
      return request;
    }, {
      organizationId,
      locks: [
        { collection: "decommissionRequests", ids: [requestId] },
        { collection: "devices" },
        { collection: "deviceEndpoints" },
        { collection: "agents" },
        { collection: "audits" },
      ],
    });
  }

  async reportDecommission(
    agent: AgentInventory,
    requestId: string,
    input: DecommissionAgentUpdate,
  ): Promise<DecommissionRequest | DecommissionCleanupAuthorization | undefined> {
    const update = DecommissionAgentUpdateSchema.parse(input);
    return this.context.mutate((data) => {
      const request = data.decommissionRequests.find((candidate) =>
        candidate.organizationId === agent.organizationId
        && candidate.decommissionRequestId === requestId);
      if (!request) return undefined;
      const agentEndpoint = data.deviceEndpoints.find((endpoint) =>
        endpoint.endpointId === agent.id
        && endpoint.deviceId === request.deviceId
        && (!request.endpointId || request.endpointId === endpoint.endpointId));
      if (!agentEndpoint) throw new Error("Agent is not authorized to report this decommission.");
      if (!["requested", "draining"].includes(request.state)) {
        throw new Error("Decommission status is already terminal or awaiting no further agent report.");
      }
      const now = new Date().toISOString();
      request.progress = update.progress;
      request.updatedAt = now;
      if (update.state === "failed") {
        if (!canTransitionDecommission(request.state, "failed")) throw new Error("Decommission cannot fail from its current state.");
        request.state = "failed";
        request.failureDetail = update.failureDetail;
        appendAudit(data, {
          organizationId: agent.organizationId,
          actor: agent.id,
          action: "device.decommission.failed",
          targetType: "decommission-request",
          targetId: requestId,
          reason: update.failureDetail,
          outcome: "failed",
        });
        return DecommissionRequestSchema.parse(request);
      }
      if (!canTransitionDecommission(request.state, "ready_for_revocation")) {
        throw new Error("Decommission cannot enter revocation from its current state.");
      }
      request.state = "ready_for_revocation";
      const revokedEndpointIds = revokeDecommissionTarget(data, request, now);
      if (!canTransitionDecommission(request.state, "revoked")) throw new Error("Decommission cannot be revoked.");
      request.state = "revoked";
      request.updatedAt = now;
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: "device.decommission.revoke",
        targetType: request.endpointId ? "endpoint" : "device",
        targetId: request.endpointId ?? request.deviceId,
        outcome: "succeeded",
      });
      const authorization: DecommissionCleanupAuthorization = {
        decommissionRequestId: request.decommissionRequestId,
        authorized: true,
        removeWorktrees: request.removeWorktrees,
        removeMetadata: request.removeMetadata,
        revokedEndpointIds,
      };
      const lifecycleCommand = data.commands.find((command) =>
        command.organizationId === agent.organizationId
        && command.leasedBy === agent.id
        && command.envelope.payload.type === "device.decommission"
        && command.envelope.payload.data.decommissionRequestId === request.decommissionRequestId
        && ["leased", "acknowledged", "running"].includes(command.state));
      if (lifecycleCommand) {
        lifecycleCommand.state = "succeeded";
        lifecycleCommand.message = "Broker revoked endpoint credentials and authorized local cleanup.";
        lifecycleCommand.result = authorization;
        lifecycleCommand.updatedAt = now;
        lifecycleCommand.leaseExpiresAt = undefined;
        appendCommandAttempt(data, lifecycleCommand, "succeeded", lifecycleCommand.message);
      }
      return authorization;
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "decommissionRequests", ids: [requestId] },
        { collection: "devices" },
        { collection: "deviceEndpoints", ids: [agent.id] },
        { collection: "agents", ids: [agent.id] },
        { collection: "accessTokens" },
        { collection: "commands" },
        { collection: "audits" },
      ],
    });
  }

  async forceRemoveDevice(organizationId: string, deviceId: string, actor: string): Promise<DeviceRecord | undefined> {
    return this.context.mutate((data) => {
      const device = data.devices.find((candidate) => candidate.organizationId === organizationId && candidate.deviceId === deviceId);
      if (!device) return undefined;
      const now = new Date().toISOString();
      device.lifecycleState = "revoked";
      device.healthState = "stale";
      for (const endpoint of data.deviceEndpoints.filter((candidate) => candidate.deviceId === deviceId)) {
        endpoint.lifecycleState = "revoked";
        endpoint.healthState = "stale";
        endpoint.readinessState = "not_ready";
        const agent = data.agents.find((candidate) => candidate.id === endpoint.endpointId);
        if (agent) {
          agent.status = "revoked";
          agent.revokedAt = now;
          agent.lifecycleState = "revoked";
        }
      }
      data.accessTokens = data.accessTokens.filter((token) => !device.endpointIds.includes(token.agentId));
      appendAudit(data, {
        organizationId,
        actor,
        action: "device.force-remove",
        targetType: "device",
        targetId: deviceId,
        reason: "Stale/offline Device was administratively revoked; local deletion is not asserted.",
        outcome: "succeeded",
      });
      return DeviceRecordSchema.parse(device);
    }, {
      organizationId,
      locks: [
        { collection: "devices", ids: [deviceId] },
        { collection: "deviceEndpoints" },
        { collection: "agents" },
        { collection: "accessTokens" },
        { collection: "audits" },
      ],
    });
  }

}
