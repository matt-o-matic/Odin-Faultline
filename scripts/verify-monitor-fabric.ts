import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentInventory, AgentObservedState, CommandPayload, CommandRecord, IncidentListResponse, RepositoryDesiredState, SourceHealth } from "@faultline/contracts";
import { finalizeFixtureEndpoints } from "./fabric-test-fixture.js";

const root = resolve(import.meta.dirname, "..");
const temporaryDirectory = await mkdtemp(join(tmpdir(), "faultline-monitor-fabric-"));
const brokerPort = 9686;
const monitorPort = 9684;
const brokerUrl = `http://127.0.0.1:${brokerPort}`;
const monitorUrl = `http://127.0.0.1:${monitorPort}`;
const logPath = join(temporaryDirectory, "application.log");
const pm2Home = join(temporaryDirectory, "pm2");
const pm2LogPath = join(pm2Home, "logs", "acceptance-worker-error.log");
let broker: ChildProcess | undefined;
let monitor: ChildProcess | undefined;

try {
  await mkdir(join(pm2Home, "logs"), { recursive: true });
  await writeFile(logPath, "", "utf8");
  await writeFile(pm2LogPath, "", "utf8");
  broker = startBroker(true);
  await waitForUrl(`${brokerUrl}/health`);
  const setup = await fetch(`${brokerUrl}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Monitor Acceptance Admin", password: "monitor-acceptance-password" }),
  });
  assertResponse(setup, "portal setup");
  const cookie = setup.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Portal setup returned no session cookie.");
  let adminFetch = createAdminFetch(cookie);
  const enrollment = await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType: "monitor" }),
  });
  assertResponse(enrollment, "monitor enrollment token");
  const { token } = await enrollment.json() as { token: string };

  monitor = startMonitor(token, true);
  await waitForUrl(`${monitorUrl}/health`, () => internalHeaders());
  const enrollmentHealth = await fetch(`${monitorUrl}/health`, { headers: await internalHeaders() });
  const { fabric } = await enrollmentHealth.json() as { fabric: { agent?: AgentInventory; failure?: string } };
  if (!fabric.agent) throw new Error(fabric.failure ?? "Intake did not complete enrollment.");
  const blockedLocalControl = await fetch(`${monitorUrl}/api/source-command`, {
    method: "POST",
    headers: {
      ...await internalHeaders(),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type: "monitor.source.pause",
      data: { sourceId: "src_monitor_acceptance" },
    }),
  });
  if (blockedLocalControl.status !== 404) {
    throw new Error(
      `Fabric monitor exposed prototype local control (${blockedLocalControl.status}).`,
    );
  }
  const agent = await waitFor(async () => {
    const response = await adminFetch("/api/agents");
    if (!response.ok) return undefined;
    const body = await response.json() as { agents: AgentInventory[] };
    return body.agents.find((item) => item.type === "monitor");
  }, "monitor enrollment");
  assertResponse(await adminFetch(`/api/agents/${agent.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active" }),
  }), "monitor activation");
  await stopProcess(monitor);
  monitor = undefined;
  await stopProcess(broker);
  broker = undefined;
  await finalizeFixtureEndpoints(temporaryDirectory, [agent.id]);
  broker = startBroker(false);
  await waitForUrl(`${brokerUrl}/health`);
  adminFetch = createAdminFetch(await loginCookie());
  await assertLegacyEnrollmentUnavailable(adminFetch);
  monitor = startMonitor();
  await waitForUrl(`${monitorUrl}/health`, () => internalHeaders());

  const configurationResponse = await adminFetch("/api/configuration");
  assertResponse(configurationResponse, "configuration before provider");
  const configurationState = (
    await configurationResponse.json()
  ) as RepositoryDesiredState;
  const providerResponse = await adminFetch("/api/configuration/providers", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": configurationState.revisionId,
    },
    body: JSON.stringify({
      adapterId: "github",
      label: "Monitor fixture GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "acme",
      enabled: true,
    }),
  });
  assertResponse(providerResponse, "provider registration");
  const providerState = await providerResponse.json() as RepositoryDesiredState;
  const githubRegistration = providerState.configuration.providerRegistrations
    .find((registration) => registration.adapterId === "github");
  if (!githubRegistration) {
    throw new Error("Provider registration was not persisted.");
  }
  assertResponse(await adminFetch("/api/system/repositories/configuration", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": providerState.revisionId,
    },
    body: JSON.stringify({
      slug: "acme/monitor-fixture",
      defaultBranch: "main",
      testCommands: [],
      scm: {
        adapterId: "github",
        registrationId: githubRegistration.id,
      },
      tracker: {
        adapterId: "github",
        registrationId: githubRegistration.id,
      },
      associations: { services: ["Acceptance service"], processes: [], logPaths: [logPath] },
    }),
  }), "repository policy");
  const sourceExpectedRevision = await currentConfigurationRevision(adminFetch);
  const sourceResponse = await adminFetch("/api/configuration/sources", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": sourceExpectedRevision,
    },
    body: JSON.stringify({
      id: "src_monitor_acceptance",
      label: "Acceptance service",
      adapterId: "flat-file",
      environment: "production",
      enabled: true,
      repositorySlug: "acme/monitor-fixture",
      monitorAgentIds: [agent.id],
      paths: [logPath],
    }),
  });
  assertResponse(sourceResponse, "flat-file desired state");
  const desired = await sourceResponse.json() as RepositoryDesiredState;
  await waitFor(async () => {
    const response = await adminFetch("/api/agents");
    const body = await response.json() as { observedStates: AgentObservedState[] };
    const observed = body.observedStates.find((item) => item.agentId === agent.id);
    return observed?.appliedRevisionId === desired.revisionId
      && observed.sourceHealth?.some((source) => source.id === "src_monitor_acceptance" && source.status === "online")
      ? observed
      : undefined;
  }, "monitor desired-state reconciliation", 25_000);

  const firstMarker = `FIRST_${randomUUID()}`;
  await appendError(firstMarker);
  await waitForIncident(adminFetch, firstMarker);

  const pm2SourceResponse = await adminFetch("/api/configuration/sources", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": desired.revisionId,
    },
    body: JSON.stringify({
      id: "src_pm2_acceptance",
      label: "Acceptance PM2",
      adapterId: "pm2",
      environment: "production",
      enabled: true,
      repositorySlug: "acme/monitor-fixture",
      monitorAgentIds: [agent.id],
      processNames: ["acceptance-worker"],
    }),
  });
  assertResponse(pm2SourceResponse, "PM2 desired state");
  const pm2Desired = await pm2SourceResponse.json() as RepositoryDesiredState;
  await waitFor(async () => {
    const response = await adminFetch("/api/agents");
    const body = await response.json() as { observedStates: AgentObservedState[] };
    const observed = body.observedStates.find((item) => item.agentId === agent.id);
    return observed?.appliedRevisionId === pm2Desired.revisionId
      && observed.sourceHealth?.some((source) =>
        source.id === "src_pm2_acceptance" && source.status === "online")
      ? observed
      : undefined;
  }, "PM2 desired-state reconciliation", 25_000);
  const pm2Marker = `PM2_${randomUUID()}`;
  await appendFile(
    pm2LogPath,
    `${new Date().toISOString()} ERROR PM2 acceptance error ${pm2Marker}\n`,
    "utf8",
  );
  await waitForIncident(adminFetch, pm2Marker);
  await runCommand(adminFetch, agent.id, {
    type: "monitor.source.pause",
    data: { sourceId: "src_pm2_acceptance" },
  });
  const pausedPm2Marker = `PM2_PAUSED_${randomUUID()}`;
  await appendFile(
    pm2LogPath,
    `${new Date().toISOString()} ERROR PM2 paused error ${pausedPm2Marker}\n`,
    "utf8",
  );
  await delay(1_500);
  if (await findIncident(adminFetch, pausedPm2Marker)) {
    throw new Error("Paused PM2 source ingested an event before resume.");
  }
  await runCommand(adminFetch, agent.id, {
    type: "monitor.source.resume",
    data: { sourceId: "src_pm2_acceptance" },
  });
  await waitForIncident(adminFetch, pausedPm2Marker);
  await runCommand(adminFetch, agent.id, {
    type: "monitor.source.test",
    data: { sourceId: "src_pm2_acceptance" },
  });

  const appInsightsResponse = await adminFetch("/api/configuration/sources", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": pm2Desired.revisionId,
    },
    body: JSON.stringify({
      id: "src_app_insights_acceptance",
      label: "Acceptance App Insights",
      adapterId: "app-insights",
      environment: "production",
      enabled: true,
      repositorySlug: "acme/monitor-fixture",
      monitorAgentIds: [agent.id],
      workspaceId: "acceptance-workspace",
      query: "AppExceptions | project TimeGenerated, Message",
      credentialReference: "missing-acceptance",
      pollIntervalSeconds: 60,
    }),
  });
  assertResponse(appInsightsResponse, "App Insights desired state");
  const appInsightsDesired =
    await appInsightsResponse.json() as RepositoryDesiredState;
  const appInsightsHealth = await waitFor(async () => {
    const response = await adminFetch("/api/agents");
    const body =
      await response.json() as { observedStates: AgentObservedState[] };
    const observed = body.observedStates.find(
      (item) => item.agentId === agent.id,
    );
    const health = observed?.sourceHealth?.find(
      (source) => source.id === "src_app_insights_acceptance",
    );
    return observed?.appliedRevisionId === appInsightsDesired.revisionId
      && health?.status === "offline"
      ? health
      : undefined;
  }, "App Insights desired-state reconciliation", 25_000);
  if (
    appInsightsHealth.detail.includes("missing-acceptance")
    || appInsightsHealth.detail.includes("acceptance-workspace")
  ) {
    throw new Error("App Insights health exposed a local reference or workspace.");
  }
  await runCommand(adminFetch, agent.id, {
    type: "monitor.source.pause",
    data: { sourceId: "src_app_insights_acceptance" },
  });
  await waitForMonitorSource("src_app_insights_acceptance", "paused");
  await runCommand(adminFetch, agent.id, {
    type: "monitor.source.resume",
    data: { sourceId: "src_app_insights_acceptance" },
  });
  await waitForMonitorSource("src_app_insights_acceptance", "offline");
  await runCommand(
    adminFetch,
    agent.id,
    {
      type: "monitor.source.test",
      data: { sourceId: "src_app_insights_acceptance" },
    },
    "failed",
  );

  await runCommand(adminFetch, agent.id, { type: "monitor.source.pause", data: { sourceId: "src_monitor_acceptance" } });
  const pausedMarker = `PAUSED_${randomUUID()}`;
  await appendError(pausedMarker);
  await delay(1_500);
  if (await findIncident(adminFetch, pausedMarker)) throw new Error("Paused source ingested an event before resume.");
  await runCommand(adminFetch, agent.id, { type: "monitor.source.resume", data: { sourceId: "src_monitor_acceptance" } });
  await runCommand(adminFetch, agent.id, { type: "monitor.source.test", data: { sourceId: "src_monitor_acceptance" } });

  await stopProcess(broker);
  broker = undefined;
  const offlineMarker = `OFFLINE_${randomUUID()}`;
  await appendError(offlineMarker);
  await waitFor(async () => {
    const response = await fetch(`${monitorUrl}/health`, { headers: await internalHeaders() });
    if (!response.ok) return undefined;
    const body = await response.json() as { buffer?: { queued?: number } };
    return (body.buffer?.queued ?? 0) > 0 ? body.buffer!.queued : undefined;
  }, "offline event buffering", 10_000);

  await stopProcess(monitor);
  monitor = undefined;
  monitor = startMonitor();
  await waitForUrl(`${monitorUrl}/health`, () => internalHeaders());
  const restartMarker = `RESTART_${randomUUID()}`;
  await appendError(restartMarker);
  await waitFor(async () => {
    const response = await fetch(`${monitorUrl}/health`, { headers: await internalHeaders() });
    if (!response.ok) return undefined;
    const body = await response.json() as { buffer?: { queued?: number } };
    return (body.buffer?.queued ?? 0) >= 2 ? body.buffer!.queued : undefined;
  }, "restart recovery from cached desired state", 10_000);

  broker = startBroker(false);
  await waitForUrl(`${brokerUrl}/health`);
  adminFetch = createAdminFetch(await loginCookie());
  await waitForIncident(adminFetch, offlineMarker, 25_000);
  await waitForIncident(adminFetch, restartMarker, 25_000);
  await waitFor(async () => {
    const response = await fetch(`${monitorUrl}/health`, { headers: await internalHeaders() });
    const body = await response.json() as { buffer?: { queued?: number } };
    return body.buffer?.queued === 0 ? true : undefined;
  }, "buffer acknowledgement after reconnect", 15_000);

  process.stdout.write(`${JSON.stringify({ enrollment: true, desiredState: true, localControlBlocked: true, flatFile: true, pm2: true, appInsightsDesiredState: true, appInsightsSafeCredentialFailure: true, pauseResume: true, sourceTest: true, offlineBuffer: true, restartRecovery: true, reconnectDelivery: true })}\n`);
} finally {
  await Promise.all([stopProcess(monitor), stopProcess(broker)]);
  await rm(temporaryDirectory, { recursive: true, force: true });
}

