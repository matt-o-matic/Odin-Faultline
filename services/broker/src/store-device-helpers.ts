import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { promisify } from "node:util";
import {
  AgentInventorySchema,
  DeviceEndpointRecordSchema,
  DeviceRecordSchema,
  EnrollmentTransactionRecordSchema,
  PairingKeySummarySchema,
  canTransitionEnrollment,
  configuredEngineAttention,
  negotiateContractVersion,
  type DecommissionRequest,
  type AgentInventory,
  type DeviceEnrollmentBeginRequest,
  type DeviceEnrollmentFinalizeRequest,
  type DeviceEndpointRecord,
  type DeviceHealthState,
  type DeviceRecord,
  type DeviceRole,
  type EngineAttention,
  type EnrollmentStepName,
  type EnrollmentTransactionRecord,
  type PairingKeyRecord,
  type PairingKeySummary,
} from "@faultline/contracts";
import { appendAudit, type AgentRecord, type BrokerData } from "./store-data.js";
import type { StoreContext } from "./store-context.js";

const scryptAsync = promisify(scrypt);

export function pairingSummary(key: PairingKeyRecord): PairingKeySummary {
  return PairingKeySummarySchema.parse(key);
}

export function projectDevices(
  data: BrokerData,
  organizationId: string,
  options?: { includeTerminal?: boolean },
): Array<DeviceRecord & { endpoints: DeviceEndpointRecord[]; engineAttention?: EngineAttention & { agentId: string } }> {
  const cutoff = Date.now() - 45_000;
  const agents = new Map(data.agents
    .filter((agent) => agent.organizationId === organizationId)
    .map((agent) => [agent.id, agent]));
  const connected = new Set(data.agentSessions
    .filter((session) =>
      session.organizationId === organizationId
      && session.state === "active"
      && Date.parse(session.lastHeartbeatAt) >= cutoff)
    .map((session) => session.agentId));
  const attention = deviceEngineAttention(data, organizationId);
  return data.devices
    .filter((device) => device.organizationId === organizationId)
    .filter((device) => options?.includeTerminal
      || !["decommissioned", "revoked"].includes(device.lifecycleState))
    .map((device) => projectDeviceConnectivity(
      device,
      data.deviceEndpoints.filter((endpoint) =>
        endpoint.deviceId === device.deviceId).map((endpoint) => ({
          ...endpoint,
          installedVersion: data.observedStates.find((state) =>
            state.organizationId === organizationId
            && state.agentId === endpoint.endpointId)?.update?.currentVersion
            ?? endpoint.installedVersion,
        })),
      agents,
      connected,
      attention,
    ))
    .sort((left, right) => left.friendlyName.localeCompare(right.friendlyName));
}

function deviceEngineAttention(data: BrokerData, organizationId: string): Map<string, EngineAttention> {
  const configuration = data.repositoryDesiredStates
    .filter((revision) => revision.organizationId === organizationId)
    .sort((left, right) => right.authoredAt.localeCompare(left.authoredAt)
      || right.revisionId.localeCompare(left.revisionId))[0]?.configuration;
  const attention = new Map<string, EngineAttention>();
  for (const station of configuration?.stations ?? []) {
    const agent = data.agents.find((candidate) => candidate.id === station.stationId
      && candidate.organizationId === organizationId);
    if (agent?.type !== "developer") continue;
    const issue = configuredEngineAttention(station.engineSettings,
      data.observedStates.find((state) => state.agentId === agent.id
        && state.organizationId === organizationId));
    if (issue) attention.set(agent.id, issue);
  }
  return attention;
}

