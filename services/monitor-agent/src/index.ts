import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { AgentDiagnosticRecorder, AgentRuntime, enableEndpointHardware, AgentUpdater, compareAgentVersions, currentPlatform, readSupervisorUpdateStatus, safeAgentFailure, validateDesiredState, type CommandExecutionResult } from "@faultline/agent-runtime";
import { CommandPayloadSchema, ErrorEventBatchAcknowledgementSchema, ObservedErrorSchema, PORTS, RepositoryConfigurationSchema, RepositoryDesiredStateSchema, RepositoryRefSchema, safeErrorMessage, type AgentObservedState, type AgentReleaseControl, type CommandPayload, type CommandRecord, type ErrorEventDelivery, type ObservedError, type RepositoryConfiguration, type RepositoryRef } from "@faultline/contracts";
import Fastify from "fastify";
import {
  cancelInstalledUpdatePeer,
  createInstalledDecommissionController,
  DecommissionWorkloadGate,
  InstalledDeviceUpdateCoordinator,
  parseOptionalEmbeddedReleaseTrust,
  prepareInstalledUpdatePeer,
  readInstallationRecord,
  releaseStateObservation,
  releaseStateSummary,
  UpdateReconciliationSignal,
  type InstalledDecommissionController,
} from "@faultline/device-lifecycle";
import { AzureMonitorSource } from "./azure-monitor.js";
import { IntakeDesiredStateStore } from "./desired-state-store.js";
import { applyConfigurationTransaction } from "./configuration-transaction.js";
import { FileMonitor } from "./file-monitor.js";
import { EventBuffer } from "./event-buffer.js";
import { internalGuard, readInternalToken } from "./internal-auth.js";
import { Pm2MonitorSource } from "./pm2-monitor.js";
import {
  intakeSourcesMayRun,
  resolveIntakeRuntimePolicy,
} from "./runtime-policy.js";

import { intakeEnvironment } from "./intake-environment.js";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;

if (process.argv.includes("--self-check")) process.exit(0);

const intakeSettings = intakeEnvironment(process.env);
const port = intakeSettings.port;
const brokerUrl = process.env.FAULTLINE_BROKER_URL ?? `http://127.0.0.1:${PORTS.broker}`;
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
const internalToken = await readInternalToken(projectRoot);
const app = Fastify({
  disableRequestLogging: true,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});
const diagnostics = new AgentDiagnosticRecorder(app.log);
const eventBuffer = new EventBuffer(
  resolve(projectRoot, intakeSettings.bufferFile),
  intakeSettings.bufferMax,
  intakeSettings.bufferBytes,
);
await eventBuffer.initialize();
const identityPath = resolve(projectRoot, process.env.FAULTLINE_AGENT_IDENTITY_FILE ?? "./data/monitor-agent-identity.json");
const runtimePolicy = resolveIntakeRuntimePolicy(
  process.env,
  existsSync(identityPath),
);
const setupOnly = runtimePolicy.setupOnly;
const suppliedEnrollmentToken = process.env.FAULTLINE_ENROLLMENT_TOKEN;
delete process.env.FAULTLINE_ENROLLMENT_TOKEN;
const enrollmentToken = runtimePolicy.legacyEnrollmentAllowed
  ? suppliedEnrollmentToken
  : undefined;
const repoMap = runtimePolicy.legacyConfigurationAllowed
  ? parseRepoMap(process.env.FAULTLINE_REPO_MAP)
  : {};
