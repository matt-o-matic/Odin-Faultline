import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import {
  AgentInventorySchema,
  AlgorithmTaggedPublicKeySchema,
  AuditEventSchema,
  AuditPageSchema,
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  negotiateContractVersion,
  MobileDeviceRegistrationSchema,
  agentTokenProof,
  agentDeviceKeyRotationProof,
  canTransitionCommand,
  type AgentInventory,
  type AgentDeviceKeyRotationRequest,
  type AgentType,
  type AuditEvent,
  type CommandEnvelope,
  type CommandOutcomeCode,
  type CommandRecord,
  type CommandState,
  type AuditPageQuery,
  type EnrollmentRequest,
  type MobileDeviceRegistration,
  type MobileDeviceRegistrationRequest,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  MutationReceipt,
  MutationReceiptSummary,
  AgentRecord,
  BrokerQuotaSnapshot,
  type BrokerData,
  appendCommandAttempt,
  secretHash,
  publicAgent,
  appendAudit,
  desiredStateFor,
} from "./store-data.js";

import {
  agentSigningAlgorithm,
  assertAgentSigningPublicKey,
} from "./agent-signing-key.js";
import { assertTenantQuota } from "./tenant-limits.js";
import type { TenantResourceLimits } from "./tenant-limits.js";
import { MobileRegistrationOwnershipError } from "./mobile-registration.js";
import { leaseNextCommand } from "./store-command-leasing.js";

export { MobileRegistrationOwnershipError } from "./mobile-registration.js";

export class AgentContractCompatibilityError extends Error {
  readonly statusCode = 426;
  readonly code = "AGENT_UPGRADE_REQUIRED";

  constructor(message: string) {
    super(message);
    this.name = "AgentContractCompatibilityError";
  }
}

const terminalCommandStates = new Set<CommandState>([
  "succeeded",
  "failed",
  "cancelled",
  "rejected",
  "expired",
  "dead-letter",
]);

/**
 * Appends command records to an already-open store mutation. Conversation
 * controls use this to make the broker state transition and station delivery
 * outbox one atomic transaction.
 */
export function appendCommandRecords(
  data: BrokerData,
  envelopes: CommandEnvelope[],
  tenantLimits: TenantResourceLimits,
  options: { deviceHardwareUpgrade?: true } = {},
): CommandRecord[] {
  if (!envelopes.length) return [];
  const organizationId = envelopes[0]!.organizationId;
  if (envelopes.some((envelope) => envelope.organizationId !== organizationId)) {
    throw new Error("A command batch cannot cross tenant boundaries.");
  }
  return envelopes.map((envelope) => {
    const commandTarget = envelope.target;
    if (envelope.type === "agent.identity.hardware.enable" && !options.deviceHardwareUpgrade) {
      throw new Error("Endpoint hardware upgrades require the signed local Device operation.");
    }
    if (envelope.type.startsWith("developer.engine.auth.") && commandTarget.kind !== "agent") {
      throw new Error("T3 recovery requires a specific Developer endpoint.");
    }
    if (commandTarget.kind === "agent") {
      const target = data.agents.find((agent) =>
        agent.id === commandTarget.agentId
        && agent.organizationId === organizationId
        && agent.status !== "revoked");
      if (!target) throw new Error("Command target is not an available agent in this organization.");
      if (envelope.type.startsWith("developer.engine.auth.")) {
        if (target.type !== "developer" || target.status !== "active"
          || !target.capabilities.some((capability) => capability.id === "engine.t3.auth-recovery" && capability.version >= 1)) {
          throw new Error("This Developer must be updated before it can recover T3 authorization.");
        }
        const expiresAt = new Date(Date.parse(envelope.requestedAt) + 5 * 60_000).toISOString();
        envelope = { ...envelope, expiresAt: envelope.expiresAt && Date.parse(envelope.expiresAt) < Date.parse(expiresAt) ? envelope.expiresAt : expiresAt };
      }
    }
    if (commandTarget.kind === "device") {
      const target = data.devices.find((device) =>
        device.deviceId === commandTarget.deviceId
        && device.organizationId === organizationId
        && !["decommissioned", "revoked"].includes(device.lifecycleState));
      if (!target) throw new Error("Command target is not an available Device in this organization.");
      if (commandTarget.endpointId && !target.endpointIds.includes(commandTarget.endpointId)) {
        throw new Error("Command endpoint target is not part of the Device.");
      }
    }
    const existing = data.commands.find((command) =>
      command.organizationId === organizationId
      && command.envelope.idempotencyKey === envelope.idempotencyKey);
    if (existing) return existing;
    const now = new Date().toISOString();
    const command: CommandRecord = {
      organizationId,
      envelope,
      state: "queued",
      attempts: 0,
      updatedAt: now,
    };
    if (envelope.payload.type === "monitor.configuration.apply" || envelope.payload.type === "developer.configuration.apply") {
      const target = JSON.stringify(envelope.target);
      for (const pending of data.commands) {
        if (pending.organizationId !== organizationId || pending.state !== "queued") continue;
        if (pending.envelope.type !== envelope.type || JSON.stringify(pending.envelope.target) !== target) continue;
        pending.state = "expired";
        pending.outcomeCode = "expired";
        pending.message = `Superseded by desired-state revision ${envelope.payload.data.revisionId}.`;
        pending.updatedAt = now;
        appendAudit(data, {
          organizationId,
          actor: envelope.requestedBy,
          action: "command.expired",
          targetType: "command",
          targetId: pending.envelope.commandId,
          reason: "expired",
          outcome: "failed",
          correlationId: envelope.correlationId,
          traceId: envelope.traceId,
        });
      }
    }
    assertTenantQuota(
      "pendingCommands",
      data.commands.filter((candidate) =>
        candidate.organizationId === organizationId
        && !terminalCommandStates.has(candidate.state)).length,
      1,
      tenantLimits.pendingCommands,
    );
    data.commands.push(command);
    appendAudit(data, {
      organizationId,
      actor: envelope.requestedBy,
      action: "command.create",
      targetType: "command",
      targetId: envelope.commandId,
      outcome: "succeeded",
      correlationId: envelope.correlationId,
      traceId: envelope.traceId,
    });
    return command;
  });
}