export function projectDeviceConnectivity(
  device: DeviceRecord,
  endpoints: DeviceEndpointRecord[],
  agents: ReadonlyMap<string, AgentInventory>,
  connected: ReadonlySet<string>,
  engineAttention: ReadonlyMap<string, EngineAttention> = new Map(),
): DeviceRecord & { endpoints: DeviceEndpointRecord[]; engineAttention?: EngineAttention & { agentId: string } } {
  const projectedEndpoints = endpoints.map((endpoint) => {
    if (endpoint.lifecycleState !== "active") return { ...endpoint };
    const agent = agents.get(endpoint.endpointId);
    const online = agent?.status === "active"
      && connected.has(endpoint.endpointId);
    const attention = online && engineAttention.has(endpoint.endpointId);
    return {
      ...endpoint,
      healthState: online
        ? attention ? "degraded" as const : agent.healthState ?? endpoint.healthState
        : "offline" as const,
      readinessState: online
        ? attention ? "not_ready" as const : agent.readinessState ?? endpoint.readinessState
        : "not_ready" as const,
      lastSeenAt: latestTimestamp(
        endpoint.lastSeenAt,
        agent?.lastHeartbeatAt,
      ),
    };
  });
  const activeEndpoints = projectedEndpoints.filter((endpoint) =>
    endpoint.lifecycleState === "active");
  const affected = activeEndpoints.find((endpoint) =>
    connected.has(endpoint.endpointId) && engineAttention.has(endpoint.endpointId));
  return {
    ...device,
    ...(affected ? { engineAttention: {
      ...engineAttention.get(affected.endpointId)!, agentId: affected.endpointId,
    } } : {}),
    healthState: device.lifecycleState === "active"
      ? aggregateDeviceHealth(activeEndpoints)
      : device.healthState,
    lastSeenAt: latestTimestamp(
      device.lastSeenAt,
      ...projectedEndpoints.map((endpoint) => endpoint.lastSeenAt),
    ),
    endpoints: projectedEndpoints,
  };
}

function aggregateDeviceHealth(
  endpoints: DeviceEndpointRecord[],
): DeviceHealthState {
  if (!endpoints.length) return "unknown";
  if (endpoints.every((endpoint) =>
    endpoint.healthState === "offline"
    || endpoint.healthState === "stale")) {
    return "offline";
  }
  if (endpoints.some((endpoint) => endpoint.healthState === "unhealthy")) {
    return "unhealthy";
  }
  if (endpoints.some((endpoint) =>
    endpoint.healthState !== "healthy"
    || endpoint.readinessState !== "ready")) {
    return "degraded";
  }
  return "healthy";
}

function latestTimestamp(
  ...values: Array<string | undefined>
): string | undefined {
  return values
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => right.localeCompare(left))[0];
}

export function cancelEnrollmentTransaction(
  data: BrokerData,
  transactionId: string,
  actor: string,
  reason?: string,
): EnrollmentTransactionRecord {
  const transaction = data.enrollmentTransactions.find((candidate) =>
    candidate.enrollmentTransactionId === transactionId);
  if (!transaction || !canTransitionEnrollment(transaction.state, "cancelled")) {
    throw new Error("Enrollment transaction cannot be released.");
  }
  const now = new Date().toISOString();
  transaction.state = "cancelled";
  transaction.cancelledAt = now;
  transaction.failureDetail = reason;
  transaction.setupTokenHash = undefined;
  transaction.setupTokenExpiresAt = undefined;
  transaction.finalizeNonceHash = undefined;
  transaction.finalizeNonceExpiresAt = undefined;
  const key = data.pairingKeys.find((candidate) => candidate.pairingKeyId === transaction.pairingKeyId);
  if (key?.status === "reserved" && key.reservationTransactionId === transactionId) {
    key.reservationTransactionId = undefined;
    if (key.expiresAt > now) {
      key.status = "available";
    } else {
      key.status = "expired";
      key.sealedDisplaySecret = undefined;
    }
  }
  appendAudit(data, {
    organizationId: transaction.organizationId,
    actor,
    action: "device-enrollment.cancel",
    targetType: "enrollment-transaction",
    targetId: transactionId,
    reason,
    outcome: "succeeded",
  });
  return EnrollmentTransactionRecordSchema.parse(transaction);
}

export function assertSameRoles(expected: DeviceRole[], actual: DeviceRole[]): void {
  const normalized = (roles: DeviceRole[]) => [...roles].sort().join(",");
  if (normalized(expected) !== normalized(actual)) throw new Error("Requested roles do not match the pairing key.");
}

