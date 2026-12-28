import {
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { rm } from "node:fs/promises";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  type AgentType,
  type ObservedError,
} from "@faultline/contracts";
import { BrokerStore } from "../../services/broker/src/store.js";
import { PostgresStateBackend } from "../../services/broker/src/state-backend.js";
import type { TenantResourceLimits } from "../../services/broker/src/tenant-limits.js";
import {
  brokerHealth,
  startScaleBroker,
  stopScaleBroker,
  type RunningScaleBroker,
} from "./broker-process.js";
import {
  closeAgent,
  completeCommand,
  connectAgent,
  expectConnectionRejected,
  mintAgentToken,
  waitForAgentClose,
  waitForCommand,
  type ConnectedScaleAgent,
  type ScaleAgentFixture,
} from "./agent-client.js";

const databaseUrl = requiredEnvironment("DATABASE_URL");
const alphaOrganization = "org_scale_alpha";
const betaOrganization = "org_scale_beta";
const tokenKeyRing = agentTokenKeyRing();
const backend = new PostgresStateBackend(databaseUrl);
const limits: TenantResourceLimits = {
  pendingCommands: 1_000,
  openInvestigations: 1_000,
  artifacts: 1_000,
  pendingTriage: 1_000,
};
const store = new BrokerStore(backend, {
  pairingDisplaySecret:
    "scale-pairing-display-secret-with-more-than-32-characters",
  tenantLimits: limits,
});
const brokers: RunningScaleBroker[] = [];
const connections: ConnectedScaleAgent[] = [];
const streams: Response[] = [];

