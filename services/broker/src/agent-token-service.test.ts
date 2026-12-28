import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInventory } from "@faultline/contracts";
import { AgentTokenService } from "./agent-token-service.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

describe("AgentTokenService", () => {
  it("keeps the prior signing key valid during rotation overlap and survives restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-token-keys-"));
    directories.push(directory);
    const path = join(directory, "keys.json");
    const service = await AgentTokenService.create(path);
    const old = service.mint(agent(), new Date(Date.now() + 60_000).toISOString());
    await service.rotate(60);
    const current = service.mint(agent(), new Date(Date.now() + 60_000).toISOString());
    expect(service.verify(old)?.sub).toBe("dev_test");
    expect(service.verify(current)?.sub).toBe("dev_test");
    const restarted = await AgentTokenService.create(path);
    expect(restarted.verify(old)?.organizationId).toBe("org_test");
    expect(restarted.verify(`${current.slice(0, -2)}aa`)).toBeUndefined();
  });
});

function agent(): AgentInventory {
  return {
    id: "dev_test",
    organizationId: "org_test",
    type: "developer",
    displayName: "Test station",
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [],
    supportedContractVersions: [1],
    negotiatedContractVersion: 1,
    status: "active",
    enrolledAt: new Date().toISOString(),
  };
}