const repositoryConfigPath = resolve(
  projectRoot,
  process.env.FAULTLINE_REPOSITORIES_FILE
    ?? "./config/repositories.local.json",
);
const desiredStateStore = new IntakeDesiredStateStore(resolve(
  projectRoot,
  intakeSettings.desiredStateFile,
));
const fabricRequested = runtimePolicy.fabricRequired;
const agentRuntime = fabricRequested ? new AgentRuntime({
  brokerUrl,
  agentType: "monitor",
  displayName: process.env.FAULTLINE_AGENT_DISPLAY_NAME ?? `Intake · ${hostname()}`,
  capabilities: intakeCapabilities(),
  identityPath,
  enrollmentToken,
  platformCryptoRoot: process.env.FAULTLINE_PLATFORM_CRYPTO_ROOT,
  platformCryptoNativeBindingPath: process.env.FAULTLINE_PLATFORM_CRYPTO_NATIVE_BINDING,
  onSessionReady: reconcileIntakeSession,
}) : undefined;
let fabricFailure: string | undefined;
const enrolledAgent = agentRuntime ? await agentRuntime.initialize().catch((error) => {
  fabricFailure = diagnostics.failure(
    "fabric",
    safeAgentFailure(error, "Fabric agent initialization failed."),
    fabricFailure,
  );
  return undefined;
}) : undefined;
if (process.argv.includes("--enroll-only")) {
  if (!enrolledAgent) throw new Error(fabricFailure ?? "Agent enrollment did not complete.");
  process.stdout.write(`${enrolledAgent.id}\n`);
  process.exit(0);
}
let delivered = 0;
let deliveryFailure: string | undefined;
let configurationFailure: string | undefined;
let appliedRevisionId: string | undefined;
let appliedRevisionAuthor: string | undefined;
let appliedDesiredState: import("@faultline/contracts").RepositoryDesiredState | undefined;
let releaseControl: AgentReleaseControl | undefined;
let rejectedRevisionId: string | undefined;
let rejectedRevisionReason: string | undefined;
let configurationFailures: NonNullable<
  AgentObservedState["configurationFailures"]
> = [];
const agentVersion = process.env.FAULTLINE_AGENT_VERSION ?? process.env.npm_package_version ?? "0.1.0";
const agentInstallRoot = process.env.FAULTLINE_AGENT_INSTALL_ROOT?.trim();
const updater = createUpdater();
let updateReport: NonNullable<AgentObservedState["update"]> = { currentVersion: agentVersion, state: "idle", lastCheckedAt: new Date().toISOString() };
let updateCheckInProgress = false;
let flushInProgress = false;
let flushRetryTimer: NodeJS.Timeout | undefined;
let flushRetryDelay = 1_000;

const deliver = async (error: ObservedError, deliveryId?: string): Promise<void> => {
  await eventBuffer.enqueue({ ...error, organizationId: enrolledAgent?.organizationId ?? error.organizationId }, deliveryId);
  void flushEvents();
};

const sendBufferedEvents = async (events: ErrorEventDelivery[]): Promise<string[]> => {
  const response = await brokerRequest("/api/agent/events/errors/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ events }),
  });
  if (!response.ok) {
    throw new Error(`Broker rejected event (${response.status})`);
  }
  const acknowledgement = ErrorEventBatchAcknowledgementSchema.parse(await response.json());
  delivered += acknowledgement.acknowledged.length;
  return [
    ...acknowledgement.acknowledged,
    ...acknowledgement.rejected.map((rejection) =>
      events[rejection.index]?.deliveryId ?? rejection.deliveryId),
  ].filter((deliveryId): deliveryId is string => Boolean(deliveryId));
};

const fileMonitor = new FileMonitor(
  repoMap,
  repositoryConfigPath,
  deliver,
  resolve(projectRoot, process.env.FAULTLINE_FILE_CURSOR_FILE ?? "./data/file-monitor-cursors.json"),
  runtimePolicy.legacyConfigurationAllowed,
);
const pm2Monitor = new Pm2MonitorSource(
  deliver,
  resolve(projectRoot, process.env.FAULTLINE_PM2_CURSOR_FILE ?? "./data/pm2-monitor-cursors.json"),
);
const azureMonitor = new AzureMonitorSource(
  deliver,
  resolve(projectRoot, process.env.FAULTLINE_AZURE_CURSOR_FILE ?? "./data/azure-monitor-cursors.json"),
  undefined,
  runtimePolicy.legacyConfigurationAllowed,
  (diagnostic) => {
    app.log[diagnostic.level](
      {
        sourceId: diagnostic.sourceId,
        sourceLabel: diagnostic.label,
      },
      diagnostic.detail,
    );
  },
);
if (!setupOnly) await azureMonitor.initialize();
let sourcesRunning = false;
const decommissionGate = new DecommissionWorkloadGate({
  activeOperations: () =>
    fileMonitor.activeOperations()
      + pm2Monitor.activeOperations()
      + azureMonitor.activeOperations(),
  flush: () => flushAllEventsRequired(),
  abortActiveOperations: async () => {
    await stopSources();
    azureMonitor.abortActiveOperations();
    await waitForMonitorIdle();
  },
  onPause: async () => {
    await stopSources();
  },
  onResume: async () => {
    await startSources();
  },
});
let decommissionController: InstalledDecommissionController | undefined;
let deviceUpdateCoordinator: InstalledDeviceUpdateCoordinator | undefined;
let updateReconciliationSignal: UpdateReconciliationSignal | undefined;
let stopUpdateReconciliationWatch: (() => void) | undefined;
let lifecycleFailure: string | undefined;

