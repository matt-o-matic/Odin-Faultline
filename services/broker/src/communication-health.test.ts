import { describe, expect, it } from "vitest";
import { CONTRACT_VERSION, type AgentInventory } from "@faultline/contracts";
import { hostedCommunicationHealth } from "./communication-health.js";

const now = Date.parse("2026-07-26T02:30:00.000Z");

describe("hostedCommunicationHealth", () => {
  it("reports healthy when every active agent has a fresh authenticated heartbeat", () => {
    const health = hostedCommunicationHealth([
      agent("dev_connected", "developer", "2026-07-26T02:29:45.000Z"),
      agent("mon_connected", "monitor", "2026-07-26T02:29:30.001Z"),
    ], now);

    expect(health.overall).toBe("healthy");
    expect(health.services.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "broker", status: "online" },
      { id: "dev_connected", status: "online" },
      { id: "mon_connected", status: "online" },
    ]);
  });

  it("degrades only when an active agent heartbeat is stale", () => {
    const health = hostedCommunicationHealth([
      agent("dev_connected", "developer", "2026-07-26T02:29:45.000Z"),
      agent("mon_stale", "monitor", "2026-07-26T02:29:15.000Z"),
    ], now);

    expect(health.overall).toBe("degraded");
    expect(health.services.at(-1)).toMatchObject({
      id: "mon_stale",
      status: "offline",
      detail: "Authenticated agent heartbeat is stale.",
    });
  });

  it("does not treat revoked agents as Hub communication failures", () => {
    const revoked = agent(
      "dev_revoked",
      "developer",
      "2026-07-25T00:00:00.000Z",
    );
    revoked.status = "revoked";

    const health = hostedCommunicationHealth([revoked], now);

    expect(health.overall).toBe("healthy");
    expect(health.services).toHaveLength(1);
  });
});

function agent(
  id: string,
  type: AgentInventory["type"],
  lastHeartbeatAt: string,
): AgentInventory {
  return {
    id,
    organizationId: "org_test",
    displayName: id,
    type,
    status: "active",
    capabilities: [],
    supportedContractVersions: [CONTRACT_VERSION],
    platform: { os: "macos", architecture: "arm64", version: "15.0" },
    enrolledAt: "2026-07-25T00:00:00.000Z",
    lastHeartbeatAt,
  };
}
