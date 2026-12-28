import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AGENT_TRANSPORT_VERSION,
  CONTRACT_VERSION,
  type AgentInventory,
} from "@faultline/contracts";
import {
  AgentCompatibilityError,
  authenticateAgentRequest,
} from "./agent-request-auth.js";
import { AgentTokenService } from "./agent-token-service.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("agent request authentication", () => {
  it("rejects setup scope before consulting operational identity state", async () => {
    const tokens = await tokenService();
    const authenticateAgent = vi.fn(async () => agent());

    const result = await authenticateAgentRequest({
      authorization: `Bearer setup_${"a".repeat(48)}`,
      contractVersion: String(CONTRACT_VERSION),
      transportVersion: String(AGENT_TRANSPORT_VERSION),
      store: { authenticateAgent },
      agentTokens: tokens,
    });

    expect(result).toBeUndefined();
    expect(authenticateAgent).not.toHaveBeenCalled();
  });

  it("accepts only a broker-signed token bound to the same active agent", async () => {
    const tokens = await tokenService();
    const expected = agent();
    const token = tokens.mint(
      expected,
      new Date(Date.now() + 60_000).toISOString(),
    );
    const authenticateAgent = vi.fn(async () => expected);

    await expect(authenticateAgentRequest({
      authorization: `Bearer ${token}`,
      contractVersion: String(CONTRACT_VERSION),
      transportVersion: String(AGENT_TRANSPORT_VERSION),
      store: { authenticateAgent },
      agentTokens: tokens,
    })).resolves.toEqual(expected);
    expect(authenticateAgent).toHaveBeenCalledWith(token, {
      organizationId: expected.organizationId,
      agentId: expected.id,
    });

    await expect(authenticateAgentRequest({
      authorization: `Bearer ${token}`,
      contractVersion: String(CONTRACT_VERSION),
      transportVersion: String(AGENT_TRANSPORT_VERSION),
      store: {
        authenticateAgent: async () => ({
          ...expected,
          organizationId: "org_other",
        }),
      },
      agentTokens: tokens,
    })).resolves.toBeUndefined();
  });

  it("returns an explicit upgrade response for an authenticated transport mismatch", async () => {
    const tokens = await tokenService();
    const expected = agent();
    const token = tokens.mint(
      expected,
      new Date(Date.now() + 60_000).toISOString(),
    );
    const authenticateAgent = vi.fn(async () => expected);

    await expect(authenticateAgentRequest({
      authorization: `Bearer ${token}`,
      contractVersion: String(CONTRACT_VERSION),
      store: { authenticateAgent },
      agentTokens: tokens,
    })).rejects.toBeInstanceOf(AgentCompatibilityError);

    expect(authenticateAgent).toHaveBeenCalledOnce();
  });

  it("accepts a supported rollback version before token renewal persists it", async () => {
    const tokens = await tokenService();
    const expected = {
      ...agent(),
      supportedContractVersions: [CONTRACT_VERSION, 1],
    } satisfies AgentInventory;
    const token = tokens.mint(
      expected,
      new Date(Date.now() + 60_000).toISOString(),
    );

    await expect(authenticateAgentRequest({
      authorization: `Bearer ${token}`,
      contractVersion: "1",
      transportVersion: String(AGENT_TRANSPORT_VERSION),
      store: { authenticateAgent: async () => expected },
      agentTokens: tokens,
    })).resolves.toEqual({
      ...expected,
      negotiatedContractVersion: 1,
    });
  });

  it("returns an explicit upgrade response for an unsupported contract", async () => {
    const tokens = await tokenService();
    const expected = agent();
    const token = tokens.mint(
      expected,
      new Date(Date.now() + 60_000).toISOString(),
    );

    await expect(authenticateAgentRequest({
      authorization: `Bearer ${token}`,
      contractVersion: "3",
      transportVersion: String(AGENT_TRANSPORT_VERSION),
      store: { authenticateAgent: async () => expected },
      agentTokens: tokens,
    })).rejects.toMatchObject({
      code: "AGENT_UPGRADE_REQUIRED",
      statusCode: 426,
    });
  });
});

async function tokenService(): Promise<AgentTokenService> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-agent-auth-"));
  directories.push(directory);
  return AgentTokenService.create(join(directory, "keys.json"));
}

function agent(): AgentInventory {
  return {
    id: "dev_test",
    organizationId: "org_test",
    type: "developer",
    displayName: "Test station",
    platform: {
      os: "linux",
      architecture: "x64",
      version: "test",
    },
    capabilities: [],
    supportedContractVersions: [CONTRACT_VERSION],
    negotiatedContractVersion: CONTRACT_VERSION,
    status: "active",
    enrolledAt: new Date().toISOString(),
  };
}