if (!setupOnly && enrolledAgent && process.env.FAULTLINE_INSTALLATION_RECORD?.trim()) {
  try {
    const installation = await readInstallationRecord(
      process.env.FAULTLINE_INSTALLATION_RECORD,
    );
    updateReconciliationSignal = new UpdateReconciliationSignal(
      installation.statusPath,
    );
    decommissionController = await createInstalledDecommissionController({
      role: "intake",
      installationRecordPath: process.env.FAULTLINE_INSTALLATION_RECORD,
      workload: decommissionGate,
      authenticatedFetch: (path, init) => agentRuntime!.authenticatedFetch(path, init),
    });
    await decommissionController.resumePending();
    const trust = parseOptionalEmbeddedReleaseTrust(
      typeof __FAULTLINE_DEVICE_RELEASE_TRUST__ === "string"
        ? __FAULTLINE_DEVICE_RELEASE_TRUST__
        : undefined,
    );
    if (trust) {
      const installation = await readInstallationRecord(
        process.env.FAULTLINE_INSTALLATION_RECORD,
      );
      const hasDeveloper = installation.endpoints.some((endpoint) =>
        endpoint.role === "developer");
      deviceUpdateCoordinator = new InstalledDeviceUpdateCoordinator({
        role: "intake",
        installationRecordPath: process.env.FAULTLINE_INSTALLATION_RECORD,
        workload: decommissionGate,
        trust,
        authenticatedFetch: (path, init) =>
          agentRuntime!.authenticatedFetch(path, init),
        preparePeer: hasDeveloper
          ? (request) => prepareInstalledUpdatePeer(
              installation,
              "developer",
              request,
            )
          : undefined,
        cancelPeer: hasDeveloper
          ? (operationId) => cancelInstalledUpdatePeer(
              installation,
              "developer",
              operationId,
            )
          : undefined,
      });
    }
  } catch (error) {
    lifecycleFailure = diagnostics.failure(
      "lifecycle",
      safeAgentFailure(
        error,
        "Installed lifecycle configuration is unavailable.",
      ),
      lifecycleFailure,
    );
  }
}

if (!setupOnly && enrolledAgent) {
  await restoreDesiredState().catch((error) => {
    configurationFailure = diagnostics.failure(
      "configuration",
      safeAgentFailure(error, "Persisted desired state could not be restored."),
      configurationFailure,
    );
  });
}
if (!setupOnly && (enrolledAgent || runtimePolicy.legacyBrokerAllowed)) {
  await reconcileDesiredState().catch((error) => {
    configurationFailure = diagnostics.failure(
      "configuration",
      safeAgentFailure(error, "Initial desired-state reconciliation failed."),
      configurationFailure,
    );
  });
}
if (updateReconciliationSignal) {
  try {
    stopUpdateReconciliationWatch = updateReconciliationSignal.watch(
      () => void checkLocalUpdateRequest(),
      (error) => {
        lifecycleFailure = diagnostics.failure(
          "lifecycle",
          safeAgentFailure(error, "Local update notification failed."),
          lifecycleFailure,
        );
      },
    );
  } catch (error) {
    lifecycleFailure = diagnostics.failure(
      "lifecycle",
      safeAgentFailure(error, "Local update notification could not start."),
      lifecycleFailure,
    );
  }
}

const requireInternal = internalGuard(internalToken);

app.addHook("onRequest", async (request, reply) => {
  if (setupOnly && request.url.split("?")[0] !== "/health") {
    return reply.code(503).send({
      error: "Intake endpoint is setup-only until broker finalization.",
    });
  }
});

