import { AgentInventorySchema, CommandEnvelopeSchema, CONTRACT_VERSION } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { emptyData } from "./store-data.js";
import { appendCommandRecords } from "./store-control.js";
import { DEFAULT_TENANT_RESOURCE_LIMITS } from "./tenant-limits.js";

function fixture() {
  const data = emptyData();
  data.agents.push({
    ...AgentInventorySchema.parse({
      id: "dev_recovery", organizationId: "org_recovery", type: "developer",
      displayName: "Recovery test", platform: { os: "macos", architecture: "arm64", version: "test" },
      capabilities: [{ id: "engine.t3.auth-recovery", version: 1 }],
      status: "active", enrolledAt: "2026-09-06T12:00:00.000Z",
    }),
    publicKeyJwk: {},
  });
  const envelope = CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION, commandId: "cmd_recovery", organizationId: "org_recovery",
    target: { kind: "agent", agentId: "dev_recovery" },
    type: "developer.engine.auth.verify", payload: { type: "developer.engine.auth.verify", data: {} },
    requestedBy: "portal:test", requestedAt: "2026-09-06T12:00:00.000Z",
    expiresAt: "2026-09-06T08:30:00.000-04:00",
    idempotencyKey: "test-recovery", correlationId: "cor_recovery", traceId: "trace_recovery",
    approvalIds: [],
  });
  return { data, envelope };
}

describe("T3 recovery command admission", () => {
  it("bounds queued recovery to five minutes and preserves retry identity", () => {
    const { data, envelope } = fixture();
    const [command] = appendCommandRecords(data, [envelope], DEFAULT_TENANT_RESOURCE_LIMITS);
    expect(command?.envelope.expiresAt).toBe("2026-09-06T12:05:00.000Z");
    expect(appendCommandRecords(data, [envelope], DEFAULT_TENANT_RESOURCE_LIMITS)).toEqual([command]);
    expect(data.commands).toHaveLength(1);
  });

  it("rejects pool targets, agents without recovery support, and other tenants", () => {
    const { data, envelope } = fixture();
    const append = () => appendCommandRecords(data, [envelope], DEFAULT_TENANT_RESOURCE_LIMITS);
    envelope.target = { kind: "pool", agentType: "developer", requiredCapabilities: [] };
    expect(append).toThrow("specific Developer endpoint");
    envelope.target = { kind: "agent", agentId: "dev_recovery" };
    data.agents[0]!.capabilities = [];
    expect(append).toThrow("must be updated");
    data.agents[0]!.organizationId = "org_other";
    expect(append).toThrow("this organization");
    expect(data.commands).toHaveLength(0);
  });
});
