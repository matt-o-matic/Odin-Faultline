import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  AgentInventorySchema,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  type CommandRecord,
} from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider } from "@faultline/platform-crypto";
import {
  AgentRuntime,
  writeProvisionedAgentIdentity,
} from "./index.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("AgentRuntime command compatibility", () => {
  it("quarantines incompatible persisted commands without losing the identity", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-agent-runtime-command-quarantine-",
    ));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const provider = new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto"),
      undefined,
      { storagePlatform: "linux" },
    );
    const key = await provider.createKey(
      "developer",
      "Provisioned developer endpoint",
    );
    await writeProvisionedAgentIdentity(identityPath, {
      agent: AgentInventorySchema.parse({
        ...testAgent("active"),
        deviceId: "dvc_runtime-command-quarantine",
        role: "developer",
        lifecycleState: "active",
      }),
      key,
    });
    const identity = JSON.parse(await readFile(identityPath, "utf8")) as {
      pendingCommands: unknown[];
    };
    identity.pendingCommands.push({
      ...testCommand(),
      envelope: {
        ...testCommand().envelope,
        type: "developer.future.command",
        payload: { type: "developer.future.command", data: {} },
      },
    });
    await writeFile(identityPath, `${JSON.stringify(identity, null, 2)}\n`);

    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      platformCrypto: provider,
    });

    await expect(runtime.initialize()).resolves.toMatchObject({
      id: "dev_test",
    });
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toMatchObject({
      pendingCommands: [],
      quarantinedPendingCommands: [{
        command: {
          envelope: { type: "developer.future.command" },
        },
      }],
    });
  });

  it("rejects an unknown command without terminating the session", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-agent-runtime-unknown-command-",
    ));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const provider = new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto"),
      undefined,
      { storagePlatform: "linux" },
    );
    const key = await provider.createKey(
      "developer",
      "Provisioned developer endpoint",
    );
    await writeProvisionedAgentIdentity(identityPath, {
      agent: AgentInventorySchema.parse({
        ...testAgent("active"),
        deviceId: "dvc_runtime-unknown-command",
        role: "developer",
        lifecycleState: "active",
      }),
      key,
    });
    const server = new WebSocketServer({ port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (typeof address === "string" || !address) {
      throw new Error("WebSocket test server did not bind a TCP port.");
    }
    server.on("connection", (socket, request) => {
      const sessionId = request.headers["x-faultline-session-id"];
      socket.send(JSON.stringify({ type: "connected", sessionId }));
      socket.send(JSON.stringify({
        type: "command",
        command: {
          ...testCommand(),
          envelope: {
            ...testCommand().envelope,
            type: "developer.future.command",
            payload: { type: "developer.future.command", data: {} },
          },
        },
      }));
    });
    let resolveRejection!: () => void;
    const rejectionReported = new Promise<void>((resolvePromise) => {
      resolveRejection = resolvePromise;
    });
    let updateBody: Record<string, unknown> | undefined;
    const runtime = new AgentRuntime({
      brokerUrl: `http://127.0.0.1:${address.port}`,
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      platformCrypto: provider,
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string"
          ? input
          : input instanceof URL ? input : input.url);
        if (url.pathname === "/api/agent-tokens") {
          return json({
            accessToken: "agent_test_access_token_long_enough",
            expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            negotiatedContractVersion: CONTRACT_VERSION,
          });
        }
        if (url.pathname.startsWith("/api/agent/commands/")) {
          updateBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
          resolveRejection();
          return json({});
        }
        throw new Error(`Unexpected request ${url.pathname}`);
      },
    });
    await runtime.initialize();
    let handlerCalls = 0;
    const running = runtime.run(async () => {
      handlerCalls += 1;
      return { state: "succeeded" };
    });

    await rejectionReported;
    expect(updateBody).toMatchObject({
      state: "rejected",
      outcomeCode: "capability",
    });
    expect(handlerCalls).toBe(0);
    runtime.stop();
    await running;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((error) => error
        ? rejectPromise(error)
        : resolvePromise());
    });
  });
});

function testAgent(status: "pending" | "active") {
  return {
    id: "dev_test",
    organizationId: DEFAULT_ORGANIZATION_ID,
    type: "developer",
    displayName: "Test station",
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [{ id: "developer.status", version: 1 }],
    status,
    enrolledAt: new Date().toISOString(),
  } as const;
}

function testCommand(): CommandRecord {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_runtime-test",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: { kind: "agent", agentId: "dev_test" },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "portal:Admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "runtime-test-request",
      correlationId: "cor_runtime",
      traceId: "trace_runtime",
      approvalIds: [],
    },
    state: "leased",
    attempts: 1,
    leasedBy: "dev_test",
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}