export function assertAddRoleContinuity(
  data: BrokerData,
  key: PairingKeyRecord,
  request: DeviceEnrollmentBeginRequest,
): void {
  if (request.existingDeviceId !== key.existingDeviceId) {
    throw new Error(
      key.existingDeviceId
        ? "Add-role authorization does not target the installed Device."
        : "This pairing key is for a new Device, not an installed Device.",
    );
  }
  if (!key.existingDeviceId) return;
  const device = data.devices.find((candidate) =>
    candidate.organizationId === key.organizationId
    && candidate.deviceId === key.existingDeviceId);
  if (!device || device.lifecycleState !== "active" || device.identityState !== "bound"
    || !device.bindingKey || !device.machineCommitment) {
    throw new Error("Existing Device cannot accept an add-role enrollment; re-enrollment is required.");
  }
  if (JSON.stringify(device.bindingKey.publicJwk) !== JSON.stringify(request.bindingKey.publicJwk)
    || device.machineCommitment !== request.machineCommitment) {
    throw new Error("Add-role enrollment does not match the existing Device identity.");
  }
  const installedRoles = new Set(data.deviceEndpoints
    .filter((endpoint) => endpoint.deviceId === device.deviceId && endpoint.lifecycleState === "active")
    .map((endpoint) => endpoint.role));
  if (key.roles.some((role) => installedRoles.has(role))) {
    throw new Error("Pairing key requests a role already active on the existing Device.");
  }
}

export function assertBindingSignature(
  transaction: EnrollmentTransactionRecord,
  payload: string,
  signature: string,
): void {
  const publicKey = createPublicKey({ key: transaction.bindingKey.publicJwk as JsonWebKey, format: "jwk" });
  const valid = verify("sha256", Buffer.from(payload, "utf8"), publicKey, Buffer.from(signature, "base64url"));
  if (!valid) throw new Error("Device binding proof is invalid.");
}

export function authenticatedSetupTransaction(
  transactions: EnrollmentTransactionRecord[],
  transactionId: string,
  setupToken: string,
): EnrollmentTransactionRecord {
  const transaction = transactions.find((candidate) => candidate.enrollmentTransactionId === transactionId);
  const now = new Date().toISOString();
  if (!transaction?.setupTokenHash || transaction.setupTokenHash !== sha256(setupToken)
    || !transaction.setupTokenExpiresAt || transaction.setupTokenExpiresAt <= now
    || transaction.leaseExpiresAt <= now
    || !["installing", "verifying"].includes(transaction.state)) {
    throw new Error("Setup authorization is invalid or expired.");
  }
  return transaction;
}

export async function enrollmentTransactionForProof(
  context: StoreContext,
  transactionId: string,
  nonce: string,
): Promise<EnrollmentTransactionRecord> {
  const transaction = (await context.read({
    collections: ["enrollmentTransactions"],
  })).enrollmentTransactions.find((candidate) =>
    candidate.enrollmentTransactionId === transactionId);
  const now = new Date().toISOString();
  if (
    !transaction
    || transaction.state !== "reserved"
    || transaction.leaseExpiresAt <= now
    || !transaction.proofNonceExpiresAt
    || transaction.proofNonceExpiresAt <= now
    || transaction.proofNonceHash !== sha256(nonce)
  ) {
    throw new Error("Enrollment proof is invalid, expired, or already used.");
  }
  return transaction;
}

export async function setupEnrollmentTransaction(
  context: StoreContext,
  transactionId: string,
  setupToken: string,
): Promise<EnrollmentTransactionRecord> {
  return authenticatedSetupTransaction(
    (await context.read({
      collections: ["enrollmentTransactions"],
    })).enrollmentTransactions,
    transactionId,
    setupToken,
  );
}

export async function expirePairingKeys(
  context: StoreContext,
  organizationId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await context.mutate((data) => {
    for (const key of data.pairingKeys) {
      if (key.status === "available" && key.expiresAt <= now) {
        key.status = "expired";
        key.sealedDisplaySecret = undefined;
      }
    }
  }, {
    organizationId,
    locks: [{ collection: "pairingKeys" }],
  });
}

export function pairingDisplaySecret(context: StoreContext): string {
  const secret = context.pairingDisplaySecret;
  if (!secret || secret.length < 32) {
    throw new Error(
      "FAULTLINE_PAIRING_DISPLAY_SECRET must contain at least 32 characters.",
    );
  }
  return secret;
}

export function requiredSteps(roles: DeviceRole[]): Set<EnrollmentStepName> {
  const steps = new Set<EnrollmentStepName>(["manager_installed", "supervision_configured", "health_verified"]);
  if (roles.includes("developer")) steps.add("developer_installed");
  if (roles.includes("intake")) steps.add("intake_installed");
  return steps;
}

