import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface RunningScaleBroker {
  child: ChildProcess;
  instanceId: string;
  origin: string;
  output: string;
  projectRoot: string;
}

export async function startScaleBroker(input: {
  databaseUrl: string;
  instanceId: string;
  port: number;
  agentTokenKeyRing: string;
  maximumInFlightRequests: number;
  reservedCriticalRequests: number;
  maximumAgentConnections: number;
  maximumAgentConnectionsPerTenant: number;
}): Promise<RunningScaleBroker> {
  const projectRoot = await mkdtemp(join(tmpdir(), "faultline-scale-broker-"));
  const running: RunningScaleBroker = {
    child: spawn(
      process.execPath,
      [resolve("services/broker/dist/index.js")],
      {
        cwd: resolve("."),
        env: {
          ...process.env,
          DATABASE_URL: input.databaseUrl,
          FAULTLINE_AGENT_TOKEN_KEY_RING: input.agentTokenKeyRing,
          FAULTLINE_BROKER_HOST: "127.0.0.1",
          FAULTLINE_BROKER_INSTANCE_ID: input.instanceId,
          FAULTLINE_BROKER_PORT: String(input.port),
          FAULTLINE_COMMAND_LEASE_SECONDS: "5",
          FAULTLINE_COMPATIBILITY_MODE: "false",
          FAULTLINE_MAX_AGENT_CONNECTIONS:
            String(input.maximumAgentConnections),
          FAULTLINE_MAX_AGENT_CONNECTIONS_PER_TENANT:
            String(input.maximumAgentConnectionsPerTenant),
          FAULTLINE_MAX_IN_FLIGHT_REQUESTS:
            String(input.maximumInFlightRequests),
          FAULTLINE_MAX_REALTIME_CONNECTIONS: "8",
          FAULTLINE_MAX_REALTIME_CONNECTIONS_PER_TENANT: "4",
          FAULTLINE_PAIRING_DISPLAY_SECRET:
            "scale-pairing-display-secret-with-more-than-32-characters",
          FAULTLINE_PROJECT_ROOT: projectRoot,
          FAULTLINE_RESERVED_CRITICAL_REQUESTS:
            String(input.reservedCriticalRequests),
          LOG_LEVEL: "error",
          NODE_ENV: "test",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
    instanceId: input.instanceId,
    origin: `http://127.0.0.1:${input.port}`,
    output: "",
    projectRoot,
  };
  running.child.stdout?.on("data", (chunk: Buffer) => {
    running.output = boundedAppend(running.output, chunk.toString());
  });
  running.child.stderr?.on("data", (chunk: Buffer) => {
    running.output = boundedAppend(running.output, chunk.toString());
  });
  await waitForHealth(running);
  return running;
}

export async function stopScaleBroker(
  running: RunningScaleBroker,
  force = false,
): Promise<void> {
  if (running.child.exitCode !== null) return;
  running.child.kill(force ? "SIGKILL" : "SIGTERM");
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

export async function brokerHealth(
  running: RunningScaleBroker,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${running.origin}/health`);
  if (!response.ok) {
    throw new Error(
      `Broker ${running.instanceId} health returned ${response.status}.`,
    );
  }
  return response.json() as Promise<Record<string, unknown>>;
}

async function waitForHealth(running: RunningScaleBroker): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (running.child.exitCode !== null) {
      throw new Error(
        `Broker ${running.instanceId} exited during startup.\n${running.output}`,
      );
    }
    try {
      await brokerHealth(running);
      return;
    } catch {
      await delay(100);
    }
  }
  throw new Error(
    `Broker ${running.instanceId} did not become healthy.\n${running.output}`,
  );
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