function startBroker(compatibilityMode: boolean): ChildProcess {
  return spawn(process.execPath, [resolve(root, "services/broker/dist/index.js")], {
    cwd: root,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      NODE_ENV: "development",
      LOG_LEVEL: "error",
      FAULTLINE_BROKER_PORT: String(brokerPort),
      FAULTLINE_COMPATIBILITY_MODE: String(compatibilityMode),
      FAULTLINE_PROJECT_ROOT: temporaryDirectory,
      FAULTLINE_DATA_FILE: "broker.json",
    },
  });
}

function startMonitor(
  enrollmentToken?: string,
  compatibilityMode = false,
): ChildProcess {
  return spawn(process.execPath, [resolve(root, "services/monitor-agent/dist/index.js")], {
    cwd: root,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      NODE_ENV: "development",
      LOG_LEVEL: "error",
      FAULTLINE_COMPATIBILITY_MODE: String(compatibilityMode),
      FAULTLINE_PROJECT_ROOT: temporaryDirectory,
      FAULTLINE_BROKER_URL: brokerUrl,
      FAULTLINE_MONITOR_PORT: String(monitorPort),
      FAULTLINE_AGENT_TRANSPORT: "fabric",
      FAULTLINE_AGENT_IDENTITY_FILE: join(temporaryDirectory, "monitor-identity.json"),
      FAULTLINE_AGENT_DISPLAY_NAME: "Acceptance monitor",
      FAULTLINE_ENROLLMENT_TOKEN: enrollmentToken,
      PM2_HOME: pm2Home,
      FAULTLINE_PM2_DISCOVERY_INTERVAL_MS: "1000",
      FAULTLINE_AZURE_CREDENTIALS_FILE: "",
    },
  });
}

