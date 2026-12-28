import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cors from "@fastify/cors";
import { AgentDiagnosticRecorder, AgentRuntime, enableEndpointHardware, compareAgentVersions, readSupervisorUpdateStatus, safeAgentFailure, validateDesiredState, type CommandExecutionResult } from "@faultline/agent-runtime";
import {
  PORTS,
  redactCredentials,
  safeErrorMessage,
  RepositoryCloneRequestSchema,
  RepositoryDesiredStateSchema,
  type AgentReleaseControl,
  type AgentObservedState,
  type RepositoryCloneRequest,
  type RepositoryCheckoutState,
  type RepositoryCatalogResponse,
  type RepositoryDesiredState,
  type RepositoryPolicy,
  type CommandRecord,
} from "@faultline/contracts";
import Fastify from "fastify";
import {
  createInstalledDecommissionController,
  DecommissionWorkloadGate,
  InstalledDeviceUpdateCoordinator,
  parseOptionalEmbeddedReleaseTrust,
  readInstallationRecord,
  releaseStateObservation,
  releaseStateSummary,
  UpdateReconciliationSignal,
  type InstalledDecommissionController,
} from "@faultline/device-lifecycle";
import {
  applyRepositoryDesiredState,
  loadRepositoryDesiredState,
} from "./config.js";
import { CodexEngineAdapter } from "./codex-engine.js";
import { createT3Engine } from "./t3-engine-factory.js";
import { createT3AuthCommandHandler } from "./t3-auth-commands.js";
import { createEngineAccountRefresh } from "./engine-account-refresh.js";
import { T3SyncManager } from "./t3-sync-manager.js";
import {
  acceptInvestigationFollowUp,
  acceptInvestigationRevalidation,
  acceptOperatorSubmission,
  deliverInvestigationSteering,
  pauseInvestigationAfterTurn,
  resumeInvestigationAutomation,
  stopInvestigationNow,
  removeInvestigationWorkspace,
} from "./conversation-commands.js";
import { developerCapabilities } from "./developer-capabilities.js";
import { initializeDeveloperEnvironment } from "./developer-environment.js";
import { engineLimitRefreshInterval } from "./engine-account.js";
import { EngineLimitPublisher } from "./engine-limit-publisher.js";
import { engineHealth } from "./engine-health.js";
import { StationEngineRouter } from "./engine-router.js";
import { internalGuard, readInternalToken } from "./internal-auth.js";
import {
  discoverRepositoryCheckouts,
  repositoryCatalog,
} from "./repository-service.js";
import { DeveloperWorker } from "./worker.js";
import { INVESTIGATION_LEASE_RENEWAL_INTERVAL_MS } from "./worker-support.js";
import { refreshPullRequest } from "./pull-request-refresh.js";
import { waitForDeveloperIdle } from "./worker-capacity.js";
import { notifyWorkerApprovalUpdate } from "./worker-approval.js";
import { startInvestigationCleanupReconciler } from "./investigation-lifecycle.js";
import {
  bundledProviderAdapters,
  observeProviderRegistrations,
} from "./provider-registry.js";
import { TriageWorker } from "./triage-worker.js";
import { resolveDeveloperRuntimePolicy } from "./runtime-policy.js";
import { emptyDesiredState, stationIdentity } from "./station-bootstrap.js";
import {
  parseUpdateOperationId,
  parseUpdatePreparation,
} from "./update-request-parsers.js";
import {
  createRepositoryCheckoutRefresh,
  resolveCheckoutPolicies,
  resolveStationSourceFolders,
  resolveStationWorktreeRoot,
  startRepositoryCheckoutRecovery,
} from "./station-repository-state.js";
import { runRepositoryClone } from "./repository-clone-workflow.js";
import { createDeveloperUpdater } from "./agent-updater-factory.js";

declare const __FAULTLINE_DEVICE_RELEASE_TRUST__: string;

if (process.argv.includes("--self-check")) process.exit(0);

const developerEnvironment = await initializeDeveloperEnvironment();
const developerEnvironmentFailure = developerEnvironment.failure;
const port = Number(process.env.FAULTLINE_DEVELOPER_PORT ?? PORTS.developer);
const brokerUrl = process.env.FAULTLINE_BROKER_URL ?? `http://127.0.0.1:${PORTS.broker}`;
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
const internalToken = await readInternalToken(projectRoot);
const app = Fastify({
  disableRequestLogging: true,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});