import {
  auditPage,
  operationalMetricsSnapshot,
} from "./observability.js";

export class ControlStore {
  constructor(private readonly context: StoreContext) {}

  async reserveMutation(input: { organizationId: string; key: string; operation: string; requestHash: string; actor: string }): Promise<
    | { state: "reserved" }
    | { state: "in-progress" }
    | { state: "conflict" }
    | { state: "complete"; statusCode: number; contentType?: string; payload: string }
  > {
    return this.context.mutate((data) => {
      const existing = data.mutationReceipts.find((receipt) => receipt.organizationId === input.organizationId && receipt.key === input.key);
      if (existing) {
        if (existing.operation !== input.operation || existing.requestHash !== input.requestHash) return { state: "conflict" } as const;
        if (existing.state === "complete" && existing.statusCode !== undefined && existing.payload !== undefined) {
          return { state: "complete", statusCode: existing.statusCode, contentType: existing.contentType, payload: existing.payload } as const;
        }
        return { state: "in-progress" } as const;
      }
      data.mutationReceipts.push({ ...input, state: "in-progress", createdAt: new Date().toISOString() });
      return { state: "reserved" } as const;
    }, {
      organizationId: input.organizationId,
      collections: ["mutationReceipts"],
      locks: [{ collection: "mutationReceipts", ids: [input.key] }],
    });
  }

  async completeMutation(organizationId: string, key: string, response: { statusCode: number; contentType?: string; payload: string }): Promise<void> {
    await this.context.mutate((data) => {
      const receipt = data.mutationReceipts.find((candidate) => candidate.organizationId === organizationId && candidate.key === key);
      if (!receipt) return;
      receipt.state = "complete";
      receipt.completedAt = new Date().toISOString();
      receipt.statusCode = response.statusCode;
      receipt.contentType = response.contentType;
      receipt.payload = response.payload.slice(0, 2_000_000);
    }, {
      organizationId,
      collections: ["mutationReceipts"],
      locks: [{ collection: "mutationReceipts", ids: [key] }],
    });
  }