export function validateFinalization(
  transaction: EnrollmentTransactionRecord,
  request: DeviceEnrollmentFinalizeRequest,
): void {
  for (const step of requiredSteps(transaction.requestedRoles)) {
    if (!transaction.steps.some((candidate) => candidate.step === step && candidate.state === "succeeded")) {
      throw new Error(`Required setup step ${step} has not succeeded.`);
    }
  }
  for (const role of transaction.requestedRoles) {
    const key = request.endpointKeys[role];
    const health = request.endpointHealth[role];
    if (!key || !health?.healthy) throw new Error(`Role ${role} is missing a healthy endpoint proof.`);
    createPublicKey({ key: key.publicJwk as JsonWebKey, format: "jwk" });
    const compatibility = negotiateContractVersion(health.supportedContractVersions);
    if (!compatibility.compatible) throw new Error(compatibility.reason);
  }
  const supportedRoles: DeviceRole[] = ["developer", "intake"];
  const unexpectedRoles = supportedRoles.filter((role) =>
    !transaction.requestedRoles.includes(role) && Boolean(request.endpointKeys[role] || request.endpointHealth[role]));
  if (unexpectedRoles.length) throw new Error(`Finalization supplied unauthorized role ${unexpectedRoles[0]}.`);
}

export function activateDevice(
  data: BrokerData,
  transaction: EnrollmentTransactionRecord,
  request: DeviceEnrollmentFinalizeRequest,
  now: string,
): DeviceRecord {
  if (transaction.existingDeviceId) {
    const existing = data.devices.find((candidate) =>
      candidate.organizationId === transaction.organizationId && candidate.deviceId === transaction.existingDeviceId);
    if (!existing || existing.lifecycleState !== "active"
      || existing.identityState !== "bound"
      || JSON.stringify(existing.bindingKey?.publicJwk) !== JSON.stringify(transaction.bindingKey.publicJwk)
      || existing.machineCommitment !== transaction.machineCommitment) {
      throw new Error("Existing Device is unavailable or failed add-role continuity validation.");
    }
    return existing;
  }
  const versions = transaction.requestedRoles.map((role) => request.endpointHealth[role]!.installedVersion);
  const currentReleaseVersion = versions.every((version) => version === versions[0]) ? versions[0]! : transaction.installerVersion;
  const device = DeviceRecordSchema.parse({
    deviceId: `dvc_${randomUUID()}`,
    organizationId: transaction.organizationId,
    hostname: transaction.hostname,
    friendlyName: transaction.proposedFriendlyName,
    platform: transaction.platform,
    assuranceLevel: transaction.assuranceLevel,
    assuranceProvider: transaction.assuranceEvidence.provider,
    assuranceEvidence: transaction.assuranceEvidence,
    reducedAssuranceAcknowledgedAt: transaction.assuranceLevel === "reduced" ? now : undefined,
    reducedAssuranceAcknowledgedBy: transaction.assuranceLevel === "reduced" ? transaction.reservationOwner : undefined,
    bindingKey: transaction.bindingKey,
    machineCommitment: transaction.machineCommitment,
    lifecycleState: "active",
    healthState: "healthy",
    endpointIds: [],
    currentReleaseVersion,
    rolloutRing: "stable",
    enrolledAt: now,
    lastSeenAt: now,
  });
  data.devices.push(device);
  return device;
}