try {
  await store.initialize();
  await establishUsers();
  const monitors = await Promise.all(
    Array.from({ length: 12 }, (_, index) => enrollAgent(
      "monitor",
      index < 6 ? alphaOrganization : betaOrganization,
      `Intake ${index + 1}`,
    )),
  );
  const developers = await Promise.all([
    enrollAgent("developer", alphaOrganization, "Developer Alpha 1"),
    enrollAgent("developer", alphaOrganization, "Developer Alpha 2"),
    enrollAgent("developer", betaOrganization, "Developer Beta 1"),
  ]);

  const firstBroker = await startScaleBroker({
    databaseUrl,
    instanceId: "broker_scale_intake",
    port: 9681,
    agentTokenKeyRing: tokenKeyRing,
    maximumInFlightRequests: 32,
    reservedCriticalRequests: 8,
    maximumAgentConnections: 12,
    maximumAgentConnectionsPerTenant: 6,
  });
  brokers.push(firstBroker);
  const secondBroker = await startScaleBroker({
    databaseUrl,
    instanceId: "broker_scale_failover",
    port: 9684,
    agentTokenKeyRing: tokenKeyRing,
    maximumInFlightRequests: 3,
    reservedCriticalRequests: 1,
    maximumAgentConnections: 20,
    maximumAgentConnectionsPerTenant: 20,
  });
  brokers.push(secondBroker);

  await proveReservedControlCapacity(secondBroker);
  for (const [index, fixture] of [...monitors, ...developers].entries()) {
    await mintAgentToken(
      secondBroker.origin,
      fixture,
      `scale-token-nonce-${index}-${randomUUID()}`,
    );
  }

  const intakeConnections: ConnectedScaleAgent[] = [];
  for (const [index, fixture] of monitors.entries()) {
    const connected = await connectAgent(
      firstBroker.origin,
      fixture,
      sessionId(`intake-${index}`),
    ).catch((error) => {
      throw new Error(
        `Initial Intake connection ${index + 1} failed: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    });
    intakeConnections.push(connected);
    connections.push(connected);
  }
  await expectConnectionRejected(
    firstBroker.origin,
    monitors[0]!,
    sessionId("tenant-cap"),
  );

  const developerConnections: ConnectedScaleAgent[] = [];
  for (const [index, fixture] of developers.entries()) {
    const connected = await connectAgent(
      secondBroker.origin,
      fixture,
      sessionId(`developer-${index}`),
    );
    developerConnections.push(connected);
    connections.push(connected);
  }
  assertConnectionCount(await brokerHealth(firstBroker), "agent", 12);
  assertConnectionCount(await brokerHealth(secondBroker), "agent", 3);

  await proveStationCapacity(developers);

  const closeWaiters = intakeConnections.map(waitForAgentClose);
  await stopScaleBroker(firstBroker, true);
  await Promise.all(closeWaiters);
  await rm(firstBroker.projectRoot, {
    recursive: true,
    force: true,
  });
  const survivingBrokers = brokers.filter((broker) => broker !== firstBroker);
  brokers.splice(0, brokers.length, ...survivingBrokers);
  for (const connection of intakeConnections) {
    const index = connections.indexOf(connection);
    if (index >= 0) connections.splice(index, 1);
  }

  const reconnectedMonitors: ConnectedScaleAgent[] = [];
  for (const [index, fixture] of monitors.entries()) {
    const connected = await connectAgent(
      secondBroker.origin,
      fixture,
      sessionId(`failover-${index}`),
    );
    reconnectedMonitors.push(connected);
    connections.push(connected);
  }
  assertConnectionCount(await brokerHealth(secondBroker), "agent", 15);
  await proveSingleDelivery(
    secondBroker,
    reconnectedMonitors[0]!,
    reconnectedMonitors.filter((connection) =>
      connection.fixture.agent.organizationId === betaOrganization),
  );
  await publishOneError(secondBroker, reconnectedMonitors[0]!);
  await proveAuthoritativeSessions(monitors);

  process.stdout.write([
    "Disposable initial-scale broker drill passed:",
    "- two tenants and two durable user memberships",
    "- twelve Intake endpoints and three Developer stations",
    "- per-tenant Agent connection shedding with close code 1013",
    "- ordinary-request saturation preserved auth and health capacity",
    "- default station concurrency one and configured concurrency two",
    "- queued backlog remained durable and tenant scoped",
    "- forced broker loss followed by all twelve Intake reconnects",
    "- one targeted command completed once without cross-tenant delivery",
    "- one authenticated production error entered durable intake",
    "",
  ].join("\n"));
} catch (error) {
  for (const broker of brokers) {
    process.stderr.write(
      `\n--- ${broker.instanceId} output ---\n${broker.output}\n`,
    );
  }
  throw error;
} finally {
  for (const connection of connections.splice(0)) closeAgent(connection);
  for (const stream of streams.splice(0)) {
    await stream.body?.cancel().catch(() => undefined);
  }
  for (const broker of brokers.splice(0).reverse()) {
    await stopScaleBroker(broker).catch(() => undefined);
    await rm(broker.projectRoot, {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
  await backend.close().catch(() => undefined);
}

async function establishUsers(): Promise<void> {
  await store.establishTenantMembership({
    organizationId: alphaOrganization,
    issuer: "https://identity.scale.test",
    subject: "alpha-user",
    displayName: "Alpha User",
    providerRoles: ["tenant-admin"],
  });
  await store.establishTenantMembership({
    organizationId: betaOrganization,
    issuer: "https://identity.scale.test",
    subject: "beta-user",
    displayName: "Beta User",
    providerRoles: ["tenant-admin"],
  });
}

async function enrollAgent(
  agentType: AgentType,
  organizationId: string,
  displayName: string,
): Promise<ScaleAgentFixture> {
  const enrollment = await store.createEnrollmentToken({
    organizationId,
    agentType,
    actor: `oidc:${organizationId}:admin`,
  });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName,
    publicKeyJwk: publicKey.export({
      format: "jwk",
    }) as Record<string, unknown>,
    platform: {
      os: "linux",
      architecture: "x64",
      version: "scale-test",
    },
    capabilities: [{
      id: `${agentType}.status`,
      version: 1,
    }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  const agent = await store.setAgentStatus(
    organizationId,
    enrolled.id,
    "active",
    `oidc:${organizationId}:admin`,
  );
  if (!agent) throw new Error("Scale Agent activation failed.");
  return { agent, privateKey };
}

async function proveReservedControlCapacity(
  broker: RunningScaleBroker,
): Promise<void> {
  const setup = await fetch(`${broker.origin}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Scale Administrator",
      password: "scale-administrator-password",
    }),
  });
  if (!setup.ok) {
    throw new Error(`Scale portal setup failed with ${setup.status}.`);
  }
  const cookie = setup.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Scale portal setup returned no cookie.");
  for (let index = 0; index < 2; index += 1) {
    const stream = await fetch(`${broker.origin}/api/stream`, {
      headers: { cookie },
    });
    if (!stream.ok) {
      throw new Error(`Scale stream ${index} failed with ${stream.status}.`);
    }
    streams.push(stream);
  }
  const shed = await fetch(`${broker.origin}/api/incidents`, {
    headers: { cookie },
  });
  if (
    shed.status !== 503
    || (await shed.json() as { code?: unknown }).code
      !== "FAULTLINE_BROKER_SATURATED"
  ) throw new Error("Ordinary traffic was not shed at the reserved boundary.");
  const session = await fetch(`${broker.origin}/api/auth/session`, {
    headers: { cookie },
  });
  if (!session.ok) {
    throw new Error("Reserved authentication capacity was not available.");
  }
  await brokerHealth(broker);
  for (const stream of streams.splice(0)) {
    await stream.body?.cancel();
  }
  await waitForRequestOccupancy(broker, 0);
}