app.get("/health", { preHandler: requireInternal }, async () => {
  const sources = [
    ...pm2Monitor.healthList(),
    ...fileMonitor.healthList(),
    ...azureMonitor.healthList(),
  ];
  return {
    service: "monitor-agent",
    status: setupOnly
      ? "setup-only"
      : fabricFailure
          || configurationFailure
          || deliveryFailure
          || lifecycleFailure
          || sources.some((source) => source.status === "offline")
        ? "degraded"
        : fabricRequested && !appliedDesiredState
          ? "waiting-configuration"
          : "online",
    port,
    version: agentVersion,
    capabilities: intakeCapabilities(),
    delivered,
    deliveryFailure,
    configurationFailure,
    buffer: eventBuffer.stats(),
    appliedRevisionId,
    sources,
    fabric: {
      enabled: fabricRequested,
      setupOnly,
      compatibilityMode: runtimePolicy.compatibilityMode,
      agent: enrolledAgent,
      connection: agentRuntime?.connectionState(),
      failure: fabricFailure,
    },
    lifecycle: {
      ready: !process.env.FAULTLINE_INSTALLATION_RECORD || Boolean(decommissionController),
      acceptingNewWork: decommissionGate.acceptingNewWork() && !lifecycleFailure,
      decommissionRequestId: decommissionGate.activeRequestId(),
      failure: lifecycleFailure,
    },
    now: new Date().toISOString(),
  };
});

if (runtimePolicy.legacyBrokerAllowed) registerCompatibilityRoutes();

function registerCompatibilityRoutes(): void {
  app.post("/api/test/errors", { preHandler: requireInternal }, async (_request, reply) => {
    const error = ObservedErrorSchema.parse({
      source: "manual",
      service: "checkout-api",
      environment: "local",
      severity: "critical",
      message: "TypeError: Cannot read properties of undefined (reading 'total')",
      stack: "TypeError: Cannot read properties of undefined (reading 'total')\n    at calculateOrder (src/orders/total.ts:84:17)\n    at submitOrder (src/orders/submit.ts:31:9)",
      occurredAt: new Date().toISOString(),
      repository: fileMonitor.resolveRepository("checkout-api") ?? { slug: "example/checkout-api" },
      attributes: { synthetic: "true" },
    });
    await deliver(error);
    return reply.code(202).send({ accepted: true });
  });

  app.post("/api/config/reload", { preHandler: requireInternal }, async () => reconcileDesiredState());

  app.put("/api/desired-state/repositories", { preHandler: requireInternal }, async (request, reply) => {
    const desiredState = await validateIncomingDesiredState(request.body);
    if (!desiredState) return reply.code(400).send({ error: rejectedRevisionReason ?? "Invalid repository desired state" });
    const result = await applyDesiredState(desiredState, false);
    await ensureSourceRuntime();
    return { appliedRevisionId, ...result };
  });

  app.post("/api/source-command", { preHandler: requireInternal }, async (request, reply) => {
    const payload = CommandPayloadSchema.safeParse(request.body);
    if (
      !payload.success ||
      ![
        "monitor.source.test",
        "monitor.source.pause",
        "monitor.source.resume",
      ].includes(payload.data.type)
    ) {
      return reply.code(400).send({ error: "Invalid Intake source command" });
    }
    return executeMonitorPayload(payload.data);
  });
}

if (agentRuntime && enrolledAgent) {
  void agentRuntime.run(handleFabricCommand, (error) => {
    fabricFailure = diagnostics.failure(
      "fabric",
      safeAgentFailure(error, "Fabric connection failed."),
      fabricFailure,
    );
  });
}

const timers: NodeJS.Timeout[] = [];
if (!setupOnly) {
  await ensureSourceRuntime();
  await reportObservedState();
  timers.push(
    setInterval(() => void reportObservedState(), 5 * 60_000),
    setInterval(() => void checkForUpdate(), 5 * 60_000),
    setInterval(() => void checkLocalUpdateRequest(), 5 * 60_000),
  );
}

