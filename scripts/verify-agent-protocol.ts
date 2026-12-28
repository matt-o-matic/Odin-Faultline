import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import WebSocket from "ws";
import {
  AGENT_TRANSPORT_VERSION,
  agentTokenProof,
  CONTRACT_VERSION,
  type AgentInventory,
  type CommandRecord,
} from "@faultline/contracts";
import { AgentRuntime } from "@faultline/agent-runtime";

const root = resolve(import.meta.dirname, "..");
const temporaryDirectory = await mkdtemp(join(tmpdir(), "faultline-agent-protocol-"));
const port = 9686;
const base = `http://127.0.0.1:${port}`;
let broker = startBroker(true);

try {
  await waitForBroker();
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Integration Admin", password: "integration-password-123" }),
  });
  assertResponse(setup, "portal setup");
  let cookie = setup.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Portal setup did not return a session cookie.");
  const adminFetch = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie!);
    headers.set("origin", base);
    if (!["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase()) && !headers.has("idempotency-key")) {
      headers.set("idempotency-key", `integration-${randomUUID()}`);
    }
    return fetch(`${base}${path}`, { ...init, headers });
  };

  const enrollmentTokenResponse = await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType: "developer" }),
  });
  assertResponse(enrollmentTokenResponse, "enrollment-token creation");
  const { token: enrollmentToken } = await enrollmentTokenResponse.json() as { token: string };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const enrollmentResponse = await fetch(`${base}/api/agent-enrollment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enrollmentToken,
      displayName: "Integration station",
      publicKeyJwk: publicKey.export({ format: "jwk" }),
      platform: { os: "windows", architecture: "x64", version: "test" },
      capabilities: [{ id: "developer.status", version: 1 }],
    }),
  });
  assertResponse(enrollmentResponse, "agent enrollment");
  const { agent } = await enrollmentResponse.json() as {
    agent: AgentInventory;
  };
  const retainedIdentityPath = join(
    temporaryDirectory,
    "retained-developer-identity.json",
  );
  await writeFile(
    retainedIdentityPath,
    `${JSON.stringify({
      version: 3,
      agent,
      privateKey: {
        kind: "restricted-file",
        value: JSON.stringify(privateKey.export({ format: "jwk" })),
      },
      keyCreatedAt: new Date().toISOString(),
      completedCommands: [],
      pendingCommands: [],
    }, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  assertResponse(await adminFetch(`/api/agents/${agent.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active" }),
  }), "agent activation");
  await stopProcess(broker);
  broker = startBroker(false);
  await waitForBroker();
  cookie = await loginCookie();
  if ((await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType: "developer" }),
  })).status !== 404) {
    throw new Error(
      "Fabric-only cutover still exposed legacy enrollment-token creation.",
    );
  }
  if ((await fetch(`${base}/api/agent-enrollment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })).status !== 404) {
    throw new Error(
      "Fabric-only cutover still exposed one-step Agent enrollment.",
    );
  }

  const timestamp = new Date().toISOString();
  const nonce = "integration-nonce-value-123";
  const signature = sign(null, Buffer.from(agentTokenProof(agent.id, timestamp, nonce)), privateKey).toString("base64url");
  const accessResponse = await fetch(`${base}/api/agent-tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: agent.id,
      transportVersion: AGENT_TRANSPORT_VERSION,
      timestamp,
      nonce,
      signature,
    }),
  });
  assertResponse(accessResponse, "agent access-token minting");
  const { accessToken } = await accessResponse.json() as { accessToken: string };
  const firstSessionId = sessionId("first");
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/agent/socket`, {
    headers: agentHeaders(accessToken, firstSessionId),
  });
  const firstConnected = waitForSessionConnected(
    socket,
    firstSessionId,
  );
  await waitForSocketOpen(socket);
  await firstConnected;

  const firstDelivery = waitForCommand(socket);
  const commandBody = JSON.stringify({
    target: { kind: "agent", agentId: agent.id },
    type: "developer.status.refresh",
    payload: { type: "developer.status.refresh", data: {} },
  });
  const commandResponse = await adminFetch("/api/commands", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "integration-status-refresh" },
    body: commandBody,
  });
  assertResponse(commandResponse, "command creation");
  const command = await firstDelivery;
  for (const state of ["acknowledged", "running", "succeeded"] as const) {
    const transition = await fetch(`${base}/api/agent/commands/${command.envelope.commandId}`, {
      method: "PATCH",
      headers: agentHeaders(accessToken, firstSessionId, true),
      body: JSON.stringify({ state }),
    });
    assertResponse(transition, `command transition ${state}`);
  }
  const commandsResponse = await adminFetch("/api/commands");
  assertResponse(commandsResponse, "command inspection");
  const commands = await commandsResponse.json() as CommandRecord[];
  if (commands[0]?.state !== "succeeded") throw new Error("Command did not reach succeeded state.");
  assertResponse(await adminFetch("/api/commands", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "integration-status-refresh" },
    body: commandBody,
  }), "idempotent command replay");
  const afterReplay = await (await adminFetch("/api/commands")).json() as CommandRecord[];
  if (afterReplay.filter((item) => item.envelope.idempotencyKey === "integration-status-refresh").length !== 1) throw new Error("Idempotent command creation produced a duplicate.");

  const retiredConfigurationDelivery = waitForCommand(socket);
  assertResponse(await adminFetch("/api/commands", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "integration-retired-configuration",
    },
    body: JSON.stringify({
      target: { kind: "agent", agentId: agent.id },
      type: "developer.configuration.apply",
      payload: {
        type: "developer.configuration.apply",
        data: { revisionId: "rev_retired-integration" },
      },
      expiresAt: new Date(Date.now() + 1_000).toISOString(),
    }),
  }), "retired configuration command creation");
  const retiredConfiguration = await retiredConfigurationDelivery;
  await delay(2_500);

  const terminalReplayDelivery = waitForCommand(socket);
  assertResponse(await adminFetch("/api/commands", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "integration-terminal-replay",
    },
    body: commandBody,
  }), "terminal replay command creation");
  const terminalReplay = await terminalReplayDelivery;
  for (const state of ["acknowledged", "running", "succeeded"] as const) {
    const retiredUpdate = await fetch(
      `${base}/api/agent/commands/${retiredConfiguration.envelope.commandId}`,
      {
        method: "PATCH",
        headers: agentHeaders(accessToken, firstSessionId, true),
        body: JSON.stringify({ state }),
      },
    );
    if (retiredUpdate.status !== 204) {
      throw new Error(
        `Retired configuration update ${state} returned ${retiredUpdate.status}.`,
      );
    }
  }
  assertResponse(await fetch(
    `${base}/api/agent/commands/${terminalReplay.envelope.commandId}`,
    {
      method: "PATCH",
      headers: agentHeaders(accessToken, firstSessionId, true),
      body: JSON.stringify({ state: "succeeded" }),
    },
  ), "terminal result replay from a lease");
  const missingCompletion = await fetch(
    `${base}/api/agent/commands/cmd_locally-retained-terminal`,
    {
      method: "PATCH",
      headers: agentHeaders(accessToken, firstSessionId, true),
      body: JSON.stringify({ state: "succeeded" }),
    },
  );
  if (missingCompletion.status !== 404) {
    throw new Error(
      `Unknown command completion returned ${missingCompletion.status}.`,
    );
  }

  const abandonedDelivery = waitForCommand(socket);
  assertResponse(await adminFetch("/api/commands", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "integration-abandoned-lease" },
    body: commandBody,
  }), "abandoned command creation");
  const abandoned = await abandonedDelivery;
  const outageClosed = waitForSocketClose(socket);
  await stopProcess(broker);
  await outageClosed;
  await delay(2_500);
  broker = startBroker(false);
  await waitForBroker();
  cookie = await loginCookie();

  const secondSessionId = sessionId("second");
  const reconnected = new WebSocket(
    `ws://127.0.0.1:${port}/api/agent/socket`,
    { headers: agentHeaders(accessToken, secondSessionId) },
  );
  const recoveredDelivery = waitForCommand(reconnected);
  const secondConnected = waitForSessionConnected(
    reconnected,
    secondSessionId,
  );
  await waitForSocketOpen(reconnected);
  await secondConnected;
  const recovered = await recoveredDelivery;
  if (recovered.envelope.commandId !== abandoned.envelope.commandId || recovered.attempts < 2) throw new Error("Abandoned command lease was not recovered after reconnect.");
  for (const state of ["acknowledged", "running", "succeeded"] as const) {
    assertResponse(await fetch(`${base}/api/agent/commands/${recovered.envelope.commandId}`, {
      method: "PATCH",
      headers: agentHeaders(accessToken, secondSessionId, true),
      body: JSON.stringify({ state }),
    }), `recovered command transition ${state}`);
  }

  const replaced = waitForSocketClose(reconnected);
  const thirdSessionId = sessionId("third");
  const replacement = new WebSocket(
    `ws://127.0.0.1:${port}/api/agent/socket`,
    { headers: agentHeaders(accessToken, thirdSessionId) },
  );
  const thirdConnected = waitForSessionConnected(
    replacement,
    thirdSessionId,
  );
  await waitForSocketOpen(replacement);
  await thirdConnected;
  await Promise.race([
    replaced,
    delay(5_000).then(() => {
      throw new Error("Replaced agent WebSocket remained connected.");
    }),
  ]);

  replacement.close(1000, "Integration polling-retirement test");
  await waitForSocketClose(replacement);
  const retiredPollResponse = await fetch(
    `${base}/api/agent/commands/next`,
    { headers: agentHeaders(accessToken, sessionId("retired-poll")) },
  );
  if (retiredPollResponse.status !== 410) {
    throw new Error(
      `Retired command polling endpoint returned ${retiredPollResponse.status}.`,
    );
  }

  const finalSessionId = sessionId("final");
  const finalSocket = new WebSocket(
    `ws://127.0.0.1:${port}/api/agent/socket`,
    { headers: agentHeaders(accessToken, finalSessionId) },
  );
  const finalConnected = waitForSessionConnected(
    finalSocket,
    finalSessionId,
  );
  await waitForSocketOpen(finalSocket);
  await finalConnected;
  const revoked = waitForSocketClose(finalSocket);
  assertResponse(await adminFetch(`/api/agents/${agent.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "revoked" }) }), "agent revocation");
  await Promise.race([revoked, delay(5_000).then(() => { throw new Error("Revoked agent WebSocket remained connected."); })]);
  const rejectedAccess = await fetch(`${base}/api/agent/commands/next`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      "x-faultline-contract-version": String(CONTRACT_VERSION),
      "x-faultline-agent-transport-version": String(
        AGENT_TRANSPORT_VERSION,
      ),
    },
    signal: AbortSignal.timeout(5_000),
  });
  if (rejectedAccess.status !== 401) throw new Error(`Revoked access token remained valid (${rejectedAccess.status}).`);
  const retainedIdentity = await readFile(retainedIdentityPath, "utf8");
  const restarted = new AgentRuntime({
    brokerUrl: base,
    agentType: "developer",
    capabilities: [{ id: "developer.status", version: 1 }],
    identityPath: retainedIdentityPath,
  });
  const restartedAgent = await restarted.initialize();
  if (restartedAgent.id !== agent.id) {
    throw new Error("Retained endpoint identity changed during restart.");
  }
  let retainedReconnectDenied = false;
  try {
    await restarted.authenticatedFetch(
      "/api/agent/desired-state/repositories",
    );
  } catch (error) {
    retainedReconnectDenied = /revoked|awaiting activation/i.test(
      error instanceof Error ? error.message : "",
    );
  } finally {
    restarted.stop();
  }
  if (!retainedReconnectDenied) {
    throw new Error(
      "Retained post-removal endpoint identity minted fresh broker access.",
    );
  }
  if (await readFile(retainedIdentityPath, "utf8") !== retainedIdentity) {
    throw new Error(
      "Rejected retained-identity reconnect mutated preserved metadata.",
    );
  }
  const deniedMetrics = await fetch(`${base}/metrics`);
  if (deniedMetrics.status !== 401) throw new Error(`Aggregate metrics allowed an unauthenticated request (${deniedMetrics.status}).`);
  const internalToken = (await readFile(join(temporaryDirectory, "data", "internal-token"), "utf8")).trim();
  const aggregateMetrics = await fetch(`${base}/metrics`, {
    headers: { authorization: `Bearer ${internalToken}` },
  });
  assertResponse(aggregateMetrics, "authenticated aggregate metrics");
  const aggregateDocument = await aggregateMetrics.text();
  if (!aggregateDocument.includes("faultline_command_latency_seconds_p95")) {
    throw new Error("Aggregate metrics omitted the bounded command latency projection.");
  }
  const tenantMetrics = await adminFetch("/api/system/metrics");
  assertResponse(tenantMetrics, "tenant metrics");
  const tenantSnapshot = await tenantMetrics.json() as {
    organizationId?: string;
    commandRetries?: number;
    agentStates?: { connectivity?: unknown[] };
  };
  if (
    !tenantSnapshot.organizationId
    || typeof tenantSnapshot.commandRetries !== "number"
    || !Array.isArray(tenantSnapshot.agentStates?.connectivity)
  ) {
    throw new Error("Tenant metrics returned an invalid projection.");
  }
  const auditResponse = await adminFetch(
    "/api/system/audit?page=1&pageSize=25&actionPrefix=command.",
  );
  assertResponse(auditResponse, "tenant audit projection");
  const auditPage = await auditResponse.json() as {
    total?: number;
    items?: Array<{ correlationId?: string }>;
  };
  if (
    !auditPage.total
    || !auditPage.items?.some((audit) => Boolean(audit.correlationId))
  ) {
    throw new Error("Tenant audit projection omitted correlated command activity.");
  }
  process.stdout.write(`${JSON.stringify({ enrollment: agent.status, activation: true, websocketPush: true, pollingRetired: true, authoritativeSessionReplacement: true, idempotency: true, terminalReplayRecovery: true, brokerOutageRecovery: true, abandonedLeaseRecovery: true, revocation: true, retainedIdentityReconnectDenied: true, command: "succeeded", observability: true })}\n`);
} finally {
  await stopProcess(broker);
  await rm(temporaryDirectory, { recursive: true, force: true });
}

function startBroker(compatibilityMode: boolean): ChildProcess {
  return spawn(
    process.execPath,
    [resolve(root, "services/broker/dist/index.js")],
    {
      cwd: root,
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        FAULTLINE_BROKER_PORT: String(port),
        FAULTLINE_COMPATIBILITY_MODE: String(compatibilityMode),
        FAULTLINE_PROJECT_ROOT: temporaryDirectory,
        FAULTLINE_DATA_FILE: "broker.json",
        FAULTLINE_COMMAND_LEASE_SECONDS: "2",
        LOG_LEVEL: "error",
      },
    },
  );
}

async function loginCookie(): Promise<string> {
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      password: "integration-password-123",
    }),
  });
  assertResponse(response, "portal login after broker restart");
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) {
    throw new Error(
      "Portal login after broker restart returned no session cookie.",
    );
  }
  return cookie;
}

async function stopProcess(process: ChildProcess): Promise<void> {
  if (process.exitCode !== null) return;
  process.kill();
  await new Promise<void>((resolveExit) => {
    process.once("exit", () => resolveExit());
  });
}

async function waitForBroker(): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // Startup retry.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error("Disposable broker did not start.");
}

function assertResponse(response: Response, action: string): void {
  if (!response.ok) throw new Error(`${action} failed (${response.status}).`);
}

function waitForCommand(socket: WebSocket): Promise<CommandRecord> {
  return new Promise((resolveCommand, rejectCommand) => {
    const timer = setTimeout(() => rejectCommand(new Error("WebSocket command delivery timed out.")), 5_000);
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type?: string; command?: CommandRecord };
      if (message.type !== "command" || !message.command) return;
      clearTimeout(timer);
      resolveCommand(message.command);
    });
  });
}

function waitForSocketOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolveOpen, rejectOpen) => {
    socket.once("open", resolveOpen);
    socket.once("error", rejectOpen);
  });
}

function waitForSessionConnected(
  socket: WebSocket,
  expectedSessionId: string,
): Promise<void> {
  return new Promise((resolveConnected, rejectConnected) => {
    const timer = setTimeout(
      () => rejectConnected(
        new Error("WebSocket session confirmation timed out."),
      ),
      5_000,
    );
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        type?: unknown;
        sessionId?: unknown;
      };
      if (message.type !== "connected") return;
      clearTimeout(timer);
      if (message.sessionId !== expectedSessionId) {
        rejectConnected(new Error(
          "Broker confirmed an unexpected agent session.",
        ));
        return;
      }
      resolveConnected();
    });
  });
}

function waitForSocketClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolveClose) => socket.once("close", () => resolveClose()));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function sessionId(label: string): string {
  return `ses_${label}_${randomUUID().replaceAll("-", "")}`;
}

function agentHeaders(
  accessToken: string,
  activeSessionId: string,
  json = false,
): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    "x-faultline-contract-version": String(CONTRACT_VERSION),
    "x-faultline-agent-transport-version": String(
      AGENT_TRANSPORT_VERSION,
    ),
    "x-faultline-session-id": activeSessionId,
    ...(json ? { "content-type": "application/json" } : {}),
  };
}