async function proveStationCapacity(
  developers: ScaleAgentFixture[],
): Promise<void> {
  const jobs = [];
  for (let index = 0; index < 4; index += 1) {
    const recorded = await store.recordError(scaleError(
      alphaOrganization,
      `capacity-${index}`,
    ));
    const job = await store.createJob(
      recorded.incident.id,
      alphaOrganization,
    );
    if (!job) throw new Error("Scale investigation was not queued.");
    jobs.push(job);
  }
  const defaultStation = developers[0]!.agent.id;
  const configuredStation = developers[1]!.agent.id;
  if (!await store.claimNextJob(
    defaultStation,
    undefined,
    alphaOrganization,
    45,
    1,
  )) throw new Error("Default-capacity station did not claim work.");
  if (await store.claimNextJob(
    defaultStation,
    undefined,
    alphaOrganization,
    45,
    1,
  )) throw new Error("Default-capacity station exceeded one active job.");
  if (!await store.claimNextJob(
    configuredStation,
    undefined,
    alphaOrganization,
    45,
    2,
  ) || !await store.claimNextJob(
    configuredStation,
    undefined,
    alphaOrganization,
    45,
    2,
  )) throw new Error("Configured-capacity station did not claim two jobs.");
  const queued = (await store.listJobs({
    organizationId: alphaOrganization,
    page: 1,
    pageSize: 20,
    sort: "oldest",
  })).items.filter((job) => job.state === "queued");
  if (queued.length !== 1) {
    throw new Error(`Expected one durable backlog item, found ${queued.length}.`);
  }
}

async function proveSingleDelivery(
  broker: RunningScaleBroker,
  target: ConnectedScaleAgent,
  foreign: ConnectedScaleAgent[],
): Promise<void> {
  let foreignDeliveries = 0;
  const foreignListener = (data: Buffer) => {
    try {
      if ((JSON.parse(data.toString()) as { type?: unknown }).type === "command") {
        foreignDeliveries += 1;
      }
    } catch {
      // Ignore non-command frames.
    }
  };
  for (const connection of foreign) {
    connection.socket.on("message", foreignListener);
  }
  // Contain a socket-wait rejection even if command persistence fails first;
  // otherwise cleanup can mask the authoritative store error.
  const delivery = waitForCommand(target).then(
    (received) => ({ received }),
    (deliveryError: unknown) => ({ deliveryError }),
  );
  const command = await store.createCommand(CommandEnvelopeSchema.parse({
    schemaVersion: CONTRACT_VERSION,
    commandId: `cmd_scale_${randomUUID()}`,
    organizationId: alphaOrganization,
    target: {
      kind: "agent",
      agentId: target.fixture.agent.id,
    },
    type: "agent.status.refresh",
    payload: {
      type: "agent.status.refresh",
      data: {},
    },
    requestedBy: "oidc:scale-admin",
    requestedAt: new Date().toISOString(),
    idempotencyKey: `scale-command-${randomUUID()}`,
    correlationId: `cor_scale_${randomUUID()}`,
    traceId: `trace_scale_${randomUUID()}`,
    approvalIds: [],
  }));
  const deliveryResult = await delivery;
  if ("deliveryError" in deliveryResult) {
    throw deliveryResult.deliveryError;
  }
  const { received } = deliveryResult;
  if (received.envelope.commandId !== command.envelope.commandId) {
    throw new Error("Scale command delivery returned the wrong command.");
  }
  await completeCommand(
    broker.origin,
    target,
    command.envelope.commandId,
  );
  await delay(750);
  for (const connection of foreign) {
    connection.socket.off("message", foreignListener);
  }
  if (foreignDeliveries) {
    throw new Error("A command crossed the tenant delivery boundary.");
  }
  const persisted = (await store.listCommands(alphaOrganization)).filter(
    (candidate) =>
      candidate.envelope.commandId === command.envelope.commandId,
  );
  if (persisted.length !== 1 || persisted[0]?.state !== "succeeded") {
    throw new Error("Scale command did not complete exactly once.");
  }
}