  async listMutationReceipts(organizationId: string, state?: MutationReceipt["state"]): Promise<MutationReceiptSummary[]> {
    return (await this.context.read({
      organizationId,
      collections: ["mutationReceipts"],
    })).mutationReceipts
      .filter((receipt) => receipt.organizationId === organizationId && (!state || receipt.state === state))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, 500)
      .map(({ key, operation, actor, state: receiptState, createdAt, completedAt, statusCode }) => ({
        key, operation, actor, state: receiptState, createdAt, completedAt, statusCode,
      }));
  }

  async releaseAmbiguousMutation(organizationId: string, key: string, actor: string, reason: string): Promise<boolean> {
    return this.context.mutate((data) => {
      const receipt = data.mutationReceipts.find((candidate) => candidate.organizationId === organizationId && candidate.key === key);
      if (!receipt || receipt.state !== "in-progress") return false;
      if (Date.now() - new Date(receipt.createdAt).getTime() < 60_000) throw new Error("The mutation is still inside its ambiguity safety window; retry after one minute.");
      data.mutationReceipts = data.mutationReceipts.filter((candidate) => candidate !== receipt);
      appendAudit(data, {
        organizationId,
        actor,
        action: "mutation-receipt.release",
        targetType: "mutation-receipt",
        targetId: createHash("sha256").update(key).digest("hex").slice(0, 16),
        reason: reason || `Released ambiguous ${receipt.operation}`,
        outcome: "succeeded",
      });
      return true;
    }, {
      organizationId,
      collections: ["mutationReceipts", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "mutationReceipts", ids: [key] }],
    });
  }

  async createEnrollmentToken(input: {
    organizationId: string;
    agentType: AgentType;
    actor: string;
    lifetimeMinutes?: number;
  }): Promise<{ token: string; expiresAt: string }> {
    const token = `enroll_${randomBytes(32).toString("base64url")}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (input.lifetimeMinutes ?? 10) * 60_000).toISOString();
    await this.context.mutate((data) => {
      desiredStateFor(data, input.organizationId);
      data.enrollmentTokens.push({
        id: `enr_${randomUUID()}`,
        organizationId: input.organizationId,
        agentType: input.agentType,
        tokenHash: secretHash(token),
        createdAt: now.toISOString(),
        expiresAt,
        createdBy: input.actor,
      });
      appendAudit(data, {
        organizationId: input.organizationId,
        actor: input.actor,
        action: "agent.enrollment-token.create",
        targetType: "agent-enrollment-token",
        targetId: "single-use",
        outcome: "succeeded",
      });
    }, {
      organizationId: input.organizationId,
      collections: [
        "enrollmentTokens",
        "repositoryDesiredStates",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "enrollmentTokens" },
        { collection: "repositoryDesiredStates" },
      ],
    });
    return { token, expiresAt };
  }

  async enrollAgent(request: EnrollmentRequest): Promise<AgentInventory> {
    const tokenHash = secretHash(request.enrollmentToken);
    const enrollment = (await this.context.read({
      collections: ["enrollmentTokens"],
    })).enrollmentTokens.find((candidate) =>
      candidate.tokenHash === tokenHash);
    if (!enrollment) {
      throw new Error("Enrollment token is invalid, expired, or already used.");
    }
    return this.context.mutate((data) => {
      const now = new Date().toISOString();
      const token = data.enrollmentTokens.find((candidate) =>
        candidate.tokenHash === tokenHash);
      if (!token || token.usedAt || token.expiresAt <= now) throw new Error("Enrollment token is invalid, expired, or already used.");
      const maximumAgents = Number(process.env.FAULTLINE_MAX_AGENTS_PER_TENANT ?? 1_000);
      if (data.agents.filter((agent) => agent.organizationId === token.organizationId && agent.status !== "revoked").length >= maximumAgents) {
        throw new Error("Tenant agent quota reached.");
      }
      assertAgentSigningPublicKey(request.publicKeyJwk);
      const id = `${token.agentType === "monitor" ? "mon" : "dev"}_${randomUUID()}`;
      const compatibility = negotiateContractVersion(request.supportedContractVersions);
      if (!compatibility.compatible) throw new Error(compatibility.reason);
      const inventory = AgentInventorySchema.parse({
        id,
        organizationId: token.organizationId,
        type: token.agentType,
        displayName: request.displayName,
        platform: request.platform,
        capabilities: request.capabilities,
        supportedContractVersions: request.supportedContractVersions,
        negotiatedContractVersion: compatibility.selectedVersion,
        status: "pending",
        enrolledAt: now,
      });
      const agent: AgentRecord = {
        ...inventory,
        publicKeyJwk: request.publicKeyJwk as JsonWebKey,
        keyAlgorithm: agentSigningAlgorithm(request.publicKeyJwk),
      };
      token.usedAt = now;
      data.agents.push(agent);
      appendAudit(data, {
        organizationId: token.organizationId,
        actor: id,
        action: "agent.enroll",
        targetType: "agent",
        targetId: id,
        outcome: "succeeded",
      });
      return publicAgent(agent);
    }, {
      organizationId: enrollment.organizationId,
      locks: [
        { collection: "enrollmentTokens" },
        { collection: "agents" },
        { collection: "audits" },
      ],
    });
  }

  async listAgents(organizationId: string): Promise<AgentInventory[]> {
    return (await this.context.read({
      organizationId,
      collections: ["agents"],
    })).agents.filter((agent) => agent.organizationId === organizationId).map(publicAgent);
  }

  async quotaSnapshot(organizationId: string): Promise<BrokerQuotaSnapshot> {
    const data = await this.context.read({
      organizationId,
      collections: [
        "agents",
        "commands",
        "jobs",
        "artifacts",
        "triageTasks",
      ],
    });
    return {
      agents: data.agents.filter((item) => item.organizationId === organizationId && item.status !== "revoked").length,
      pendingCommands: data.commands.filter((item) => item.organizationId === organizationId && !["succeeded", "failed", "cancelled", "rejected", "expired", "dead-letter"].includes(item.state)).length,
      openInvestigations: data.jobs.filter((item) => item.organizationId === organizationId && !["duplicate", "blocked", "cancelled", "failed", "complete"].includes(item.state)).length,
      artifacts: data.artifacts.filter((item) => item.organizationId === organizationId).length,
      pendingTriage: data.triageTasks.filter((item) => item.organizationId === organizationId && ["queued", "claimed"].includes(item.state)).length,
    };
  }

  async metricsSnapshot(organizationId?: string) {
    if (this.context.backend.metricsSnapshot) {
      return this.context.backend.metricsSnapshot(organizationId);
    }
    return operationalMetricsSnapshot(
      await this.context.read(organizationId ? {
        organizationId,
        collections: [
          "jobs",
          "commands",
          "commandAttempts",
          "incidents",
          "agents",
          "observedStates",
          "agentSessions",
          "audits",
          "repositoryDesiredStates",
        ],
      } : {
        collections: [
          "jobs",
          "commands",
          "commandAttempts",
          "incidents",
          "agents",
          "observedStates",
          "agentSessions",
          "audits",
          "repositoryDesiredStates",
        ],
      }),
      organizationId,
    );
  }

  async setAgentStatus(organizationId: string, agentId: string, status: "active" | "revoked", actor: string): Promise<AgentInventory | undefined> {
    return this.context.mutate((data) => {
      const agent = data.agents.find((candidate) => candidate.organizationId === organizationId && candidate.id === agentId);
      if (!agent) return undefined;
      const now = new Date().toISOString();
      agent.status = status;
      if (status === "active") agent.activatedAt = now;
      else {
        agent.revokedAt = now;
        data.accessTokens = data.accessTokens.filter((token) => token.agentId !== agentId);
        for (const session of data.agentSessions) {
          if (
            session.organizationId !== organizationId
            || session.agentId !== agentId
            || session.state !== "active"
          ) continue;
          session.state = "revoked";
          session.closedAt = now;
          session.closeReason = "revoked";
        }
      }
      appendAudit(data, {
        organizationId,
        actor,
        action: status === "active" ? "agent.activate" : "agent.revoke",
        targetType: "agent",
        targetId: agentId,
        outcome: "succeeded",
      });
      return publicAgent(agent);
    }, {
      organizationId,
      locks: [
        { collection: "agents", ids: [agentId] },
        { collection: "accessTokens" },
        { collection: "agentSessions" },
        { collection: "audits" },
      ],
    });
  }

  async mintAgentAccessToken(input: {
    agentId: string;
    contractVersion?: number;
    supportedContractVersions?: number[];
    timestamp: string;
    nonce: string;
    signature: string;
    algorithm?: "ES256" | "EdDSA";
    keyId?: string;
  }, mint?: (agent: AgentInventory, expiresAt: string) => string): Promise<{ accessToken: string; expiresAt: string; agent: AgentInventory; currentKeyId?: string }> {
    const candidate = await this.context.findAgentById(input.agentId);
    if (!candidate) throw new Error("Agent is not active.");
    return this.context.mutate((data) => {
      const agent = data.agents.find((candidate) => candidate.id === input.agentId);
      if (!agent || agent.status !== "active") throw new Error("Agent is not active.");
      const timestamp = new Date(input.timestamp).getTime();
      if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60_000) throw new Error("Agent token request timestamp is outside the allowed window.");
      const nonceHash = secretHash(`${agent.id}:${input.nonce}`);
      if (data.usedAgentNonces.some((nonce) => nonce.agentId === agent.id && nonce.nonceHash === nonceHash)) {
        throw new Error("Agent token request nonce was already used.");
      }
      const signature = Buffer.from(input.signature, "base64url");
      const proofVersions = input.contractVersion === undefined
        ? [...new Set([
            agent.negotiatedContractVersion,
            ...agent.supportedContractVersions,
          ].filter((version): version is number => version !== undefined))]
        : [input.contractVersion];
      const candidateKeys = [
        { publicKeyJwk: agent.publicKeyJwk, algorithm: agent.keyAlgorithm, keyId: agent.keyId },
        ...(agent.previousPublicKeys ?? []).filter((key) => key.validUntil > new Date().toISOString()),
      ];
      const verifiedProofVersion = proofVersions.find((version) =>
        candidateKeys.some((key) => verifyAgentSignature(
          key.publicKeyJwk,
          key.algorithm,
          Buffer.from(agentTokenProof(
            agent.id,
            input.timestamp,
            input.nonce,
            version,
          )),
          signature,
          input.algorithm,
          input.keyId,
          key.keyId,
        )),
      );
      if (verifiedProofVersion === undefined) {
        throw new Error("Agent device signature is invalid.");
      }

      const offeredVersions = input.supportedContractVersions
        ?? agent.supportedContractVersions;
      const requestedVersion = input.contractVersion ?? verifiedProofVersion;
      if (!offeredVersions.includes(requestedVersion)) {
        throw new AgentContractCompatibilityError(
          "The signed contract version is not present in the agent's compatibility offer.",
        );
      }
      // Negotiate across the offer this request carries, not the stored
      // one. An agent signs its proof with the version it last recorded,
      // so echoing that back pins it forever: it asks for the old
      // version, stores the answer, and asks again — leaving a station
      // that upgraded into a build accepting only the newer contract
      // unable to parse anything the broker delivers. The live offer is
      // the running build's own constant, so it is the honest signal.
      // Without one, the signed proof version stands: a stored offer can
      // predate a rollback to an older build.
      const compatibility = negotiateContractVersion(
        input.supportedContractVersions ?? [requestedVersion],
      );
      if (!compatibility.compatible) {
        throw new AgentContractCompatibilityError(compatibility.reason);
      }
      agent.supportedContractVersions = [...offeredVersions];
      agent.negotiatedContractVersion = compatibility.selectedVersion;

      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const publicInventory = publicAgent(agent);
      const accessToken = mint ? mint(publicInventory, expiresAt) : `agent_${randomBytes(32).toString("base64url")}`;
      data.usedAgentNonces.push({ organizationId: agent.organizationId, agentId: agent.id, nonceHash, usedAt: now });
      data.usedAgentNonces = data.usedAgentNonces.filter((nonce) => nonce.usedAt > new Date(Date.now() - 24 * 60 * 60_000).toISOString());
      data.accessTokens = data.accessTokens.filter((token) => token.expiresAt > now && token.agentId !== agent.id);
      data.accessTokens.push({ agentId: agent.id, organizationId: agent.organizationId, tokenHash: secretHash(accessToken), expiresAt, createdAt: now });
      return { accessToken, expiresAt, agent: publicInventory, currentKeyId: agent.keyId };
    }, {
      organizationId: candidate.organizationId,
      locks: [
        { collection: "agents", ids: [input.agentId] },
        { collection: "usedAgentNonces" },
        { collection: "accessTokens" },
      ],
    });
  }

  async rotateAgentDeviceKey(authenticated: AgentInventory, input: AgentDeviceKeyRotationRequest): Promise<AgentInventory> {
    assertAgentSigningPublicKey(input.newPublicKeyJwk);
    const newKeyAlgorithm = agentSigningAlgorithm(input.newPublicKeyJwk);
    if (input.newKeyAlgorithm && input.newKeyAlgorithm !== newKeyAlgorithm) {
      throw new Error("Replacement key algorithm does not match its public JWK.");
    }
    const timestamp = new Date(input.timestamp).getTime();
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60_000) throw new Error("Device-key rotation timestamp is outside the allowed window.");
    const proof = Buffer.from(agentDeviceKeyRotationProof(
      authenticated.id,
      input.timestamp,
      input.nonce,
      input.newPublicKeyJwk,
      input.contractVersion
        ?? authenticated.negotiatedContractVersion
        ?? CONTRACT_VERSION,
    ));
    const newKey = createPublicKey({ key: input.newPublicKeyJwk as JsonWebKey, format: "jwk" });
    if (!verify(
      newKeyAlgorithm === "ES256" ? "sha256" : null,
      proof,
      newKey,
      Buffer.from(input.newKeySignature, "base64url"),
    )) throw new Error("The replacement device key did not prove possession.");
    return this.context.mutate((data) => {
      const agent = data.agents.find((candidate) => candidate.id === authenticated.id && candidate.organizationId === authenticated.organizationId && candidate.status === "active");
      if (!agent) throw new Error("Agent is not active.");
      const nonceHash = secretHash(`${agent.id}:device-key:${input.nonce}`);
      const now = new Date().toISOString();
      const sameKey = JSON.stringify(agent.publicKeyJwk) === JSON.stringify(input.newPublicKeyJwk);
      if (!sameKey) {
        if (data.usedAgentNonces.some((nonce) => nonce.agentId === agent.id && nonce.nonceHash === nonceHash)) throw new Error("Device-key rotation nonce was already used.");
        agent.previousPublicKeys = [...(agent.previousPublicKeys ?? []).filter((key) => key.validUntil > now), {
          publicKeyJwk: agent.publicKeyJwk,
          algorithm: agent.keyAlgorithm,
          keyId: agent.keyId,
          validUntil: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        }];
        agent.publicKeyJwk = input.newPublicKeyJwk as JsonWebKey;
        agent.keyId = input.newKeyId;
        data.usedAgentNonces.push({ organizationId: agent.organizationId, agentId: agent.id, nonceHash, usedAt: now });
        data.accessTokens = data.accessTokens.filter((token) => token.agentId !== agent.id);
        appendAudit(data, { organizationId: agent.organizationId, actor: agent.id, action: "agent.device-key.rotate", targetType: "agent", targetId: agent.id, outcome: "succeeded" });
      }
      agent.keyAlgorithm = newKeyAlgorithm;
      const endpoint = data.deviceEndpoints.find((candidate) =>
        candidate.endpointId === agent.id
        && candidate.organizationId === agent.organizationId
        && candidate.deviceId === agent.deviceId);
      if (endpoint) endpoint.credential = AlgorithmTaggedPublicKeySchema.parse({
        algorithm: newKeyAlgorithm,
        publicJwk: { ...agent.publicKeyJwk, ...(agent.keyId ? { kid: agent.keyId } : {}) },
      });
      return publicAgent(agent);
    }, {
      organizationId: authenticated.organizationId,
      locks: [
        { collection: "agents", ids: [authenticated.id] },
        { collection: "deviceEndpoints", ids: [authenticated.id] },
        { collection: "usedAgentNonces" },
        { collection: "accessTokens" },
        { collection: "audits" },
      ],
    });
  }

  async authenticateAgent(
    accessToken: string,
    expected?: { organizationId: string; agentId: string },
  ): Promise<AgentInventory | undefined> {
    const now = new Date().toISOString();
    const agent = await this.context.authenticateAgentAccessToken(
      secretHash(accessToken),
      now,
      expected,
    );
    return agent ? publicAgent(agent) : undefined;
  }

  async createCommand(envelope: CommandEnvelope): Promise<CommandRecord> {
    return (await this.createCommands([envelope]))[0]!;
  }

  async createCommands(envelopes: CommandEnvelope[]): Promise<CommandRecord[]> {
    if (!envelopes.length) return [];
    const parsed = envelopes.map((envelope) => CommandEnvelopeSchema.parse(envelope));
    const organizationId = parsed[0]!.organizationId;
    if (parsed.some((envelope) => envelope.organizationId !== organizationId)) {
      throw new Error("A command batch cannot cross tenant boundaries.");
    }
    const commands = await this.context.mutate((data) => appendCommandRecords(
      data,
      parsed,
      this.context.tenantLimits,
    ), {
      organizationId,
      collections: ["agents", "devices", "commands", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "commands" }],
    });
    for (const command of commands) {
      if (command.state !== "queued") continue;
      this.context.notifyCommandAvailable({
        organizationId: command.organizationId,
        target: command.envelope.target,
      });
    }
    return commands;
  }

  async listAudits(organizationId: string, limit = 500): Promise<AuditEvent[]> {
    return (await this.context.read({
      organizationId,
      collections: ["audits"],
    })).audits.filter((audit) => audit.organizationId === organizationId)
      .sort((left, right) => right.at.localeCompare(left.at)).slice(0, Math.max(1, Math.min(limit, 2_000)));
  }

  async listAuditPage(organizationId: string, query: AuditPageQuery) {
    if (this.context.backend.listAuditDocumentsPage) {
      const page = await this.context.backend.listAuditDocumentsPage(
        organizationId,
        query,
      );
      return AuditPageSchema.parse({
        items: page.items.flatMap((document) => {
          const parsed = AuditEventSchema.safeParse(document);
          return parsed.success ? [parsed.data] : [];
        }),
        page: query.page,
        pageSize: query.pageSize,
        total: page.total,
      });
    }
    return auditPage(await this.context.read({
      organizationId,
      collections: query.incidentId ? ["audits", "jobs", "approvals", "commands"] : ["audits"],
    }), organizationId, query);
  }

  async recordAudit(input: Omit<AuditEvent, "id" | "at">): Promise<AuditEvent> {
    return this.context.mutate((data) => appendAudit(data, input), {
      organizationId: input.organizationId,
      collections: ["audits"],
      appendOnlyCollections: ["audits"],
      locks: [],
    });
  }

  async registerMobileDevice(
    organizationId: string,
    userId: string,
    input: MobileDeviceRegistrationRequest,
    actor: string,
  ): Promise<MobileDeviceRegistration> {
    const observedAt = new Date().toISOString();
    if (this.context.backend.registerMobileDevice) {
      return this.context.backend.registerMobileDevice({
        organizationId,
        userId,
        registration: input,
        actor,
        observedAt,
      });
    }
    return this.context.mutateAll((data) => {
      const installationMatch = data.mobileDevices.find(
        (device) => device.installationId === input.installationId,
      );
      const tokenMatch = data.mobileDevices.find(
        (device) => device.pushToken === input.pushToken,
      );
      const matches = [installationMatch, tokenMatch].filter(
        (device): device is MobileDeviceRegistration => Boolean(device),
      );
      if (matches.some((device) =>
        device.organizationId !== organizationId
        || device.userId !== userId
        || device.platform !== input.platform)) {
        throw new MobileRegistrationOwnershipError();
      }
      const existing = installationMatch ?? tokenMatch;
      const device = MobileDeviceRegistrationSchema.parse({
        id: existing?.id ?? `mob_${randomUUID()}`,
        organizationId,
        userId,
        installationId: input.installationId,
        platform: input.platform,
        pushToken: input.pushToken,
        preferences: input.preferences ?? existing?.preferences,
        enabled: true,
        registeredAt: existing?.registeredAt ?? observedAt,
        lastSeenAt: observedAt,
      });
      const replacedIds = new Set(matches.map((candidate) => candidate.id));
      data.mobileDevices = data.mobileDevices
        .filter((candidate) => !replacedIds.has(candidate.id))
        .concat(device);
      appendAudit(data, { organizationId, actor, action: existing ? "mobile-device.refresh" : "mobile-device.register", targetType: "mobile-device", targetId: device.id, outcome: "succeeded" });
      return device;
    });
  }

  async listMobileDevices(organizationId: string, userId?: string): Promise<MobileDeviceRegistration[]> {
    return (await this.context.read({
      organizationId,
      collections: ["mobileDevices"],
    })).mobileDevices.filter((device) => device.organizationId === organizationId && (!userId || device.userId === userId));
  }

  async disableMobileTokens(organizationId: string, tokens: string[], actor = "system:push-provider"): Promise<number> {
    const tokenSet = new Set(tokens);
    if (!tokenSet.size) return 0;
    return this.context.mutate((data) => {
      const devices = data.mobileDevices.filter((device) => device.organizationId === organizationId && device.enabled && tokenSet.has(device.pushToken));
      for (const device of devices) device.enabled = false;
      if (devices.length) appendAudit(data, {
        organizationId,
        actor,
        action: "mobile-device.disable-invalid-token",
        targetType: "mobile-device",
        targetId: devices.map((device) => device.id).join(",").slice(0, 240),
        reason: "Push provider reported DeviceNotRegistered",
        outcome: "succeeded",
      });
      return devices.length;
    }, {
      organizationId,
      locks: [
        { collection: "mobileDevices" },
        { collection: "audits" },
      ],
    });
  }

  async removeMobileDevice(organizationId: string, id: string, userId: string, actor: string, isAdmin: boolean): Promise<boolean> {
    return this.context.mutate((data) => {
      const device = data.mobileDevices.find((candidate) => candidate.id === id && candidate.organizationId === organizationId && (isAdmin || candidate.userId === userId));
      if (!device) return false;
      data.mobileDevices = data.mobileDevices.filter((candidate) => candidate.id !== id);
      appendAudit(data, { organizationId, actor, action: "mobile-device.remove", targetType: "mobile-device", targetId: id, outcome: "succeeded" });
      return true;
    }, {
      organizationId,
      locks: [
        { collection: "mobileDevices", ids: [id] },
        { collection: "audits" },
      ],
    });
  }

  async leaseNextCommand(
    agent: AgentInventory,
    leaseSeconds = 30,
    sessionId?: string,
  ): Promise<CommandRecord | undefined> {
    return leaseNextCommand(this.context, agent, leaseSeconds, sessionId);
  }

  async updateCommand(
    agent: AgentInventory,
    commandId: string,
    state: CommandState,
    message?: string,
    result?: Record<string, unknown>,
    outcomeCode?: CommandOutcomeCode,
    sessionId?: string,
  ): Promise<CommandRecord | undefined> {
    const command = await this.context.mutate((data) => {
      if (sessionId && !data.agentSessions.some((session) =>
        session.organizationId === agent.organizationId
        && session.agentId === agent.id
        && session.sessionId === sessionId
        && session.state === "active")) return undefined;
      const command = data.commands.find((candidate) => candidate.organizationId === agent.organizationId
        && candidate.envelope.commandId === commandId && candidate.leasedBy === agent.id);
      if (!command) return undefined;
      if (terminalCommandStates.has(state) && command.state === state) {
        return command;
      }
      if (
        (state === "acknowledged"
          && ["acknowledged", "running"].includes(command.state))
        || (state === "running" && command.state === "running")
      ) {
        return command;
      }
      if (!canTransitionCommand(command.state, state)) throw new Error(`Invalid command transition ${command.state} -> ${state}.`);
      command.state = state;
      command.message = message;
      command.outcomeCode = outcomeCode ?? defaultOutcomeCode(state);
      command.result = result ?? command.result;
      command.updatedAt = new Date().toISOString();
      command.leaseExpiresAt = ["leased", "acknowledged", "running"].includes(state)
        ? new Date(Date.now() + 45_000).toISOString()
        : undefined;
      appendCommandAttempt(data, command, state, message);
      if (["succeeded", "failed", "cancelled", "rejected"].includes(state)) {
        appendCommandAudit(data, command, agent.id);
      }
      return command;
    }, {
      organizationId: agent.organizationId,
      collections: [
        "agentSessions",
        "commands",
        "commandAttempts",
        "audits",
      ],
      appendOnlyCollections: ["commandAttempts", "audits"],
      locks: [
        { collection: "agentSessions" },
        { collection: "commands", ids: [commandId] },
      ],
    });
    if (command && terminalCommandStates.has(command.state)) {
      this.context.notifyCommandAvailable({
        organizationId: agent.organizationId,
        agentId: agent.id,
      });
      this.context.notifyDeveloperWorkAvailable(agent.organizationId);
    }
    return command;
  }

  async renewCommandLeases(agent: AgentInventory, commandIds: Iterable<string>): Promise<void> {
    const active = new Set(commandIds);
    if (!active.size) return;
    await this.context.mutate((data) => {
      if (!data.agents.some((candidate) => candidate.id === agent.id && candidate.organizationId === agent.organizationId && candidate.status === "active")) return;
      const leaseExpiresAt = new Date(Date.now() + 45_000).toISOString();
      for (const command of data.commands) {
        if (command.leasedBy === agent.id && command.organizationId === agent.organizationId
          && active.has(command.envelope.commandId)
          && ["leased", "acknowledged", "running"].includes(command.state)) command.leaseExpiresAt = leaseExpiresAt;
      }
    }, {
      organizationId: agent.organizationId,
      locks: [
        { collection: "agents", ids: [agent.id] },
        { collection: "commands" },
      ],
    });
  }

}

function defaultOutcomeCode(
  state: CommandState,
): CommandOutcomeCode | undefined {
  if (state === "rejected") return "agent-rejected";
  if (state === "failed") return "execution-failed";
  if (state === "expired") return "expired";
  if (state === "dead-letter") return "dead-letter";
  return undefined;
}

function appendCommandAudit(
  data: BrokerData,
  command: CommandRecord,
  actor: string,
): void {
  const outcome = command.state === "rejected"
    ? "rejected"
    : ["failed", "expired", "dead-letter"].includes(command.state)
      ? "failed"
      : "succeeded";
  appendAudit(data, {
    organizationId: command.organizationId,
    actor,
    action: `command.${command.state}`,
    targetType: "command",
    targetId: command.envelope.commandId,
    reason: command.outcomeCode,
    outcome,
    correlationId: command.envelope.correlationId,
    traceId: command.envelope.traceId,
  });
}

function verifyAgentSignature(
  publicKeyJwk: JsonWebKey,
  storedAlgorithm: "ES256" | "EdDSA" | undefined,
  message: Buffer,
  signature: Buffer,
  requestedAlgorithm?: "ES256" | "EdDSA",
  requestedKeyId?: string,
  storedKeyId?: string,
): boolean {
  if (requestedKeyId && storedKeyId !== requestedKeyId) return false;
  const algorithm = storedAlgorithm
    ?? agentSigningAlgorithm(publicKeyJwk as unknown as Record<string, unknown>);
  if (requestedAlgorithm && requestedAlgorithm !== algorithm) return false;
  return verify(
    algorithm === "ES256" ? "sha256" : null,
    message,
    createPublicKey({ key: publicKeyJwk, format: "jwk" }),
    signature,
  );
}
