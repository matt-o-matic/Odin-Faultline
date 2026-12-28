import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONTRACT_VERSION,
  type AgentInventory,
} from "@faultline/contracts";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import { BrokerStore } from "./store.js";
import { PostgresStateBackend } from "./state-backend.js";
import {
  brokerStore,
} from "./state-backend-test-fixtures.js";

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");
const databaseUrl = process.env.FAULTLINE_TEST_DATABASE_URL;
const integration = describe.runIf(Boolean(databaseUrl));
const temporaryDirectories: string[] = [];
const brokers: RunningBroker[] = [];

afterEach(async () => {
  await Promise.all(brokers.splice(0).map(stopBroker));
  await Promise.all(temporaryDirectories.splice(0).map(
    (directory) => rm(directory, {
      recursive: true,
      force: true,
    }),
  ));
});

integration("horizontal broker session ownership", () => {
  it("preserves a peer broker's active Agent session during startup", async () => {
    const backend = new PostgresStateBackend(databaseUrl!);
    const store = brokerStore(backend);
    await store.initialize();
    try {
      const firstPort = await availablePort();
      const first = await startBroker(
        "broker_horizontal_first",
        firstPort,
      );
      const agent = await activeTestAgent(store);
      const sessionId = `ses_${"h".repeat(24)}`;
      await store.openAgentSession(agent, {
        sessionId,
        transport: "websocket",
        brokerInstanceId: first.instanceId,
      });
      expect(await store.heartbeatAgentSession(
        agent,
        sessionId,
        { activeCommands: [] },
      )).toBeDefined();

      const secondPort = await availablePort();
      await startBroker(
        "broker_horizontal_second",
        secondPort,
      );

      expect(await store.heartbeatAgentSession(
        agent,
        sessionId,
        { activeCommands: [] },
      )).toMatchObject({
        session: {
          brokerInstanceId: first.instanceId,
          sessionId,
          state: "active",
        },
      });
      expect(await health(firstPort)).toMatchObject({
        service: "broker",
        status: "online",
      });
      expect(await health(secondPort)).toMatchObject({
        service: "broker",
        status: "online",
      });
    } finally {
      await backend.close();
    }
  }, 120_000);
});

interface RunningBroker {
  child: ChildProcess;
  instanceId: string;
  output: string;
}

async function startBroker(
  instanceId: string,
  port: number,
): Promise<RunningBroker> {
  const projectRoot = await mkdtemp(join(
    tmpdir(),
    "faultline-horizontal-broker-",
  ));
  temporaryDirectories.push(projectRoot);
  const running: RunningBroker = {
    child: spawn(
      process.execPath,
      [tsxCli, resolve("services/broker/src/index.ts")],
      {
        cwd: resolve("."),
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl!,
          FAULTLINE_BROKER_HOST: "127.0.0.1",
          FAULTLINE_BROKER_INSTANCE_ID: instanceId,
          FAULTLINE_BROKER_PORT: String(port),
          FAULTLINE_COMPATIBILITY_MODE: "false",
          FAULTLINE_PROJECT_ROOT: projectRoot,
          NODE_ENV: "test",
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    ),
    instanceId,
    output: "",
  };
  brokers.push(running);
  running.child.stdout?.on("data", (chunk: Buffer) => {
    running.output = boundedAppend(running.output, chunk.toString());
  });
  running.child.stderr?.on("data", (chunk: Buffer) => {
    running.output = boundedAppend(running.output, chunk.toString());
  });
  await waitForHealth(running, port);
  return running;
}

async function stopBroker(running: RunningBroker): Promise<void> {
  if (running.child.exitCode !== null) return;
  running.child.kill("SIGTERM");
  await new Promise<void>((resolveExit) => {
    const timeout = setTimeout(() => {
      if (running.child.exitCode === null) running.child.kill("SIGKILL");
    }, 5_000);
    running.child.once("exit", () => {
      clearTimeout(timeout);
      resolveExit();
    });
  });
}

async function waitForHealth(
  running: RunningBroker,
  port: number,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (running.child.exitCode !== null) {
      throw new Error(
        `Broker ${running.instanceId} exited during startup.\n${running.output}`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {
      // Binding and schema initialization are still in progress.
    }
    await delay(100);
  }
  throw new Error(
    `Broker ${running.instanceId} did not become healthy.\n${running.output}`,
  );
}

async function health(port: number): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  expect(response.ok).toBe(true);
  return response.json();
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  const port = typeof address === "object" && address
    ? address.port
    : undefined;
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
  if (!port) throw new Error("Could not reserve a broker test port.");
  return port;
}

async function activeTestAgent(
  store: BrokerStore,
): Promise<AgentInventory> {
  const organizationId =
    `org_horizontal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const enrollment = await store.createEnrollmentToken({
    organizationId,
    agentType: "developer",
    actor: "oidc:horizontal-admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName: "Horizontal session station",
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: {
      os: "linux",
      architecture: "x64",
      version: "test",
    },
    capabilities: [{
      id: "developer.status",
      version: 1,
    }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    organizationId,
    enrolled.id,
    "active",
    "oidc:horizontal-admin",
  ))!;
}

function boundedAppend(current: string, addition: string): string {
  return `${current}${addition}`.slice(-32_000);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(
    resolveDelay,
    milliseconds,
  ));
}
