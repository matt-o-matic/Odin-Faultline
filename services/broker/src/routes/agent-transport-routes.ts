import {
  AgentSessionHeartbeatSchema,
  AgentSessionIdSchema,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./route-context.js";
import type { AdmissionLease } from "../admission-control.js";
import { firstHeader } from "./route-utils.js";
import type { CommandAvailableSignal } from "../store-context.js";

const sessionHeader = "x-faultline-session-id";

export function registerAgentTransportRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    commandLeaseSeconds,
    authenticatedAgent,
    authenticateWebSocketAgent,
    requirePortalPermission,
    portalOrganization,
    safeError,
    websocketAgents,
  } = context;

  app.get(
    "/api/agent/commands/next",
    async (request, reply) => {
      const agent = await authenticatedAgent(request);
      if (!agent) {
        return reply.code(401).send({
          error: "A valid agent access token is required",
        });
      }
      return reply.code(410).send({
        error: "Agent command polling was removed in transport protocol v2; use the WebSocket transport.",
      });
    },
  );

  app.post("/api/agent/session/heartbeat", async (request, reply) => {
    const agent = await authenticatedAgent(request);
    if (!agent) {
      return reply.code(401).send({
        error: "A valid agent access token is required",
      });
    }
    const sessionId = parseSessionId(
      firstHeader(request.headers[sessionHeader]),
    );
    const heartbeat = AgentSessionHeartbeatSchema.safeParse(request.body);
    if (!sessionId || !heartbeat.success) {
      return reply.code(400).send({
        error: "A valid agent session heartbeat is required",
        ...(!heartbeat.success ? { issues: heartbeat.error.issues } : {}),
      });
    }
    const result = await store.heartbeatAgentSession(
      agent,
      sessionId,
      heartbeat.data,
      commandLeaseSeconds,
    );
    if (!result) {
      return reply.code(409).send({
        error: "The agent session is no longer authoritative",
      });
    }
    return {
      sessionId: result.session.sessionId,
      receivedAt: result.session.lastHeartbeatAt,
      renewedCommandIds: result.renewedCommandIds,
    };
  });

  app.delete("/api/agent/session", async (request, reply) => {
    const agent = await authenticatedAgent(request);
    if (!agent) {
      return reply.code(401).send({
        error: "A valid agent access token is required",
      });
    }
    const sessionId = parseSessionId(
      firstHeader(request.headers[sessionHeader]),
    );
    if (!sessionId) {
      return reply.code(400).send({
        error: "A valid agent session identity is required",
      });
    }
    await store.closeAgentSession(agent, sessionId, "client-close");
    return reply.code(204).send();
  });

  app.get(
    "/api/agent-sessions",
    { preHandler: requirePortalPermission("agents:view") },
    async (request) => {
      const query = request.query as { limit?: unknown };
      const parsedLimit = Number(query.limit ?? 500);
      const limit = Number.isInteger(parsedLimit)
        ? parsedLimit
        : 500;
      return store.listAgentSessions(
        portalOrganization(request),
        limit,
      );
    },
  );

  app.get(
    "/api/agent/socket",
    {
      websocket: true,
      preHandler: authenticateWebSocketAgent,
    },
    (socket, request) => {
      // Fastify's response lifecycle does not complete after a successful
      // WebSocket upgrade. Release the short-lived HTTP admission slot here;
      // the independently bounded connection lease remains held until close.
      context.admission.completeRequest(request);
      const agent = websocketAgents.get(request);
      const sessionId = parseSessionId(
        firstHeader(request.headers[sessionHeader]),
      );
      if (!agent || !sessionId) {
        socket.close(1008, "Authentication and session identity required");
        return;
      }
      const connectionLease = context.admission.acquireConnection(
        "agent",
        agent.organizationId,
      );
      if (!connectionLease) {
        socket.close(1013, "Broker Agent connection capacity reached");
        return;
      }
      void openWebSocketSession(
        context,
        agent,
        sessionId,
        socket,
        connectionLease,
      ).catch((error) => {
        connectionLease.release();
        app.log.warn({
          agentId: agent.id,
          error: safeError(error, "Agent session failed"),
        }, "Agent WebSocket session failed");
        socket.close(1011, "Agent session failed");
      });
    },
  );
}

