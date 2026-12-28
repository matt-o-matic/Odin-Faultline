import { describe, expect, it, vi } from "vitest";
import type { StateBackend } from "./state-backend.js";
import { ControlStore } from "./store-control.js";
import { StoreContext } from "./store-context.js";

const agent = {
  id: "dev_fixture",
  organizationId: "org_alpha",
  type: "developer",
  role: "developer",
  displayName: "Indexed agent",
  platform: { os: "linux", architecture: "x64", version: "test" },
  capabilities: [],
  supportedContractVersions: [1],
  status: "active",
  enrolledAt: "2026-08-18T12:00:00.000Z",
  publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: "fixture" },
} as const;

describe("agent authentication indexed lookups", () => {
  it("authenticates a token through the indexed join without broad reads", async () => {
    const read = vi.fn(async () => {
      throw new Error("broad read must not run");
    });
    const authenticateAgentAccessToken = vi.fn(async () => agent);
    const control = new ControlStore(new StoreContext(backend({
      read,
      authenticateAgentAccessToken,
    })));

    await expect(control.authenticateAgent("agent-token", {
      organizationId: agent.organizationId,
      agentId: agent.id,
    })).resolves.toMatchObject({ id: agent.id, status: "active" });
    expect(authenticateAgentAccessToken).toHaveBeenCalledWith(
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.any(String),
      { organizationId: agent.organizationId, agentId: agent.id },
    );
    expect(read).not.toHaveBeenCalled();
  });
});

function backend(overrides: Partial<StateBackend>): StateBackend {
  return {
    initialize: async () => undefined,
    read: async () => {
      throw new Error("broad read must not run");
    },
    write: async () => undefined,
    heartbeatAgentSession: async () => undefined,
    listOrganizationIds: async () => [],
    listArtifactDeletionOrganizationIds: async () => [],
    ...overrides,
  };
}