function createAdminFetch(cookie: string) {
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", brokerUrl);
    if (!["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase()) && !headers.has("idempotency-key")) headers.set("idempotency-key", `monitor-${randomUUID()}`);
    return fetch(`${brokerUrl}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(10_000) });
  };
}

async function loginCookie(): Promise<string> {
  const response = await fetch(`${brokerUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      password: "monitor-acceptance-password",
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

async function assertLegacyEnrollmentUnavailable(
  adminFetch: ReturnType<typeof createAdminFetch>,
): Promise<void> {
  if ((await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType: "monitor" }),
  })).status !== 404) {
    throw new Error(
      "Fabric-only broker still exposed legacy enrollment-token creation.",
    );
  }
  if ((await fetch(`${brokerUrl}/api/agent-enrollment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })).status !== 404) {
    throw new Error(
      "Fabric-only broker still exposed one-step Agent enrollment.",
    );
  }
}

async function currentConfigurationRevision(
  adminFetch: ReturnType<typeof createAdminFetch>,
): Promise<string> {
  const response = await adminFetch("/api/configuration");
  assertResponse(response, "current configuration");
  return (await response.json() as RepositoryDesiredState).revisionId;
}

async function runCommand(
  adminFetch: ReturnType<typeof createAdminFetch>,
  agentId: string,
  payload: CommandPayload,
  expectedState: CommandRecord["state"] = "succeeded",
): Promise<CommandRecord> {
  const created = await adminFetch("/api/commands", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target: { kind: "agent", agentId }, type: payload.type, payload }),
  });
  assertResponse(created, payload.type);
  const command = await created.json() as CommandRecord;
  try {
    return await waitFor(async () => {
      const response = await adminFetch("/api/commands");
      const commands = await response.json() as CommandRecord[];
      const current = commands.find((item) =>
        item.envelope.commandId === command.envelope.commandId);
      if (!current || ![
        "succeeded",
        "failed",
        "rejected",
        "cancelled",
        "expired",
        "dead-letter",
      ].includes(current.state)) return undefined;
      if (current.state !== expectedState) {
        throw new Error(
          `${payload.type} ended ${current.state}: ${
            current.message ?? "no detail"
          }`,
        );
      }
      return current;
    }, `${payload.type} completion`, 15_000);
  } catch (error) {
    const commands = await adminFetch("/api/commands")
      .then((response) => response.json())
      .catch(() => []);
    const health = await fetch(`${monitorUrl}/health`, {
      headers: await internalHeaders(),
    }).then((response) => response.text()).catch(() => "unavailable");
    throw new Error([
      error instanceof Error ? error.message : `${payload.type} failed.`,
      `Created command: ${JSON.stringify(command)}`,
      `Commands: ${JSON.stringify(commands)}`,
      `Monitor health: ${health}`,
    ].join("\n"));
  }
}

async function waitForMonitorSource(
  sourceId: string,
  status: SourceHealth["status"],
): Promise<SourceHealth> {
  return waitFor(async () => {
    const response = await fetch(`${monitorUrl}/health`, {
      headers: await internalHeaders(),
    });
    if (!response.ok) return undefined;
    const body = await response.json() as { sources?: SourceHealth[] };
    return body.sources?.find(
      (source) => source.id === sourceId && source.status === status,
    );
  }, `${sourceId} ${status} health`, 15_000);
}

async function appendError(marker: string): Promise<void> {
  await appendFile(logPath, `${JSON.stringify({ level: "error", message: `Acceptance error ${marker}`, service: "Acceptance service", environment: "production", timestamp: new Date().toISOString() })}\n`, "utf8");
}

async function findIncident(adminFetch: ReturnType<typeof createAdminFetch>, marker: string) {
  const response = await adminFetch("/api/incidents?page=1&pageSize=100&sort=newest");
  if (!response.ok) return undefined;
  const body = await response.json() as IncidentListResponse;
  return body.items.find((incident) => incident.error.message.includes(marker));
}

function waitForIncident(adminFetch: ReturnType<typeof createAdminFetch>, marker: string, timeout = 15_000) {
  return waitFor(() => findIncident(adminFetch, marker), `incident ${marker}`, timeout);
}

async function internalHeaders(): Promise<Record<string, string>> {
  const token = (await readFile(join(temporaryDirectory, "data", "internal-token"), "utf8")).trim();
  return { authorization: `Bearer ${token}` };
}

async function waitForUrl(url: string, headers: () => Promise<Record<string, string>> = async () => ({}), timeout = 15_000): Promise<void> {
  await waitFor(async () => {
    try { return (await fetch(url, { headers: await headers(), signal: AbortSignal.timeout(1_000) })).ok ? true : undefined; }
    catch { return undefined; }
  }, url, timeout);
}

async function waitFor<T>(probe: () => Promise<T | undefined>, label: string, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function stopProcess(process: ChildProcess | undefined): Promise<void> {
  if (!process || process.exitCode !== null) return;
  process.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolveExit) => process.once("exit", () => resolveExit())),
    delay(5_000).then(() => { if (process.exitCode === null) process.kill("SIGKILL"); }),
  ]);
}

function assertResponse(response: Response, action: string): void {
  if (!response.ok) throw new Error(`${action} failed (${response.status}).`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
