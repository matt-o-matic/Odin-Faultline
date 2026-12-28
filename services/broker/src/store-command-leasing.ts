import {
  RepositoryDesiredStateSchema,
  type AgentInventory,
  type CommandRecord,
} from "@faultline/contracts";
import type { StoreContext } from "./store-context.js";
import {
  appendAudit,
  appendCommandAttempt,
  targetMatches,
  type BrokerData,
} from "./store-data.js";

export async function leaseNextCommand(
  context: StoreContext,
  agent: AgentInventory,
  leaseSeconds: number,
  sessionId?: string,
): Promise<CommandRecord | undefined> {
  const lease = (data: BrokerData) => {
    if (!data.agents.some((candidate) =>
      candidate.id === agent.id
      && candidate.organizationId === agent.organizationId
      && candidate.status === "active")) return undefined;
    if (sessionId && !data.agentSessions.some((session) =>
      session.organizationId === agent.organizationId
      && session.agentId === agent.id
      && session.sessionId === sessionId
      && session.state === "active")) return undefined;
    const now = new Date().toISOString();
    for (const command of data.commands) {
      if (command.organizationId !== agent.organizationId) continue;
      if (
        ["leased", "acknowledged", "running"].includes(command.state)
        && command.leaseExpiresAt
        && command.leaseExpiresAt <= now
      ) {
        command.state = command.attempts >= 5 ? "dead-letter" : "queued";
        command.outcomeCode = command.state === "dead-letter"
          ? "dead-letter"
          : undefined;
        command.leasedBy = undefined;
        command.leaseExpiresAt = undefined;
        command.updatedAt = now;
        appendCommandAttempt(
          data,
          command,
          command.state,
          "Command lease expired before a terminal result.",
          command.state === "dead-letter" ? "dead-letter" : "lease-expired",
        );
        if (command.state === "dead-letter") {
          appendLeaseAudit(data, command, "system:command-lease-recovery");
        }
      }
      if (
        command.state === "queued"
        && command.envelope.expiresAt
        && command.envelope.expiresAt <= now
      ) {
        command.state = "expired";
        command.outcomeCode = "expired";
        command.updatedAt = now;
        appendLeaseAudit(data, command, "system:command-expiration");
      }
    }
    if (data.commands.some((candidate) =>
      candidate.organizationId === agent.organizationId
      && candidate.leasedBy === agent.id
      && ["leased", "acknowledged", "running"].includes(candidate.state))) {
      return undefined;
    }
    const capabilities = new Set(agent.capabilities.map((capability) =>
      capability.id));
    const command = data.commands.find((candidate) =>
      candidate.organizationId === agent.organizationId
      && candidate.state === "queued"
      && (!candidate.envelope.notBefore || candidate.envelope.notBefore <= now)
      && targetMatches(data, candidate.envelope, agent, capabilities));
    if (!command) return undefined;
    command.state = "leased";
    command.leasedBy = agent.id;
    command.leaseExpiresAt = new Date(
      Date.now() + leaseSeconds * 1_000,
    ).toISOString();
    command.attempts += 1;
    command.updatedAt = now;
    appendCommandAttempt(data, command, "leased");
    return command;
  };
  if (context.backend.findCommandLeaseWorkset) {
    // Every agent heartbeat asks for work, so read only the current revision,
    // never the tenant's whole configuration history.
    const latest = await context.findLatestDesiredState(agent.organizationId);
    const station = latest
      ? RepositoryDesiredStateSchema.parse(latest).configuration.stations.find((candidate) =>
        candidate.stationId === agent.id)
      : undefined;
    const capabilities = agent.capabilities.map((capability) => capability.id);
    const workset = await context.backend.findCommandLeaseWorkset({
      organizationId: agent.organizationId,
      agentId: agent.id,
      deviceId: agent.deviceId,
      agentType: agent.type,
      capabilities,
      enabledCapabilities: station?.enabledCapabilities.length
        ? station.enabledCapabilities
        : capabilities,
      logicalGroups: station?.logicalGroups ?? [],
      now: new Date().toISOString(),
    });
    if (!workset.commandIds.length) return undefined;
    if (sessionId && !workset.sessionIds.length) return undefined;
    return context.mutate(lease, {
      organizationId: agent.organizationId,
      // Station targeting reads only the current revision; desired states are read, never written, here.
      desiredStateRevisionIds: [],
      collections: [
        "agents",
        "commands",
        "commandAttempts",
        "audits",
        "repositoryDesiredStates",
        ...(sessionId ? ["agentSessions" as const] : []),
        ...(workset.endpointIds.length
          ? ["deviceEndpoints" as const]
          : []),
      ],
      appendOnlyCollections: ["commandAttempts", "audits"],
      locks: [
        { collection: "agents", ids: [agent.id] },
        ...(workset.sessionIds.length
          ? [{ collection: "agentSessions" as const, ids: workset.sessionIds }]
          : []),
        { collection: "commands", ids: workset.commandIds },
        ...(workset.endpointIds.length
          ? [{ collection: "deviceEndpoints" as const, ids: workset.endpointIds }]
          : []),
      ],
    });
  }
  const previewData = await context.read({
    organizationId: agent.organizationId,
    collections: [
      "agents",
      "agentSessions",
      "commands",
      "repositoryDesiredStates",
      "deviceEndpoints",
    ],
  });
  const preview = structuredClone(previewData);
  const selected = lease(preview);
  const changedCommandIds = preview.commands.flatMap((command, index) =>
    JSON.stringify(command) !== JSON.stringify(previewData.commands[index])
      ? [command.envelope.commandId]
      : []);
  if (!selected && !changedCommandIds.length) return undefined;
  const sessionIds = previewData.agentSessions
    .filter((session) => session.agentId === agent.id)
    .map((session) => session.sessionId);
  const endpointIds = previewData.deviceEndpoints
    .filter((endpoint) => endpoint.endpointId === agent.id)
    .map((endpoint) => endpoint.endpointId);
  return context.mutate(lease, {
    organizationId: agent.organizationId,
    collections: [
      "agents",
      "commands",
      "commandAttempts",
      "audits",
      "repositoryDesiredStates",
      ...(sessionId ? ["agentSessions" as const] : []),
      ...(endpointIds.length ? ["deviceEndpoints" as const] : []),
    ],
    appendOnlyCollections: ["commandAttempts", "audits"],
    locks: [
      { collection: "agents", ids: [agent.id] },
      ...(sessionIds.length
        ? [{ collection: "agentSessions" as const, ids: sessionIds }]
        : []),
      {
        collection: "commands",
        ids: selected
          ? [selected.envelope.commandId]
          : changedCommandIds,
      },
      ...(endpointIds.length
        ? [{ collection: "deviceEndpoints" as const, ids: endpointIds }]
        : []),
    ],
  });
}

function appendLeaseAudit(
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