async function openWebSocketSession(
  context: BrokerRouteContext,
  agent: NonNullable<
    ReturnType<BrokerRouteContext["websocketAgents"]["get"]>
  >,
  sessionId: string,
  socket: {
    readyState: number;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    on(event: "message", listener: (data: Buffer) => void): void;
    on(event: "close", listener: (code: number) => void): void;
  },
  connectionLease: AdmissionLease,
): Promise<void> {
  const {
    activeAgentSockets,
    app,
    brokerInstanceId,
    broadcast,
    commandLeaseSeconds,
    safeError,
    store,
  } = context;
  const socketKey = `${agent.organizationId}:${agent.id}`;
  const sockets = activeAgentSockets.get(socketKey)
    ?? new Map();
  if (sockets.has(sessionId)) {
    connectionLease.release();
    socket.close(1008, "Agent session is already connected");
    return;
  }
  const opened = await store.openAgentSession(agent, {
    sessionId,
    transport: "websocket",
    brokerInstanceId,
  });
  closeReplacedSockets(
    activeAgentSockets,
    agent.organizationId,
    agent.id,
    opened.replacedSessionIds,
  );
  sockets.set(sessionId, socket);
  activeAgentSockets.set(socketKey, sockets);

  let sending = false;
  const deliver = async () => {
    if (
      sending
      || socket.readyState !== 1
      || sockets.get(sessionId) !== socket
    ) return;
    sending = true;
    try {
      const command = await store.leaseNextCommand(
        agent,
        commandLeaseSeconds,
        sessionId,
      );
      if (command && socket.readyState === 1) {
        socket.send(JSON.stringify({
          type: "command",
          command: {
            ...command,
            envelope: {
              ...command.envelope,
              schemaVersion: agent.negotiatedContractVersion,
            },
          },
        }));
        broadcast("command.updated", command);
      }
    } catch (error) {
      app.log.warn({
        agentId: agent.id,
        error: safeError(error, "Command delivery failed"),
      }, "Agent WebSocket delivery failed");
    } finally {
      sending = false;
    }
  };
  const unsubscribeCommandAvailable = store.onCommandAvailable((signal) => {
    if (commandSignalTargetsAgent(signal, agent)) void deliver();
  });

  socket.on("message", (data) => {
    try {
      const message = JSON.parse(data.toString()) as {
        type?: unknown;
        activeCommands?: unknown;
      };
      if (message.type !== "heartbeat") return;
      const heartbeat = AgentSessionHeartbeatSchema.safeParse({
        activeCommands: message.activeCommands,
      });
      if (!heartbeat.success) {
        socket.close(1003, "Invalid heartbeat");
        return;
      }
      void store.heartbeatAgentSession(
        agent,
        sessionId,
        heartbeat.data,
        commandLeaseSeconds,
      ).then((result) => {
        if (!result) {
          socket.close(4001, "Agent session superseded");
        } else {
          void deliver();
        }
      }).catch((error) => {
        app.log.warn({
          agentId: agent.id,
          error: safeError(error, "Agent heartbeat failed"),
        }, "Agent WebSocket heartbeat failed");
        socket.close(1011, "Agent heartbeat failed");
      });
    } catch {
      socket.close(1003, "Invalid message");
    }
  });

  socket.on("close", (code) => {
    unsubscribeCommandAvailable();
    connectionLease.release();
    if (sockets.get(sessionId) === socket) {
      sockets.delete(sessionId);
    }
    if (!sockets.size) activeAgentSockets.delete(socketKey);
    void store.closeAgentSession(
      agent,
      sessionId,
      code === 1000 ? "client-close" : "transport-failure",
    ).catch((error) => {
      app.log.warn({
        agentId: agent.id,
        error: safeError(error, "Agent session close failed"),
      }, "Agent WebSocket session close failed");
    });
  });
  socket.send(JSON.stringify({
    type: "connected",
    agentId: agent.id,
    sessionId,
    at: opened.session.lastHeartbeatAt,
  }));
  if (agent.type === "developer") {
    void store.listActiveT3SyncDemands(agent).then((demands) => {
      if (socket.readyState !== 1 || sockets.get(sessionId) !== socket) return;
      socket.send(JSON.stringify({
        type: "event",
        event: "t3-sync.snapshot",
        payload: { runIds: demands.map((demand) => demand.runId) },
      }));
    }).catch((error) => {
      app.log.warn({
        agentId: agent.id,
        error: safeError(error, "T3 synchronization recovery snapshot failed"),
      }, "T3 synchronization recovery snapshot failed");
    });
  }
  context.dispatchDeveloperWork?.(agent.organizationId);
  void deliver();
}

function commandSignalTargetsAgent(
  signal: CommandAvailableSignal,
  agent: NonNullable<
    ReturnType<BrokerRouteContext["websocketAgents"]["get"]>
  >,
): boolean {
  if (signal.organizationId !== agent.organizationId) return false;
  if (signal.agentId) return signal.agentId === agent.id;
  const target = signal.target;
  if (!target) return true;
  if (target.kind === "agent") return target.agentId === agent.id;
  if (target.kind === "device") {
    return target.deviceId === agent.deviceId
      && (!target.endpointId || target.endpointId === agent.id);
  }
  if (target.agentType && target.agentType !== agent.type) return false;
  const capabilities = new Set(
    agent.capabilities.map((capability) => capability.id),
  );
  return target.requiredCapabilities.every((capability) =>
    capabilities.has(capability));
}

function parseSessionId(
  value: string | undefined,
): string | undefined {
  const parsed = AgentSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function closeReplacedSockets(
  activeSockets: BrokerRouteContext["activeAgentSockets"],
  organizationId: string,
  agentId: string,
  replacedSessionIds: readonly string[],
): void {
  const sockets = activeSockets.get(
    `${organizationId}:${agentId}`,
  );
  if (!sockets) return;
  for (const sessionId of replacedSessionIds) {
    sockets.get(sessionId)?.close(4001, "Agent session superseded");
  }
}