const shutdown = async () => {
  await Promise.all([
    fileMonitor.stop(),
    pm2Monitor.stop(),
    azureMonitor.stop(),
  ]);
  timers.forEach((timer) => clearInterval(timer));
  if (flushRetryTimer) clearTimeout(flushRetryTimer);
  stopUpdateReconciliationWatch?.();
  agentRuntime?.stop();
  await app.close();
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

try {
  await app.listen({ host: "127.0.0.1", port });
} catch (error) {
  app.log.error(
    { error: safeErrorMessage(error, "Intake Agent startup failed.") },
    "Intake Agent startup failed",
  );
  process.exit(1);
}

async function reconcileDesiredState() {
  const response = await brokerRequest("/api/agent/desired-state/repositories", { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Unable to reconcile repository desired state (${response.status})`);
  const desiredState = await validateIncomingDesiredState(await response.json());
  await checkForUpdate();
  if (!desiredState) throw new Error(rejectedRevisionReason ?? "Desired-state validation failed");
  if (desiredState.revisionId !== appliedRevisionId) {
    await applyDesiredState(desiredState, fabricRequested);
  }
  await ensureSourceRuntime();
  configurationFailure = diagnostics.recovery(
    "configuration",
    configurationFailure,
  );
  return { appliedRevisionId };
}

async function brokerRequest(path: string, init: RequestInit = {}): Promise<Response> {
  if (agentRuntime && enrolledAgent) return agentRuntime.authenticatedFetch(path, init);
  if (!runtimePolicy.legacyBrokerAllowed) {
    throw new Error(
      "The Intake agent has no authenticated endpoint session; legacy broker access is disabled.",
    );
  }
  const legacyPath = path
    .replace("/api/agent/desired-state/repositories", "/api/desired-state/repositories")
    .replace("/api/agent/events/errors/batch", "/api/events/errors/batch")
    .replace("/api/agent/events/errors", "/api/events/errors");
  return fetch(new URL(legacyPath, brokerUrl), {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${internalToken}` },
  });
}

async function flushEvents(): Promise<void> {
  if (flushInProgress) return;
  flushInProgress = true;
  try {
    await eventBuffer.flush(sendBufferedEvents);
    deliveryFailure = diagnostics.recovery("delivery", deliveryFailure);
    flushRetryDelay = 1_000;
    if (eventBuffer.stats().queued) scheduleFlush(0);
  } catch (error) {
    deliveryFailure = diagnostics.failure(
      "delivery",
      safeAgentFailure(error, "Broker event delivery failed."),
      deliveryFailure,
    );
    scheduleFlush(flushRetryDelay);
    flushRetryDelay = Math.min(flushRetryDelay * 2, 60_000);
  } finally {
    flushInProgress = false;
  }
}

function scheduleFlush(delay: number): void {
  if (flushRetryTimer) return;
  flushRetryTimer = setTimeout(() => {
    flushRetryTimer = undefined;
    void flushEvents();
  }, delay);
  flushRetryTimer.unref();
}

async function handleFabricCommand(command: CommandRecord): Promise<CommandExecutionResult> {
  const payload = command.envelope.payload;
  if (payload.type === "device.decommission") {
    if (!decommissionController) {
      return { state: "failed", message: lifecycleFailure ?? "Installed Device lifecycle support is not configured." };
    }
    return decommissionController.handle(payload);
  }
  if (payload.type === "device.decommission.cancel") {
    if (!decommissionController) {
      return { state: "failed", message: lifecycleFailure ?? "Installed Device lifecycle support is not configured." };
    }
    return decommissionController.cancel(payload);
  }
  if (!decommissionGate.acceptingNewWork() && payload.type !== "agent.status.refresh") {
    return {
      state: "rejected",
      message: "This Device is draining for uninstall and accepts only status or uninstall-cancel commands.",
    };
  }
  if (lifecycleFailure) {
    return { state: "rejected", message: "Installed lifecycle state is invalid; telemetry intake is disabled until repaired." };
  }
  if (isBelowMinimumVersion() && !["agent.status.refresh", "monitor.configuration.apply"].includes(payload.type)) {
    return { state: "rejected", message: `Agent ${agentVersion} is below the broker-required minimum ${updateControl()?.minimumVersion}; only status and configuration reconciliation remain available.` };
  }
  return executeMonitorPayload(command.envelope.payload);
}

async function ensureSourceRuntime(): Promise<void> {
  const mayRun = intakeSourcesMayRun({
    policy: runtimePolicy,
    endpointReady: Boolean(enrolledAgent),
    desiredStateApplied: Boolean(appliedDesiredState),
    lifecycleReady: !lifecycleFailure,
    acceptingNewWork: decommissionGate.acceptingNewWork(),
  });
  if (mayRun) await startSources();
  else await stopSources();
}

async function startSources(): Promise<void> {
  if (sourcesRunning) return;
  try {
    await fileMonitor.start();
    await pm2Monitor.start();
    await azureMonitor.start();
    sourcesRunning = true;
  } catch (error) {
    await Promise.all([
      fileMonitor.stop(),
      pm2Monitor.stop(),
      azureMonitor.stop(),
    ]);
    throw error;
  }
}