async function publishOneError(
  broker: RunningScaleBroker,
  monitor: ConnectedScaleAgent,
): Promise<void> {
  await delay(1_000);
  const response = await fetch(`${broker.origin}/api/agent/events/errors`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${monitor.fixture.accessToken}`,
      "content-type": "application/json",
      "x-faultline-contract-version": String(CONTRACT_VERSION),
    },
    body: JSON.stringify(scaleError(
      alphaOrganization,
      "authenticated-intake",
    )),
  });
  if (response.status !== 201) {
    throw new Error(
      `Authenticated scale intake failed with ${response.status}: ${await response.text()}`,
    );
  }
}

async function proveAuthoritativeSessions(
  monitors: ScaleAgentFixture[],
): Promise<void> {
  for (const fixture of monitors) {
    const sessions = await store.listAgentSessions(
      fixture.agent.organizationId,
      2_000,
    );
    const active = sessions.filter((session) =>
      session.agentId === fixture.agent.id
      && session.state === "active");
    if (active.length !== 1
      || active[0]?.brokerInstanceId !== "broker_scale_failover") {
      throw new Error(
        `Agent ${fixture.agent.id} did not retain one failover session.`,
      );
    }
  }
}

async function waitForRequestOccupancy(
  broker: RunningScaleBroker,
  expected: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const health = await brokerHealth(broker);
    const active = admissionActiveRequests(health);
    if (active === expected) return;
    await delay(50);
  }
  throw new Error(`Broker request occupancy did not return to ${expected}.`);
}

function assertConnectionCount(
  health: Record<string, unknown>,
  kind: "agent" | "realtime",
  expected: number,
): void {
  const admission = health.admission as {
    connections?: Record<string, { active?: unknown }>;
  } | undefined;
  if (admission?.connections?.[kind]?.active !== expected) {
    throw new Error(
      `Expected ${expected} active ${kind} connections, got `
      + `${String(admission?.connections?.[kind]?.active)}.`,
    );
  }
}

function admissionActiveRequests(
  health: Record<string, unknown>,
): number | undefined {
  return (health.admission as {
    requests?: { active?: number };
  } | undefined)?.requests?.active;
}

function scaleError(
  organizationId: string,
  label: string,
): ObservedError {
  return {
    organizationId,
    source: "flat-file",
    service: `scale-${label}`,
    environment: "production",
    severity: "error",
    message: `Scale error ${label}`,
    occurredAt: new Date().toISOString(),
    repository: { slug: `scale/${label}` },
    attributes: {},
  };
}

function agentTokenKeyRing(): string {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const kid = `atk_scale_${randomUUID()}`;
  return JSON.stringify({
    schemaVersion: 1,
    activeKid: kid,
    keys: [{
      kid,
      privateKey: privateKey.export({ format: "jwk" }),
      publicKey: publicKey.export({ format: "jwk" }),
      createdAt: new Date().toISOString(),
    }],
  });
}

function sessionId(label: string): string {
  return `ses_${label.replace(/[^\w.-]/g, "-")}_${randomUUID()}`;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for the scale drill.`);
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(
    resolveDelay,
    milliseconds,
  ));
}