export function activateEndpoints(
  data: BrokerData,
  device: DeviceRecord,
  transaction: EnrollmentTransactionRecord,
  request: DeviceEnrollmentFinalizeRequest,
  now: string,
): DeviceEndpointRecord[] {
  const endpoints: DeviceEndpointRecord[] = [];
  for (const role of transaction.requestedRoles) {
    if (data.deviceEndpoints.some((endpoint) => endpoint.deviceId === device.deviceId && endpoint.role === role)) {
      throw new Error(`Role ${role} is already installed on this Device.`);
    }
    const health = request.endpointHealth[role]!;
    const key = request.endpointKeys[role]!;
    const compatibility = negotiateContractVersion(health.supportedContractVersions);
    if (!compatibility.compatible) throw new Error(compatibility.reason);
    const endpointId = `${role === "intake" ? "mon" : "dev"}_${randomUUID()}` as const;
    const endpoint = DeviceEndpointRecordSchema.parse({
      endpointId,
      deviceId: device.deviceId,
      organizationId: transaction.organizationId,
      role,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      credential: key,
      owningUserLabel: health.owningUserLabel,
      capabilities: health.capabilities,
      installedVersion: health.installedVersion,
      lastSeenAt: now,
    });
    const inventory = AgentInventorySchema.parse({
      id: endpointId,
      deviceId: device.deviceId,
      organizationId: transaction.organizationId,
      type: role === "intake" ? "monitor" : "developer",
      role,
      displayName: `${device.friendlyName} ${role === "intake" ? "Intake" : "Developer"}`,
      platform: transaction.platform,
      capabilities: health.capabilities,
      supportedContractVersions: health.supportedContractVersions,
      negotiatedContractVersion: compatibility.selectedVersion,
      status: "active",
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      owningUserLabel: health.owningUserLabel,
      installedVersion: health.installedVersion,
      enrolledAt: now,
      lastHeartbeatAt: now,
    });
    const agent: AgentRecord = {
      ...inventory,
      publicKeyJwk: key.publicJwk as JsonWebKey,
      keyAlgorithm: key.algorithm,
      keyId: key.publicJwk.kid,
      activatedAt: now,
    };
    data.deviceEndpoints.push(endpoint);
    data.agents.push(agent);
    device.endpointIds.push(endpointId);
    endpoints.push(endpoint);
  }
  return endpoints;
}

export function restoreCancelledDecommission(data: BrokerData, request: DecommissionRequest): void {
  const device = data.devices.find((candidate) => candidate.deviceId === request.deviceId);
  if (device && !request.endpointId) {
    device.lifecycleState = "active";
    device.decommissionRequestId = undefined;
  }
  for (const endpoint of data.deviceEndpoints) {
    if (endpoint.deviceId === request.deviceId && (!request.endpointId || endpoint.endpointId === request.endpointId)) {
      endpoint.lifecycleState = "active";
      endpoint.decommissionRequestId = undefined;
      const agent = data.agents.find((candidate) => candidate.id === endpoint.endpointId);
      if (agent) agent.lifecycleState = "active";
    }
  }
}

export function revokeDecommissionTarget(
  data: BrokerData,
  request: DecommissionRequest,
  now: string,
): string[] {
  const device = data.devices.find((candidate) =>
    candidate.organizationId === request.organizationId
    && candidate.deviceId === request.deviceId);
  if (!device) throw new Error("Decommission Device no longer exists.");
  const targets = data.deviceEndpoints.filter((endpoint) =>
    endpoint.deviceId === request.deviceId
    && (!request.endpointId || endpoint.endpointId === request.endpointId));
  if (!targets.length) throw new Error("Decommission target has no endpoints.");
  for (const endpoint of targets) {
    endpoint.lifecycleState = "decommissioned";
    endpoint.healthState = "stale";
    endpoint.readinessState = "not_ready";
    endpoint.decommissionRequestId = request.decommissionRequestId;
    const agent = data.agents.find((candidate) => candidate.id === endpoint.endpointId);
    if (agent) {
      agent.status = "revoked";
      agent.lifecycleState = "decommissioned";
      agent.healthState = "stale";
      agent.readinessState = "not_ready";
      agent.revokedAt = now;
    }
  }
  const targetIds = targets.map((endpoint) => endpoint.endpointId);
  data.accessTokens = data.accessTokens.filter((token) => !targetIds.includes(token.agentId));
  if (!request.endpointId) {
    device.lifecycleState = "decommissioned";
    device.healthState = "stale";
  } else {
    device.lifecycleState = "active";
    device.decommissionRequestId = undefined;
  }
  return targetIds;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function hashPairingSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = Buffer.from(await scryptAsync(secret, salt, 32) as ArrayBuffer);
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifyPairingSecret(secret: string, encoded: string): Promise<boolean> {
  const [algorithm, saltValue, expectedValue, extra] = encoded.split("$");
  if (algorithm !== "scrypt" || !saltValue || !expectedValue || extra) return false;
  const expected = Buffer.from(expectedValue, "base64url");
  const actual = Buffer.from(await scryptAsync(
    secret,
    Buffer.from(saltValue, "base64url"),
    expected.length,
  ) as ArrayBuffer);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