async function stopSources(): Promise<void> {
  if (!sourcesRunning) return;
  await Promise.all([
    fileMonitor.stop(),
    pm2Monitor.stop(),
    azureMonitor.stop(),
  ]);
  sourcesRunning = false;
}

async function reconcileIntakeSession(): Promise<void> {
  await reconcileDesiredState();
  await flushEvents();
  await reportObservedState();
}

async function restoreDesiredState(): Promise<void> {
  const cached = await desiredStateStore.load();
  if (!cached) return;
  const desiredState = await validateIncomingDesiredState(cached);
  if (!desiredState) {
    throw new Error(
      rejectedRevisionReason ?? "Persisted desired-state validation failed.",
    );
  }
  await applyDesiredState(desiredState, false);
}

async function waitForMonitorIdle(): Promise<void> {
  while (fileMonitor.activeOperations() || pm2Monitor.activeOperations() || azureMonitor.activeOperations()) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

async function flushAllEventsRequired(): Promise<void> {
  while (eventBuffer.stats().queued) {
    const deliveredCount = await eventBuffer.flush(sendBufferedEvents);
    if (!deliveredCount) throw new Error("Buffered telemetry could not be fully delivered.");
  }
}

async function executeMonitorPayload(
  payload: CommandPayload,
): Promise<CommandExecutionResult> {
  switch (payload.type) {
    case "agent.identity.hardware.enable":
      return enableEndpointHardware(agentRuntime, payload.data, () => reportObservedState(true));
    case "agent.status.refresh":
      await reportObservedState();
      return { state: "succeeded", message: "Monitor status refreshed." };
    case "monitor.configuration.apply":
      await reconcileDesiredState();
      await reportObservedState();
      if (appliedRevisionId !== payload.data.revisionId) {
        return {
          state: "rejected",
          message: `Broker requested revision ${payload.data.revisionId}, but current desired state is ${appliedRevisionId ?? "unavailable"}.`,
        };
      }
      return { state: "succeeded", message: `Applied desired-state revision ${appliedRevisionId}.` };
    case "monitor.discovery.refresh":
      await fileMonitor.refresh();
      await pm2Monitor.refresh();
      await azureMonitor.refresh();
      return { state: "succeeded", message: "Source discovery refreshed." };
    case "monitor.source.pause":
    case "monitor.source.resume": {
      const paused = payload.type === "monitor.source.pause";
      const sourceId = payload.data.sourceId;
      if (
        !fileMonitor.setPaused(paused, sourceId)
        && !pm2Monitor.setPaused(paused, sourceId)
        && !azureMonitor.setPaused(paused, sourceId)
      ) return { state: "rejected", message: `Source ${sourceId} is not installed on this Intake agent.` };
      return { state: "succeeded", message: `${sourceId} ${paused ? "paused" : "resumed"}.` };
    }
    case "monitor.source.test": {
      const sourceId = payload.data.sourceId;
      const knownFileSource = fileMonitor.healthList().some((source) => source.id === sourceId);
      const knownPm2Source = pm2Monitor.healthList().some((source) => source.id === sourceId);
      const knownAzureSource = azureMonitor.healthList().some((source) => source.id === sourceId);
      if (knownFileSource) await fileMonitor.refresh();
      else if (knownPm2Source) await pm2Monitor.refresh();
      else if (knownAzureSource) await azureMonitor.refresh(sourceId);
      else return { state: "rejected", message: `Source ${sourceId} is not installed on this Intake agent.` };
      const health = [
        ...pm2Monitor.healthList(),
        ...fileMonitor.healthList(),
        ...azureMonitor.healthList(),
      ].find((source) => source.id === sourceId);
      const passed = Boolean(health && ["online", "idle"].includes(health.status));
      return {
        state: passed ? "succeeded" : "failed",
        message: `${sourceId} source test ${passed ? "passed" : "failed"}: ${health?.detail ?? "source returned no health record"}`,
        result: {
          sourceId,
          adapterStatus: health?.status ?? "offline",
          detail: health?.detail ?? "Source returned no health record.",
          lastActivityAt: health?.lastActivityAt,
          testedAt: new Date().toISOString(),
        },
      };
    }
    default:
      return {
        state: "rejected",
        message: `Command ${payload.type} is not supported by an Intake agent.`,
      };
  }
}

async function reportObservedState(requireSuccess = false): Promise<void> {
  if (!agentRuntime || !enrolledAgent) return;
  try {
    const deviceRelease = await deviceUpdateCoordinator?.releaseState().catch(() => undefined);
    await agentRuntime.reportObservedState({
      appliedRevisionId,
      appliedRevisionAuthor,
      rejectedRevisionId,
      rejectionReason: rejectedRevisionReason,
      configurationFailures,
      activeCommands: [],
      connection: agentRuntime.connectionState(),
      capacity: { active: 0, maximum: 1 },
      sourceHealth: [
        ...pm2Monitor.healthList(),
        ...fileMonitor.healthList(),
        ...azureMonitor.healthList(),
      ].map(({
        id,
        status,
        detail,
        lastActivityAt,
        lastPolledAt,
        lastSuccessfulPollAt,
        nextPollAt,
        lastPollResultCount,
        lastPollNewEventCount,
      }) => ({
        id,
        status,
        detail,
        lastActivityAt,
        lastPolledAt,
        lastSuccessfulPollAt,
        nextPollAt,
        lastPollResultCount,
        lastPollNewEventCount,
      })),
      update: updateReport,
      deviceUpdate: releaseStateObservation(deviceRelease),
    });
    fabricFailure = diagnostics.recovery("fabric", fabricFailure);
  } catch (error) {
    fabricFailure = diagnostics.failure(
      "fabric",
      safeAgentFailure(error, "Observed-state report failed."),
      fabricFailure,
    );
    if (requireSuccess) throw new Error("The latest Device status could not be published. Resume hardware upgrade to verify the result.");
  }
}

async function checkForUpdate(): Promise<void> {
  if (updateCheckInProgress) return;
  updateCheckInProgress = true;
  try {
  const station = updateControl();
  if (deviceUpdateCoordinator) {
    const result = await deviceUpdateCoordinator.reconcile({
      desiredVersion: station?.requestedVersion,
      allowDowngrade: station?.allowDowngrade,
      rolloutRing: station?.rolloutRing ?? "stable",
      updatePolicy: station?.updatePolicy ?? "drain",
    });
    const release = ("release" in result ? result.release : undefined)
      ?? await deviceUpdateCoordinator.releaseState();
    const summary = releaseStateSummary(release);
    if (summary) {
      updateReport = {
        ...summary,
        minimumVersion: station?.minimumVersion,
        meetsMinimumVersion: !isBelowMinimumVersion(),
        detail: result.detail,
      };
    }
    await reportObservedState();
    return;
  }
  const supervisorStatus = await readSupervisorUpdateStatus(agentInstallRoot, agentVersion);
  if (supervisorStatus) updateReport = { currentVersion: agentVersion, state: supervisorStatus.state, detail: supervisorStatus.detail, lastCheckedAt: supervisorStatus.observedAt };
  if (!updater) return;
  updateReport.minimumVersion = station?.minimumVersion;
  updateReport.meetsMinimumVersion = !isBelowMinimumVersion();
  if (!station?.requestedVersion || station.requestedVersion === updateReport.currentVersion) return;
  updateReport = { ...updateReport, requestedVersion: station.requestedVersion, state: "downloading", lastCheckedAt: new Date().toISOString() };
  await reportObservedState();
  const result = await updater.apply(station.requestedVersion, 0);
  updateReport = { currentVersion: updateReport.currentVersion, requestedVersion: station.requestedVersion, minimumVersion: station.minimumVersion, meetsMinimumVersion: !isBelowMinimumVersion(), state: result.state === "current" ? "healthy" : result.state === "staged" ? "installing" : result.state, detail: result.detail, lastCheckedAt: new Date().toISOString() };
  await reportObservedState();
  if (result.state === "staged") setTimeout(() => process.exit(75), 500).unref();
  } finally {
    updateCheckInProgress = false;
  }
}

function createUpdater(): AgentUpdater | undefined {
  const releaseEndpoint = process.env.FAULTLINE_RELEASE_ENDPOINT?.trim();
  const publicKey = updatePublicKey();
  if (!releaseEndpoint || !publicKey || !agentInstallRoot) return undefined;
  return new AgentUpdater({
    agentType: "monitor",
    platform: currentPlatform(),
    currentVersion: agentVersion,
    releaseEndpoint,
    pinnedPublicKey: publicKey.startsWith("{") ? JSON.parse(publicKey) as JsonWebKey : publicKey,
    installRoot: agentInstallRoot,
    stagingDirectory: resolve(projectRoot, process.env.FAULTLINE_UPDATE_STAGING_DIR ?? "./data/updates"),
  });
}

function intakePolicy() {
  return appliedDesiredState?.configuration.stations.find((station) => station.stationId === enrolledAgent?.id);
}

function updateControl() {
  return releaseControl ?? intakePolicy();
}

function isBelowMinimumVersion(): boolean {
  const minimum = updateControl()?.minimumVersion;
  return Boolean(minimum && compareAgentVersions(agentVersion, minimum) < 0);
}

function updatePublicKey(): string | undefined {
  const inline = process.env.FAULTLINE_UPDATE_PUBLIC_KEY?.trim();
  if (inline) return inline;
  const path = process.env.FAULTLINE_UPDATE_PUBLIC_KEY_FILE?.trim();
  if (!path) return undefined;
  return readFileSync(path, "utf8").trim();
}

async function applyDesiredState(
  desiredState: import("@faultline/contracts").RepositoryDesiredState,
  persist: boolean,
) {
  const configuration = intakeConfigurationFor(desiredState);
  const previousConfiguration = appliedDesiredState
    ? intakeConfigurationFor(appliedDesiredState)
    : RepositoryConfigurationSchema.parse({});
  const result = await applyConfigurationTransaction({
    next: configuration,
    previous: previousConfiguration,
    applyPrimary: (value) => fileMonitor.replaceConfiguration(value),
    followers: [
      { apply: (value) => pm2Monitor.configure(value) },
      { apply: (value) => azureMonitor.configure(value) },
    ],
    persist: () => persist
      ? desiredStateStore.save(desiredState)
      : Promise.resolve(),
    rollbackPersistence: () => persist && appliedDesiredState
      ? desiredStateStore.save(appliedDesiredState)
      : Promise.resolve(),
  });
  appliedDesiredState = desiredState;
  appliedRevisionId = desiredState.revisionId;
  appliedRevisionAuthor = desiredState.authoredBy;
  rejectedRevisionId = undefined;
  rejectedRevisionReason = undefined;
  return result;
}

async function checkLocalUpdateRequest(): Promise<void> {
  try {
    if (!await updateReconciliationSignal?.consumeIfNew()) return;
    await checkForUpdate();
  } catch (error) {
    lifecycleFailure = diagnostics.failure(
      "lifecycle",
      safeAgentFailure(error, "Local update reconciliation failed."),
      lifecycleFailure,
    );
  }
}

function intakeConfigurationFor(
  state: import("@faultline/contracts").RepositoryDesiredState,
): RepositoryConfiguration {
  return RepositoryConfigurationSchema.parse({
    ...state.configuration,
    monitorSources: state.configuration.monitorSources.filter((source) =>
      !enrolledAgent || source.monitorAgentIds.includes(enrolledAgent.id)),
  });
}

async function validateIncomingDesiredState(input: unknown): Promise<import("@faultline/contracts").RepositoryDesiredState | undefined> {
  if (!enrolledAgent) {
    const parsed = RepositoryDesiredStateSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    rejectedRevisionReason = `Desired-state schema validation failed: ${parsed.error.issues[0]?.message ?? "unknown error"}`;
    return undefined;
  }
  const validation = await validateDesiredState(input, { agent: enrolledAgent, previous: appliedDesiredState });
  releaseControl = validation.releaseControl;
  if (validation.accepted) {
    configurationFailures = validation.configurationFailures;
    return validation.state;
  }
  configurationFailures = [];
  rejectedRevisionId = validation.revisionId;
  rejectedRevisionReason = validation.reason;
  await reportObservedState().catch(() => undefined);
  return undefined;
}

function intakeCapabilities() {
  return [
    "agent.status",
    ...(process.platform === "darwin" ? ["agent.identity.hardware"] : []),
    "monitor.configuration",
    "monitor.discovery",
    "monitor.source.pm2",
    "monitor.source.flat-file",
    "monitor.source.app-insights",
  ].map((id) => ({ id, version: 1 }));
}

function parseRepoMap(raw: string | undefined): Record<string, RepositoryRef> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(value).flatMap(([service, repository]) => {
        const candidate = typeof repository === "string" ? { slug: repository } : repository;
        const parsed = RepositoryRefSchema.safeParse(candidate);
        return parsed.success ? [[service, parsed.data]] : [];
      }),
    );
  } catch {
    return {};
  }
}
