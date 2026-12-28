import type { AgentInventory } from "@faultline/contracts";

export interface CommunicationService {
  id: string;
  label: string;
  status: "online" | "offline";
  detail: string;
}

export function hostedCommunicationHealth(
  inventory: readonly AgentInventory[],
  now = Date.now(),
): {
  overall: "healthy" | "degraded";
  services: CommunicationService[];
  connectedAgentIds: Set<string>;
} {
  const connectedAgentIds = new Set<string>();
  const services: CommunicationService[] = [{
    id: "broker",
    label: "Cloud broker",
    status: "online",
    detail: "Authenticated control plane",
  }];
  for (const agent of inventory) {
    if (agent.status !== "active") continue;
    const connected = Boolean(
      agent.lastHeartbeatAt
      && now - Date.parse(agent.lastHeartbeatAt) < 45_000,
    );
    if (connected) connectedAgentIds.add(agent.id);
    services.push({
      id: agent.id,
      label: agent.displayName,
      status: connected ? "online" : "offline",
      detail: connected
        ? "Authenticated agent session is connected."
        : "Authenticated agent heartbeat is stale.",
    });
  }
  return {
    overall: services.some((service) => service.status === "offline")
      ? "degraded"
      : "healthy",
    services,
    connectedAgentIds,
  };
}