const diagnostics = new AgentDiagnosticRecorder(app.log);
const desiredStatePath = resolve(projectRoot, process.env.FAULTLINE_STATION_STATE_FILE ?? "./data/developer-desired-state.json");
const identityPath = resolve(projectRoot, process.env.FAULTLINE_AGENT_IDENTITY_FILE ?? "./data/developer-agent-identity.json");
const runtimePolicy = resolveDeveloperRuntimePolicy(
  process.env,
  existsSync(identityPath),
);
const setupOnly = runtimePolicy.setupOnly;
const suppliedEnrollmentToken = process.env.FAULTLINE_ENROLLMENT_TOKEN;
delete process.env.FAULTLINE_ENROLLMENT_TOKEN;
const enrollmentToken = runtimePolicy.legacyEnrollmentAllowed
  ? suppliedEnrollmentToken
  : undefined;
const fabricRequested = runtimePolicy.fabricRequired;
let t3SyncManager: T3SyncManager | undefined;
const agentRuntime = fabricRequested ? new AgentRuntime({
  brokerUrl,
  agentType: "developer",
  capabilities: developerCapabilities(),
  identityPath,
  enrollmentToken,
  platformCryptoRoot: process.env.FAULTLINE_PLATFORM_CRYPTO_ROOT,
  platformCryptoNativeBindingPath: process.env.FAULTLINE_PLATFORM_CRYPTO_NATIVE_BINDING,
  onSessionReady: prepareFabricSession,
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
const stationId = enrolledAgent?.id ?? stationIdentity();
let desiredState = await loadRepositoryDesiredState(desiredStatePath) ?? emptyDesiredState();
let releaseControl: AgentReleaseControl | undefined =
  desiredState.configuration.stations.find((station) =>
    station.stationId === stationId);
let sourceFolders = resolveStationSourceFolders({
  state: desiredState,
  stationId,
  enrolled: Boolean(enrolledAgent),
  projectRoot,
});
let resolvedPolicies = new Map<string, RepositoryPolicy>();
let checkoutStates: RepositoryCheckoutState[] = [];
const refreshCheckoutState = createRepositoryCheckoutRefresh({
  stationId,
  state: () => desiredState,
  sourceFolders: () => sourceFolders,
  apply: (next) => {
    checkoutStates = next;
    applyResolvedPolicies();
  },
});
let repositoryCatalogSnapshot: Pick<RepositoryCatalogResponse, "github" | "repositories" | "processes"> = { github: { authenticated: false, detail: "Repository catalog has not been refreshed." }, repositories: [], processes: [] };
const providerAdapters = bundledProviderAdapters(brokerRequest);
let providerAuthenticationSnapshot = providerAdapters.map((adapter) => ({
  adapterId: adapter.id,
  capabilities: [...adapter.capabilities],
  authenticated: false,
  detail: `${adapter.id} authentication has not been refreshed.`,
}));
let rejectedRevisionId: string | undefined;
let rejectedRevisionReason: string | undefined;
let configurationFailures: NonNullable<
  AgentObservedState["configurationFailures"]
> = [];
const legacyCodexEngine = new CodexEngineAdapter(undefined, resolve(projectRoot, process.env.FAULTLINE_ENGINE_ACCOUNTS_FILE ?? "./data/engine-accounts.json"));
const engine = await createT3Engine(projectRoot);
const handleT3AuthCommand = createT3AuthCommandHandler({
  engine,
  agentId: () => enrolledAgent?.id,
  refresh: () => refreshEngineAccounts(),
  publish: () => reportObservedState(true),
});
const engineRouter = new StationEngineRouter([engine, legacyCodexEngine]);
const engineLimitPublisher = new EngineLimitPublisher(brokerRequest, enrolledAgent?.id);
const refreshEngineAccounts = createEngineAccountRefresh(engineRouter, engine, engineLimitPublisher);
legacyCodexEngine.configureClassification(desiredState.configuration.triage);
engineRouter.configureClassification(
  desiredState.configuration.triage,
);
engineRouter.configure(stationPolicy()?.engineRouting);
const checkoutProviders = new Map(
  providerAdapters
    .filter((adapter) => adapter.capabilities.has("checkout-materialization"))
    .map((adapter) => [adapter.id, adapter]),
);
const worker = new DeveloperWorker(brokerRequest, stationId, resolvedPolicies, engine, providerAdapters, engineRouter, legacyCodexEngine);
worker.setCapacityChangeHandler(() => reportObservedState());
worker.setStationPolicy(stationPolicy());
worker.setWorktreeRoot(resolveStationWorktreeRoot(desiredState, stationId));
const triageWorker = new TriageWorker(brokerRequest, stationId, engine, engineRouter);
t3SyncManager = new T3SyncManager(
  brokerRequest,
  engine,
  stationPolicy,
  (session) => engineRouter.recoverRetainedSelection(session),
);
const decommissionGate = new DecommissionWorkloadGate({
  activeOperations: () =>
    worker.health().capacity.active + (triageWorker.health().activeTask ? 1 : 0),
  flush: () => reportObservedState(),
  abortActiveOperations: async () => {
    t3SyncManager?.abortAll();
    worker.abortAll();
    triageWorker.cancelActive();
    await waitForDeveloperIdle(() => Boolean(worker.health().capacity.active || triageWorker.health().activeTask));
  },
});
let decommissionController: InstalledDecommissionController | undefined;
let deviceUpdateCoordinator: InstalledDeviceUpdateCoordinator | undefined;
let updateReconciliationSignal: UpdateReconciliationSignal | undefined;
let stopUpdateReconciliationWatch: (() => void) | undefined;
let lifecycleFailure: string | undefined;
const agentVersion = process.env.FAULTLINE_AGENT_VERSION ?? process.env.npm_package_version ?? "0.1.0";
const agentInstallRoot = process.env.FAULTLINE_AGENT_INSTALL_ROOT?.trim();
const updater = createDeveloperUpdater({
  environment: process.env,
  installRoot: agentInstallRoot,
  currentVersion: agentVersion,
  projectRoot,
});
let updateReport: NonNullable<AgentObservedState["update"]> = { currentVersion: agentVersion, state: "idle", lastCheckedAt: new Date().toISOString() };
let updateCheckInProgress = false;

if (!setupOnly && enrolledAgent && process.env.FAULTLINE_INSTALLATION_RECORD?.trim()) {
  try {
    const installation = await readInstallationRecord(
      process.env.FAULTLINE_INSTALLATION_RECORD,
    );
    updateReconciliationSignal = new UpdateReconciliationSignal(
      installation.statusPath,
    );
    decommissionController = await createInstalledDecommissionController({
      role: "developer",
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
      deviceUpdateCoordinator = new InstalledDeviceUpdateCoordinator({
        role: "developer",
        installationRecordPath: process.env.FAULTLINE_INSTALLATION_RECORD,
        workload: decommissionGate,
        trust,
        authenticatedFetch: (path, init) =>
          agentRuntime!.authenticatedFetch(path, init),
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

await app.register(cors, { origin: true });
const requireInternal = internalGuard(internalToken);

if (!setupOnly && (runtimePolicy.legacyBrokerAllowed || enrolledAgent)) {
  await reconcileDesiredState().catch((error) => {
    fabricFailure = diagnostics.failure(
      "configuration",
      safeAgentFailure(error, "Initial desired-state reconciliation failed."),
      fabricFailure,
    );
    return refreshCheckoutState();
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
// Authentication probes must not hold health hostage; the worker remains idle
// until the asynchronous vendor CLI or app-server probe finds an active account.
let stopEngineAccountWatch: (() => void) | undefined;
if (!setupOnly) {
  void refreshEngineAccounts().catch(() => undefined);
  void refreshCatalogSnapshot().catch(() => undefined);
  void engineRouter.watchAccountChanges(
    () => void refreshEngineAccounts().catch(() => undefined),
  )
    .then((stop) => { stopEngineAccountWatch = stop; })
    .catch(() => undefined);
}

app.addHook("onRequest", async (request, reply) => {
  if (setupOnly && request.url.split("?")[0] !== "/health") {
    return reply.code(503).send({
      error: "Developer endpoint is setup-only until broker finalization.",
    });
  }
});

app.get("/health", { preHandler: requireInternal }, async () => {
  const report = engine.accountReport();
  const nativeCodexReport = legacyCodexEngine.accountReport();
  const t3Health = engineHealth(report, "The operator-managed T3 environment is not visible to the station.");
  const codexHealth = engineHealth(nativeCodexReport, "No native Codex account is visible to the station.");
  return {
    service: "developer-agent",
    status: setupOnly
      ? "setup-only"
      : developerEnvironmentFailure || fabricFailure || lifecycleFailure
        ? "degraded"
        : t3Health.authenticated
          ? "online"
          : "attention",
    port,
    version: agentVersion,
    capabilities: developerCapabilities(),
    t3: t3Health,
    codex: codexHealth,
    engineAccounts: report,
    developerEnvironment,
    desiredState: {
      revisionId: desiredState.revisionId,
      authoredAt: desiredState.authoredAt,
      authoredBy: desiredState.authoredBy,
      checkouts: checkoutStates,
    },
    worker: worker.health(),
    triageWorker: triageWorker.health(),
    t3Sync: { active: t3SyncManager?.activeCount ?? 0 },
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

app.post("/lifecycle/update/prepare", { preHandler: requireInternal }, async (request, reply) => {
  const input = parseUpdatePreparation(request.body);
  if (!input) return reply.code(400).send({ error: "Invalid Device update preparation." });
  t3SyncManager?.abortAll();
  await decommissionGate.pauseNewWork(input.operationId);
  if (input.updatePolicy === "emergency") await decommissionGate.abortActiveOperations();
  await decommissionGate.flush();
  const active = await decommissionGate.activeOperations();
  return { ready: active === 0, active };
});

app.post("/lifecycle/update/cancel", { preHandler: requireInternal }, async (request, reply) => {
  const operationId = parseUpdateOperationId(request.body);
  if (!operationId) return reply.code(400).send({ error: "Invalid Device update cancellation." });
  await decommissionGate.resumeWork(operationId);
  return { cancelled: true };
});

if (runtimePolicy.legacyBrokerAllowed) registerCompatibilityRoutes();

function registerCompatibilityRoutes(): void {
  app.post("/api/auth/refresh", { preHandler: requireInternal }, async () => {
    const report = await refreshEngineAccounts();
    const active = report.accounts.find((account) => account.active);
    return {
      authenticated: Boolean(active?.authenticated),
      detail: active?.authenticated ? `${active.label}${active.plan ? ` · ${active.plan}` : ""}` : active?.limits.reason ?? "T3 environment authentication is unavailable.",
      engineAccounts: report,
    };
  });

  app.post("/api/poll", { preHandler: requireInternal }, async (_request, reply) => {
    return reply.code(410).send({
      error: "Broker work polling was removed in transport protocol v2.",
    });
  });

  app.get("/api/repositories", { preHandler: requireInternal }, async () => {
    await reconcileDesiredState().catch(() => undefined);
    await refreshCheckoutState();
    return refreshCatalogSnapshot();
  });

  app.post("/api/repositories/refresh", { preHandler: requireInternal }, async () => {
    await reconcileDesiredState().catch(() => undefined);
    await refreshCheckoutState();
    return refreshCatalogSnapshot();
  });

  app.put("/api/desired-state/repositories", { preHandler: requireInternal }, async (request, reply) => {
    const validated = await validateIncomingDesiredState(request.body);
    if (!validated) return reply.code(400).send({ error: rejectedRevisionReason ?? "Invalid repository desired state" });
    await applyDesiredState(validated);
    return {
      appliedRevisionId: desiredState.revisionId,
      authoredBy: desiredState.authoredBy,
      checkouts: checkoutStates,
    };
  });

  app.post("/api/repositories/clone", { preHandler: requireInternal }, async (request, reply) => {
    const parsed = RepositoryCloneRequestSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid repository clone request", issues: parsed.error.issues });
    try {
      const checkout = await performRepositoryClone(parsed.data, false);
      return reply.code(201).send(checkout);
    } catch (error) {
      const message = redactCredentials(error instanceof Error ? error.message : "Repository clone failed").slice(0, 2_000);
      app.log.error({ area: "repository-clone" }, message);
      return reply.code(/already exists/i.test(message) ? 409 : 400).send({ error: message });
    }
  });
}

const stopTransportEvents = agentRuntime?.onTransportEvent(({ event, payload }) => {
  if (event === "approval.updated") notifyWorkerApprovalUpdate(payload);
  if (event === "t3-sync.snapshot" && Array.isArray(payload.runIds)) {
    t3SyncManager?.reconcile(payload.runIds.filter(
      (runId): runId is string => typeof runId === "string",
    ));
  }
});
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
  timers.push(
    setInterval(() => void renewInvestigationLeases(), INVESTIGATION_LEASE_RENEWAL_INTERVAL_MS),
    setInterval(
      () => void refreshEngineAccounts().then(() => reportObservedState()).catch(() => undefined),
      engineLimitRefreshInterval(),
    ),
    setInterval(() => void reportObservedState(), 5 * 60_000),
    startRepositoryCheckoutRecovery({
      checkouts: () => checkoutStates,
      refresh: refreshCheckoutState,
      report: () => reportObservedState(true),
      failed: (error) => diagnostics.failure("configuration", safeAgentFailure(error, "Repository checkout recovery failed."), undefined),
    }),
    startInvestigationCleanupReconciler(worker),
    setInterval(() => void checkForUpdate(), 5 * 60_000),
    setInterval(() => void checkLocalUpdateRequest(), 5 * 60_000),
  );
}
const stop = () => {
  timers.forEach((timer) => clearInterval(timer));
  stopEngineAccountWatch?.();
  stopUpdateReconciliationWatch?.();
  stopTransportEvents?.();
  t3SyncManager?.shutdown();
  agentRuntime?.stop();
  void app.close();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  await app.listen({ host: "127.0.0.1", port });
} catch (error) {
  app.log.error(
    { error: safeErrorMessage(error, "Developer Agent startup failed.") },
    "Developer Agent startup failed",
  );
  process.exit(1);
}

async function reconcileDesiredState(): Promise<void> {
  const response = await brokerRequest("/api/agent/desired-state/repositories", { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`Unable to reconcile repository desired state (${response.status})`);
  const next = await validateIncomingDesiredState(await response.json());
  await checkForUpdate();
  if (!next) throw new Error(rejectedRevisionReason ?? "Desired-state validation failed");
  if (next.revisionId !== desiredState.revisionId) await applyDesiredState(next);
}

async function brokerRequest(path: string, init: RequestInit = {}): Promise<Response> {
  if (agentRuntime && enrolledAgent) return agentRuntime.authenticatedFetch(path, init);
  if (!runtimePolicy.legacyBrokerAllowed) {
    throw new Error(
      fabricFailure ?? "Authenticated developer fabric is unavailable.",
    );
  }
  const legacyPath = path
    .replace("/api/agent/desired-state/repositories", "/api/desired-state/repositories")
    .replace("/api/agent/triage", "/api/triage")
    .replace("/api/agent/jobs", "/api/jobs");
  return fetch(new URL(legacyPath, brokerUrl), {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${internalToken}` },
  });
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
  if (!decommissionGate.acceptingNewWork()
    && !["agent.status.refresh", "developer.status.refresh"].includes(payload.type)) {
    return {
      state: "rejected",
      message: "This Device is draining for uninstall and accepts only status or uninstall-cancel commands.",
    };
  }
  if (lifecycleFailure) {
    return { state: "rejected", message: "Installed lifecycle state is invalid; new work is disabled until repaired." };
  }
  if (developerEnvironmentFailure && [
    "developer.repositories.refresh",
    "developer.repository.clone",
    "developer.triage.start",
    "developer.investigation.start",
    "developer.investigation.retry",
    "developer.investigation.refresh-pr",
    "developer.investigation.revalidate",
    "developer.investigation.sync-session",
  ].includes(payload.type)) {
    return {
      state: "rejected",
      message: "The owning user's configured shell environment is unavailable; developer work is disabled until it is corrected.",
    };
  }
  if (isBelowMinimumVersion() && !["agent.status.refresh", "developer.status.refresh", "developer.configuration.apply"].includes(payload.type)) {
    return { state: "rejected", message: `Agent ${agentVersion} is below the broker-required minimum ${updateControl()?.minimumVersion}; only status, configuration, and update reconciliation remain available.` };
  }
  switch (command.envelope.payload.type) {
    case "developer.investigation.refresh-pr":
      return {
        state: "succeeded",
        message: await refreshPullRequest(command.envelope.payload.data, brokerRequest, resolvedPolicies, providerAdapters),
      };
    case "developer.engine.auth.reconnect":
    case "developer.engine.auth.verify":
    case "developer.engine.auth.prepare":
    case "developer.engine.auth.submit":
      return handleT3AuthCommand(command);
    case "agent.identity.hardware.enable":
      return enableEndpointHardware(agentRuntime, command.envelope.payload.data, () => reportObservedState(true));
    case "agent.status.refresh":
    case "developer.status.refresh":
      engine.invalidateAuthentication();
      await refreshEngineAccounts();
      await reportObservedState(true);
      return { state: "succeeded", message: "Developer station status refreshed. Review the reported engine connection state." };
    case "developer.repositories.refresh":
      await reconcileDesiredState();
      await refreshCheckoutState();
      await refreshCatalogSnapshot();
      await reportObservedState(true);
      return { state: "succeeded", message: `Discovered ${checkoutStates.length} assigned repository checkout(s).` };
    case "developer.repository.clone": {
      // The broker records the tenant administrator's selected checkout path in a
      // new desired-state revision before dispatching this command. Reconcile that
      // authoritative revision before allowing the provider adapter to touch disk.
      await reconcileDesiredState();
      if (command.envelope.policyRevisionId !== desiredState.revisionId) {
        return {
          state: "rejected",
          message: "Repository clone command targets an unapplied or superseded desired-state revision.",
        };
      }
      const checkout = await performRepositoryClone(
        command.envelope.payload.data,
        true,
      );
      await reportObservedState();
      return { state: "succeeded", message: `Repository cloned to ${checkout.path}.` };
    }
    case "developer.engine.usage.refresh":
      await refreshEngineAccounts(
        command.envelope.payload.data.adapterId,
        command.envelope.payload.data.accountId,
      );
      return { state: "succeeded", message: "Engine limit data refreshed." };
    case "developer.configuration.apply":
      await reconcileDesiredState();
      await reportObservedState();
      return { state: "succeeded", message: `Applied desired-state revision ${desiredState.revisionId}.` };
    case "developer.triage.start": {
      const accepted = await triageWorker.accept(
        command.envelope.payload.data.taskId,
      );
      await reportObservedState();
      return accepted
        ? { state: "succeeded", message: "Triage work completed by this station." }
        : { state: "rejected", message: "The requested triage work was not eligible for this station." };
    }
    case "developer.investigation.start":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      await reconcileDesiredState();
      if (command.envelope.payload.data.policyRevisionId !== desiredState.revisionId) {
        return { state: "rejected", message: "Investigation command targets an unapplied policy revision." };
      }
      {
        const accepted = await worker.accept(
          command.envelope.payload.data.runId,
        );
        await reportObservedState();
        return accepted
          ? { state: "succeeded", message: "Investigation work accepted by this station." }
          : { state: "rejected", message: "No eligible queued investigation was available." };
      }
    case "developer.investigation.retry": {
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      const accepted = await worker.accept(
        command.envelope.payload.data.runId,
      );
      await reportObservedState();
      return accepted
        ? { state: "succeeded", message: "Investigation retry accepted by this station." }
        : { state: "rejected", message: "The requested retry was not eligible for this station." };
    }
    case "developer.investigation.cancel":
      return await worker.cancel(command.envelope.payload.data.runId)
        ? { state: "succeeded", message: "Investigation cancellation requested." }
        : { state: "succeeded", message: "Investigation was already no longer active on this station." };
    case "developer.investigation.steer":
      return deliverInvestigationSteering(worker, command.envelope.payload.data.runId, command.envelope.payload.data.message);
    case "developer.investigation.follow-up":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      return acceptInvestigationFollowUp(worker, command.envelope.payload.data.runId);
    case "developer.investigation.sync-session":
      if (!t3SyncManager) throw new Error("T3 is unavailable on this station.");
      return t3SyncManager.handleCommand(command.envelope.payload.data);
    case "developer.investigation.sync-session.stop":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      return {
        state: "succeeded",
        message: "On-demand T3 synchronization stopped for the retained run.",
      };
    case "developer.investigation.pause-after-turn":
      return pauseInvestigationAfterTurn(worker, command.envelope.payload.data.runId);
    case "developer.investigation.stop-now":
      return stopInvestigationNow(worker, command.envelope.payload.data.runId);
    case "developer.investigation.resume-automation":
      return resumeInvestigationAutomation(worker, command.envelope.payload.data.runId);
    case "developer.investigation.revalidate":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      return acceptInvestigationRevalidation(
        worker,
        command.envelope.payload.data.runId,
        command.envelope.payload.data.mode,
      );
    case "developer.investigation.submit-current-work":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      return acceptOperatorSubmission(
        worker,
        command.envelope.payload.data.runId,
      );
    case "developer.investigation.workspace.cleanup":
      t3SyncManager?.stop(command.envelope.payload.data.runId);
      return removeInvestigationWorkspace(worker, command.envelope.payload.data.runId);
    case "developer.engine.account.link":
      const link = await engineRouter.linkAccount(
        command.envelope.payload.data.adapterId,
      );
      return { state: link.started ? "succeeded" : "rejected", message: link.instructions };
    default:
      return { state: "rejected", message: `Command ${command.envelope.type} is not supported by a developer station.` };
  }
}

async function reportObservedState(requireSuccess = false): Promise<void> {
  if (!agentRuntime || !enrolledAgent) return;
  try {
    const deviceRelease = await deviceUpdateCoordinator?.releaseState().catch(() => undefined);
    await agentRuntime.reportObservedState({
      appliedRevisionId: desiredState.revisionId,
      appliedRevisionAuthor: desiredState.authoredBy,
      rejectedRevisionId,
      rejectionReason: rejectedRevisionReason,
      configurationFailures,
      activeCommands: worker.health().activeJobs,
      connection: agentRuntime.connectionState(),
      capacity: worker.health().capacity,
      checkouts: checkoutStates,
      engineAccounts: engine.accountReport(),
      engineAccountReports: engineRouter.accountReports(),
      engineRouting: engineRouter.observation(),
      providerAuthentication: providerAuthenticationSnapshot,
      repositoryCatalog: repositoryCatalogSnapshot,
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
    if (requireSuccess) throw new Error("The latest Device status could not be published. Refresh status to check the result.");
  }
}

async function prepareFabricSession(): Promise<void> {
  await reconcileDesiredState();
  await refreshCheckoutState();
  await refreshEngineAccounts();
  await refreshCatalogSnapshot();
  await reportObservedState();
  fabricFailure = diagnostics.recovery("fabric", fabricFailure);
}

async function renewInvestigationLeases(): Promise<void> {
  if (!worker.health().capacity.active) return;
  try {
    await worker.renewActiveLeases();
  } catch (error) {
    fabricFailure = diagnostics.failure(
      "fabric",
      safeAgentFailure(error, "Investigation lease renewal failed."),
      fabricFailure,
    );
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
  updateReport.minimumVersion = station?.minimumVersion;
  updateReport.meetsMinimumVersion = !isBelowMinimumVersion();
  if (!updater || !station?.requestedVersion || station.requestedVersion === updateReport.currentVersion) return;
  updateReport = { ...updateReport, requestedVersion: station.requestedVersion, state: worker.health().capacity.active ? "draining" : "downloading", lastCheckedAt: new Date().toISOString() };
  await reportObservedState();
  const result = await updater.apply(station.requestedVersion, station.updatePolicy === "emergency" ? 0 : worker.health().capacity.active);
  updateReport = {
    currentVersion: updateReport.currentVersion,
    requestedVersion: station.requestedVersion,
    minimumVersion: station.minimumVersion,
    meetsMinimumVersion: !isBelowMinimumVersion(),
    state: result.state === "current" ? "healthy" : result.state === "staged" ? "installing" : result.state,
    detail: result.detail,
    lastCheckedAt: new Date().toISOString(),
  };
  await reportObservedState();
  if (result.state === "staged") setTimeout(() => process.exit(75), 500).unref();
  } finally {
    updateCheckInProgress = false;
  }
}

async function applyDesiredState(next: RepositoryDesiredState): Promise<void> {
  const previousRuntime = {
    state: desiredState,
    sourceFolders,
    checkoutStates,
    resolvedPolicies,
    stationPolicy: stationPolicy(),
    worktreeRoot: resolveStationWorktreeRoot(desiredState, stationId),
  };
  await applyRepositoryDesiredState(
    desiredStatePath,
    next,
    desiredState,
    async (state) => {
      const nextSourceFolders = resolveStationSourceFolders({
        state,
        stationId,
        enrolled: Boolean(enrolledAgent),
        projectRoot,
      });
      const nextCheckoutStates = await discoverRepositoryCheckouts(
        state.configuration.repositories,
        stationId,
        nextSourceFolders,
      );
      const nextStationPolicy = state.configuration.stations.find(
        (station) => station.stationId === stationId,
      );
      await engineRouter.validatePolicy(
        nextStationPolicy?.engineRouting,
        nextStationPolicy?.engineSettings,
      );
      return {
        sourceFolders: nextSourceFolders,
        checkoutStates: nextCheckoutStates,
        resolvedPolicies: resolveCheckoutPolicies(state, nextCheckoutStates),
        stationPolicy: nextStationPolicy,
        worktreeRoot: nextStationPolicy?.worktreeRoot
          ? resolve(nextStationPolicy.worktreeRoot)
          : undefined,
      };
    },
    (persisted, prepared) => {
      legacyCodexEngine.configureClassification(persisted.configuration.triage);
      engineRouter.configureClassification(
        persisted.configuration.triage,
      );
      engineRouter.configure(prepared.stationPolicy?.engineRouting);
      worker.setStationPolicy(prepared.stationPolicy);
      worker.setWorktreeRoot(prepared.worktreeRoot);
      worker.replacePolicies(prepared.resolvedPolicies);
      desiredState = persisted;
      sourceFolders = prepared.sourceFolders;
      checkoutStates = prepared.checkoutStates;
      resolvedPolicies = prepared.resolvedPolicies;
      rejectedRevisionId = undefined;
      rejectedRevisionReason = undefined;
    },
    (previous) => {
      legacyCodexEngine.configureClassification(previous.configuration.triage);
      engineRouter.configureClassification(
        previous.configuration.triage,
      );
      engineRouter.configure(previousRuntime.stationPolicy?.engineRouting);
      worker.setStationPolicy(previousRuntime.stationPolicy);
      worker.setWorktreeRoot(previousRuntime.worktreeRoot);
      worker.replacePolicies(previousRuntime.resolvedPolicies);
      desiredState = previousRuntime.state;
      sourceFolders = previousRuntime.sourceFolders;
      checkoutStates = previousRuntime.checkoutStates;
      resolvedPolicies = previousRuntime.resolvedPolicies;
    },
  );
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

async function validateIncomingDesiredState(input: unknown): Promise<RepositoryDesiredState | undefined> {
  if (!enrolledAgent) {
    const parsed = RepositoryDesiredStateSchema.safeParse(input);
    if (parsed.success) return parsed.data;
    rejectedRevisionReason = `Desired-state schema validation failed: ${parsed.error.issues[0]?.message ?? "unknown error"}`;
    return undefined;
  }
  const validation = await validateDesiredState(input, { agent: enrolledAgent, previous: desiredState.revisionId === "rev_unconfigured" ? undefined : desiredState });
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

async function performRepositoryClone(
  request: RepositoryCloneRequest,
  requireSelectedDestination: boolean,
): Promise<RepositoryCheckoutState> {
  return runRepositoryClone({
    request,
    requireSelectedDestination,
    policies: desiredState.configuration.repositories,
    stationId,
    sourceFolders,
    materializeCheckout,
    observe: async (checkout) => {
      replaceCheckoutState(checkout);
      if (checkout.status !== "cloning") applyResolvedPolicies();
      if (checkout.status === "available") await refreshCatalogSnapshot();
      await reportObservedState();
    },
  });
}

function replaceCheckoutState(checkout: RepositoryCheckoutState): void {
  checkoutStates = checkoutStates
    .filter((state) => state.repositorySlug !== checkout.repositorySlug)
    .concat(checkout);
}

async function refreshCatalogSnapshot(): Promise<RepositoryCatalogResponse> {
  const [catalog, authentication] = await Promise.all([
    repositoryCatalog(desiredState, stationId, sourceFolders, checkoutStates),
    observeProviderRegistrations(
      desiredState.configuration.providerRegistrations,
      providerAdapters,
    ),
  ]);
  repositoryCatalogSnapshot = { github: catalog.github, repositories: catalog.repositories, processes: catalog.processes };
  providerAuthenticationSnapshot = authentication;
  return catalog;
}

function applyResolvedPolicies(): void {
  resolvedPolicies = resolveCheckoutPolicies(desiredState, checkoutStates);
  worker.replacePolicies(resolvedPolicies);
}

function stationPolicy() {
  return desiredState.configuration.stations.find((station) => station.stationId === stationId);
}

function updateControl() {
  return releaseControl ?? stationPolicy();
}

function isBelowMinimumVersion(): boolean {
  const minimum = updateControl()?.minimumVersion;
  return Boolean(minimum && compareAgentVersions(agentVersion, minimum) < 0);
}

async function materializeCheckout(policy: RepositoryPolicy, target: string): Promise<void> {
  const adapter = checkoutProviders.get(policy.scm.adapterId);
  if (!adapter || !adapter.capabilities.has("checkout-materialization")) throw new Error(`SCM adapter ${policy.scm.adapterId} cannot materialize a checkout on this station.`);
  const repository = await adapter.resolveRepository(policy.scm, { slug: policy.slug, defaultBranch: policy.defaultBranch });
  await adapter.materializeCheckout(repository, target);
}
