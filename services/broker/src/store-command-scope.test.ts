import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type CommandEnvelope,
} from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { StateTransactionScope } from "./state-backend.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("command leasing transaction scope", () => {
  it("reads desired state and appends attempts without locking attempt history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-command-scope-"));
    temporaryDirectories.push(directory);
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const enrollment = await store.createEnrollmentToken({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentType: "developer",
      actor: "portal:Admin",
    });
    const { publicKey } = generateKeyPairSync("ed25519");
    const enrolled = await store.enrollAgent({
      enrollmentToken: enrollment.token,
      displayName: "Command scope station",
      publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
      platform: { os: "linux", architecture: "x64", version: "test" },
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    });
    const agent = (await store.setAgentStatus(
      DEFAULT_ORGANIZATION_ID,
      enrolled.id,
      "active",
      "portal:Admin",
    ))!;
    const command: CommandEnvelope = {
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_scope",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: {
        kind: "pool",
        agentType: "developer",
        requiredCapabilities: ["developer.status"],
      },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "portal:Admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "command-scope-request",
      correlationId: "cor_command_scope",
      traceId: "trace_command_scope",
      approvalIds: [],
    };
    await store.createCommand(command);
    const write = store.backend.write.bind(store.backend);
    let scope: StateTransactionScope | undefined;
    store.backend.write = async (document, nextScope) => {
      scope = nextScope;
      await write(document, nextScope);
    };

    await expect(store.leaseNextCommand(agent, 60)).resolves.toMatchObject({
      state: "leased",
      leasedBy: agent.id,
    });
    expect(scope).toEqual({
      organizationId: DEFAULT_ORGANIZATION_ID,
      collections: [
        "agents",
        "commands",
        "commandAttempts",
        "audits",
        "repositoryDesiredStates",
        "deviceEndpoints",
      ],
      appendOnlyCollections: ["commandAttempts", "audits"],
      locks: [
        { collection: "agents", ids: [agent.id] },
        { collection: "commands", ids: ["cmd_scope"] },
        { collection: "deviceEndpoints", ids: [agent.id] },
      ],
    });
  });
});
