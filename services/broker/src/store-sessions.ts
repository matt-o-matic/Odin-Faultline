import {
  AgentSessionCloseReasonSchema,
  AgentSessionHeartbeatSchema,
  AgentSessionIdSchema,
  AgentSessionOpenRequestSchema,
  AgentSessionOpenResultSchema,
  AgentSessionRecordSchema,
  type AgentInventory,
  type AgentSessionCloseReason,
  type AgentSessionHeartbeat,
  type AgentSessionOpenRequest,
  type AgentSessionOpenResult,
  type AgentSessionRecord,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  type BrokerData,
} from "./store-data.js";

export class SessionStore {
  constructor(private readonly context: StoreContext) {}

  async openAgentSession(
    agent: AgentInventory,
    input: AgentSessionOpenRequest,
  ): Promise<AgentSessionOpenResult> {
    const request = AgentSessionOpenRequestSchema.parse(input);
    if (this.context.backend.openAgentSession) {
      return AgentSessionOpenResultSchema.parse(
        await this.context.backend.openAgentSession({
          organizationId: agent.organizationId,
          agentId: agent.id,
          endpointId: agent.id,
          deviceId: agent.deviceId,
          sessionId: request.sessionId,
          transport: request.transport,
          brokerInstanceId: request.brokerInstanceId,
          observedAt: new Date().toISOString(),
        }),
      );
    }
    return this.context.mutate((data) => {
      const record = data.agents.find((candidate) =>
        candidate.organizationId === agent.organizationId
        && candidate.id === agent.id
        && candidate.status === "active");
      if (!record) throw new Error("Agent is not active.");
      const existing = data.agentSessions.find((session) =>
        session.organizationId === agent.organizationId
        && session.sessionId === request.sessionId);
      if (existing) {
        if (
          existing.agentId !== agent.id
          || existing.transport !== request.transport
          || existing.brokerInstanceId !== request.brokerInstanceId
          || existing.state !== "active"
        ) {
          throw new Error("Agent session identity cannot be reused.");
        }
        const now = new Date().toISOString();
        existing.lastHeartbeatAt = now;
        record.lastHeartbeatAt = now;
        updateEndpointReceipt(data, agent, now);
        return AgentSessionOpenResultSchema.parse({
          session: existing,
          replacedSessionIds: [],
        });
      }

      const now = new Date().toISOString();
      const replacedSessionIds: string[] = [];
      for (const session of data.agentSessions) {
        if (
          session.organizationId !== agent.organizationId
          || session.agentId !== agent.id
          || session.state !== "active"
        ) continue;
        session.state = "superseded";
        session.closedAt = now;
        session.closeReason = "superseded";
        session.replacedBySessionId = request.sessionId;
        replacedSessionIds.push(session.sessionId);
        appendAudit(data, {
          organizationId: agent.organizationId,
          actor: agent.id,
          action: "agent.session.supersede",
          targetType: "agent-session",
          targetId: session.sessionId,
          reason: request.sessionId,
          outcome: "succeeded",
        });
      }
      const session = AgentSessionRecordSchema.parse({
        sessionId: request.sessionId,
        organizationId: agent.organizationId,
        agentId: agent.id,
        transport: request.transport,
        brokerInstanceId: request.brokerInstanceId,
        state: "active",
        openedAt: now,
        lastHeartbeatAt: now,
      });
      data.agentSessions.push(session);
      record.lastHeartbeatAt = now;
      updateEndpointReceipt(data, agent, now);
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: "agent.session.open",
        targetType: "agent-session",
        targetId: session.sessionId,
        reason: session.transport,
        outcome: "succeeded",
      });
      return AgentSessionOpenResultSchema.parse({
        session,
        replacedSessionIds: replacedSessionIds.slice(0, 20),
      });
    }, {
      organizationId: agent.organizationId,
      collections: [
        "agents",
        "agentSessions",
        "devices",
        "deviceEndpoints",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "agents", ids: [agent.id] },
        { collection: "agentSessions" },
        ...(agent.deviceId ? [{
          collection: "devices" as const,
          ids: [agent.deviceId],
        }] : []),
        { collection: "deviceEndpoints", ids: [agent.id] },
      ],
    });
  }

  async heartbeatAgentSession(
    agent: AgentInventory,
    sessionId: string,
    input: AgentSessionHeartbeat,
    commandLeaseSeconds = 45,
  ): Promise<{
    session: AgentSessionRecord;
    renewedCommandIds: string[];
  } | undefined> {
    const parsedSessionId = AgentSessionIdSchema.parse(sessionId);
    const heartbeat = AgentSessionHeartbeatSchema.parse(input);
    const now = new Date();
    const leaseExpiresAt = new Date(
      now.getTime()
      + Math.max(1, Math.trunc(commandLeaseSeconds)) * 1_000,
    ).toISOString();
    const persisted = await this.context.backend.heartbeatAgentSession({
      organizationId: agent.organizationId,
      agentId: agent.id,
      endpointId: agent.id,
      sessionId: parsedSessionId,
      observedAt: now.toISOString(),
      leaseExpiresAt,
      activeCommandIds: heartbeat.activeCommands,
    });
    return persisted ? {
      session: AgentSessionRecordSchema.parse(persisted.session),
      renewedCommandIds: persisted.renewedCommandIds,
    } : undefined;
  }

  async isAgentSessionActive(
    agent: AgentInventory,
    sessionId: string,
  ): Promise<boolean> {
    const parsedSessionId = AgentSessionIdSchema.safeParse(sessionId);
    if (!parsedSessionId.success) return false;
    return (await this.context.read({
      organizationId: agent.organizationId,
      collections: ["agentSessions"],
    })).agentSessions.some((session) =>
      session.organizationId === agent.organizationId
      && session.agentId === agent.id
      && session.sessionId === parsedSessionId.data
      && session.state === "active");
  }

  async closeAgentSession(
    agent: AgentInventory,
    sessionId: string,
    reason: AgentSessionCloseReason,
  ): Promise<AgentSessionRecord | undefined> {
    const parsedSessionId = AgentSessionIdSchema.parse(sessionId);
    const parsedReason = AgentSessionCloseReasonSchema.parse(reason);
    if (this.context.backend.closeAgentSession) {
      const persisted = await this.context.backend.closeAgentSession({
        organizationId: agent.organizationId,
        agentId: agent.id,
        sessionId: parsedSessionId,
        state: stateForCloseReason(parsedReason),
        reason: parsedReason,
        observedAt: new Date().toISOString(),
      });
      return persisted
        ? AgentSessionRecordSchema.parse(persisted)
        : undefined;
    }
    return this.context.mutate((data) => {
      const session = data.agentSessions.find((candidate) =>
        candidate.organizationId === agent.organizationId
        && candidate.agentId === agent.id
        && candidate.sessionId === parsedSessionId);
      if (!session || session.state !== "active") return undefined;
      const now = new Date().toISOString();
      session.state = stateForCloseReason(parsedReason);
      session.closedAt = now;
      session.closeReason = parsedReason;
      appendAudit(data, {
        organizationId: agent.organizationId,
        actor: agent.id,
        action: "agent.session.close",
        targetType: "agent-session",
        targetId: session.sessionId,
        reason: parsedReason,
        outcome: "succeeded",
      });
      return AgentSessionRecordSchema.parse(session);
    }, {
      organizationId: agent.organizationId,
      collections: ["agentSessions", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "agentSessions", ids: [parsedSessionId] },
      ],
    });
  }

  async expireStaleAgentSessions(
    now = new Date(),
    staleAfterMilliseconds = 45_000,
  ): Promise<number> {
    const cutoff = new Date(
      now.getTime() - staleAfterMilliseconds,
    ).toISOString();
    if (this.context.backend.expireStaleAgentSessions) {
      return this.context.backend.expireStaleAgentSessions(
        cutoff,
        now.toISOString(),
      );
    }
    return this.context.mutateAll((data) => {
      let expired = 0;
      for (const session of data.agentSessions) {
        if (
          session.state !== "active"
          || session.lastHeartbeatAt >= cutoff
        ) continue;
        session.state = "stale";
        session.closedAt = now.toISOString();
        session.closeReason = "stale";
        appendAudit(data, {
          organizationId: session.organizationId,
          actor: "system:session-reaper",
          action: "agent.session.stale",
          targetType: "agent-session",
          targetId: session.sessionId,
          reason: "stale",
          outcome: "succeeded",
        });
        expired += 1;
      }
      return expired;
    });
  }

  async closeBrokerAgentSessions(
    brokerInstanceId: string,
  ): Promise<number> {
    const instanceId = brokerInstanceId.trim();
    if (!instanceId || instanceId.length > 160) {
      throw new Error("Broker instance identity is invalid.");
    }
    if (this.context.backend.closeBrokerAgentSessions) {
      return this.context.backend.closeBrokerAgentSessions(
        instanceId,
        new Date().toISOString(),
      );
    }
    return this.context.mutateAll((data) => {
      const now = new Date().toISOString();
      let closed = 0;
      for (const session of data.agentSessions) {
        if (
          session.brokerInstanceId !== instanceId
          || session.state !== "active"
        ) continue;
        session.state = "closed";
        session.closedAt = now;
        session.closeReason = "broker-shutdown";
        closed += 1;
      }
      return closed;
    });
  }

  async listAgentSessions(
    organizationId: string,
    limit = 500,
  ): Promise<AgentSessionRecord[]> {
    const maximum = Math.max(1, Math.min(Math.trunc(limit), 2_000));
    return (await this.context.read({
      organizationId,
      collections: ["agentSessions"],
    })).agentSessions
      .filter((session) => session.organizationId === organizationId)
      .sort((left, right) =>
        right.openedAt.localeCompare(left.openedAt)
        || right.sessionId.localeCompare(left.sessionId))
      .slice(0, maximum);
  }
}

function stateForCloseReason(
  reason: AgentSessionCloseReason,
): AgentSessionRecord["state"] {
  if (reason === "superseded") return "superseded";
  if (reason === "revoked") return "revoked";
  if (reason === "stale") return "stale";
  return "closed";
}

function updateEndpointReceipt(
  data: BrokerData,
  agent: AgentInventory,
  at: string,
): void {
  const endpoint = data.deviceEndpoints.find((candidate) =>
    candidate.organizationId === agent.organizationId
    && candidate.endpointId === agent.id);
  if (endpoint) endpoint.lastSeenAt = at;
  if (!agent.deviceId) return;
  const device = data.devices.find((candidate) =>
    candidate.organizationId === agent.organizationId
    && candidate.deviceId === agent.deviceId);
  if (device) device.lastSeenAt = at;
}
