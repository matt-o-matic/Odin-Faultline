import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  PORTS,
  redactCredentials,
  safeErrorMessage,
  type RepositoryDesiredState,
  type AgentInventory,
} from "@faultline/contracts";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { PortalAuth, type PortalAuthenticator } from "./auth.js";
import {
  publicCapabilityIds,
  publicPlatform,
  publicSourceHealth,
  supportedSourceAdapterIds,
  type MonitorTarget,
} from "./monitor-targets.js";
import { InternalAuth } from "./internal-auth.js";
import { OidcPortalAuth } from "./oidc-auth.js";
import { BrokerStore } from "./store.js";
import { registerMaintenanceTimers } from "./broker-maintenance.js";
import { PostgresStateBackend } from "./state-backend.js";
import { createArtifactStorage } from "./artifact-storage.js";
import { processArtifactRetention } from "./artifact-retention-worker.js";
import { PushNotifier } from "./push-notifier.js";
import { AgentTokenService } from "./agent-token-service.js";
import { authenticateAgentRequest } from "./agent-request-auth.js";
import { rateLimitIdentity, rateLimitPolicy, RequestRateLimiter } from "./rate-limit.js";
import {
  DEFAULT_TENANT_RESOURCE_LIMITS,
  type TenantResourceLimits,
} from "./tenant-limits.js";
import {
  admissionLimits,
  BrokerAdmissionController,
  requestAdmissionClass,
} from "./admission-control.js";
import { createPortalGuards, installMutationReceiptCompletion } from "./portal-guards.js";
import { decoratePortalAuthWithMcpPrincipals, McpPrincipalHandles } from "./mcp/principal.js";
import { registerMcpServer } from "./mcp/register.js";
import {
  assertDurablePersistenceConfigured,
  assertProductionIdentityConfigured,
  compatibilityModeEnabled,
} from "./deployment-mode.js";
import { assertProductionReadinessEnvironment } from "./production-readiness.js";
import { registerAgentRoutes } from "./routes/agent-routes.js";
import { registerAuthRoutes } from "./routes/auth-routes.js";
import { registerConfigurationRoutes } from "./routes/configuration-routes.js";
import { registerDeviceRoutes } from "./routes/device-routes.js";
import { registerIdentityRoutes } from "./routes/identity-routes.js";
import { registerMobileRoutes } from "./routes/mobile-routes.js";
import { registerReleaseRoutes } from "./routes/release-routes.js";
import { registerOdinIngestionRoutes } from "./routes/odin-ingestion-routes.js";
import { registerWorkRoutes } from "./routes/work-routes.js";
import { registerObservabilityRoutes } from "./routes/observability-routes.js";
import { registerRealtimeRoutes } from "./routes/realtime-routes.js";
import { IncidentAttentionSummary } from "./incident-attention-summary.js";
import { registerRoutingAnalysisRoutes } from "./routes/routing-analysis-routes.js";
import { prepareEmailIngestionEnvironment, registerEmailWorker } from "./email-intake/email-runtime.js";
import { registerAzureDevOpsWorker } from "./azure-devops/runtime.js";
import { loadOptionalProjectEnvironment, loadSecretEnvironment } from "./runtime-secrets.js";
import type { BrokerRouteContext } from "./routes/route-context.js";
import { firstHeader, positiveInteger, requestCorrelation } from "./routes/route-utils.js";
import { registerPortalStatic } from "./portal-static.js";
import { DeviceReleaseRepository } from "./device-release-repository.js";
import { repositoryCatalogForPortal as loadRepositoryCatalog } from "./repository-catalog.js";
import {
  RealtimeHub,
  durableRealtimeEnvelope,
  localRealtimeEnvelope,
} from "./realtime-hub.js";
import { isPushOutboxEvent, pushNotice } from "./mobile-push.js";
import { hostedCommunicationHealth } from "./communication-health.js";
import { DeveloperWorkDispatcher } from "./developer-work-dispatcher.js";
import {
  agentConfigurationChanged,
  agentConfigurationIsCurrent,
} from "./agent-configuration-relevance.js";
import { agentRepositoryDesiredState } from "./agent-desired-state.js";
import {
  organizationFromPayload,
  pushApprovalUpdateToAgent,
  revisionSummary,
} from "./broker-event-routing.js";
import { createOutboxDispatcher } from "./outbox-dispatch-loop.js";
// Local development may keep feature configuration in the repository-root
// `.env`. Node's loader only fills values that are not already injected by the
// process, so deployment secrets and explicit environment remain authoritative.
const bootstrapProjectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
loadOptionalProjectEnvironment(bootstrapProjectRoot);

const port = Number(process.env.FAULTLINE_BROKER_PORT ?? PORTS.broker);
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
const brokerInstanceId = process.env.FAULTLINE_BROKER_INSTANCE_ID?.trim()
  || `broker_${randomUUID()}`;
if (brokerInstanceId.length > 160) {
  throw new Error(
    "FAULTLINE_BROKER_INSTANCE_ID must not exceed 160 characters.",
  );
}
const dataFile = resolve(projectRoot, process.env.FAULTLINE_DATA_FILE ?? "./data/faultline.json");
const databaseUrl = process.env.DATABASE_URL?.trim()
  || (process.env.DATABASE_URL_FILE ? (await readFile(process.env.DATABASE_URL_FILE, "utf8")).trim() : undefined);
const compatibilityMode = compatibilityModeEnabled(process.env.FAULTLINE_COMPATIBILITY_MODE, Boolean(databaseUrl), process.env.NODE_ENV);
const compatibilityMonitorAgentId = "mon_local";
const commandLeaseSeconds = positiveInteger(process.env.FAULTLINE_COMMAND_LEASE_SECONDS, 30);
const tenantLimits: TenantResourceLimits = {
  pendingCommands: positiveInteger(
    process.env.FAULTLINE_MAX_PENDING_COMMANDS,
    DEFAULT_TENANT_RESOURCE_LIMITS.pendingCommands,
  ),
  openInvestigations: positiveInteger(
    process.env.FAULTLINE_MAX_OPEN_INVESTIGATIONS,
    DEFAULT_TENANT_RESOURCE_LIMITS.openInvestigations,
  ),
  artifacts: positiveInteger(
    process.env.FAULTLINE_MAX_ARTIFACTS,
    DEFAULT_TENANT_RESOURCE_LIMITS.artifacts,
  ),
  pendingTriage: positiveInteger(
    process.env.FAULTLINE_MAX_PENDING_TRIAGE,
    DEFAULT_TENANT_RESOURCE_LIMITS.pendingTriage,
  ),
};
await loadSecretEnvironment("FAULTLINE_SESSION_SECRET");
await loadSecretEnvironment("FAULTLINE_OIDC_CLIENT_SECRET");
await loadSecretEnvironment("FAULTLINE_AGENT_TOKEN_KEY_RING");
await loadSecretEnvironment("FAULTLINE_PAIRING_DISPLAY_SECRET");
await loadSecretEnvironment("JEV_API_KEY");
const emailClassifierHealth = await prepareEmailIngestionEnvironment();
assertDurablePersistenceConfigured(process.env.NODE_ENV, Boolean(databaseUrl));
assertProductionIdentityConfigured({
  nodeEnvironment: process.env.NODE_ENV,
  compatibilityMode,
  hasDatabase: Boolean(databaseUrl),
  oidcIssuer: process.env.FAULTLINE_OIDC_ISSUER,
  oidcClientId: process.env.FAULTLINE_OIDC_CLIENT_ID,
  oidcRedirectUri: process.env.FAULTLINE_OIDC_REDIRECT_URI,
  sessionSecret: process.env.FAULTLINE_SESSION_SECRET,
  publicUrl: process.env.FAULTLINE_PUBLIC_URL,
});
if (process.env.NODE_ENV === "production" && !process.env.FAULTLINE_PAIRING_DISPLAY_SECRET) {
  throw new Error("FAULTLINE_PAIRING_DISPLAY_SECRET is required in production.");
}
if (process.env.NODE_ENV === "production") {
  assertProductionReadinessEnvironment(process.env);
}
const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  bodyLimit: 15 * 1024 * 1024,
  // `/api/*` remains the compatibility surface for the local prototype while
  // `/api/v1/*` is the explicit public fabric API. Both execute the same route
  // and authorization code, so versioning cannot create a second protocol.
  rewriteUrl: rewriteVersionedApiUrl,
});
const store = new BrokerStore(databaseUrl
  ? new PostgresStateBackend(databaseUrl)
  : dataFile, {
    projectRoot,
    compatibilityMonitorAgentIds: compatibilityMode
      ? [compatibilityMonitorAgentId]
      : [],
    tenantLimits,
  });
const localPortalAuth = process.env.NODE_ENV === "production"
  ? undefined
  : new PortalAuth(resolve(projectRoot, "data/portal-auth.json"));
const portalAuth: PortalAuthenticator = process.env.FAULTLINE_OIDC_ISSUER
  ? new OidcPortalAuth(store)
  : localPortalAuth!;
// MCP tool calls reach the existing /api routes in-process as the approving
// member, with the granted scope's permission ceiling.
const mcpPrincipals = new McpPrincipalHandles();
decoratePortalAuthWithMcpPrincipals(portalAuth, mcpPrincipals);
const internalAuth = await InternalAuth.create(resolve(projectRoot, "data/internal-token"));
const routingAnalysisAuth = await InternalAuth.createCapability(resolve(
  projectRoot,
  process.env.FAULTLINE_ROUTING_ANALYSIS_CAPABILITY_FILE ?? "data/routing-analysis-capability.json",
));
const agentTokens = await AgentTokenService.create(resolve(projectRoot, "data/agent-token-keys.json"));
const artifactStorage = createArtifactStorage(projectRoot);
const deviceReleases = new DeviceReleaseRepository(resolve(
  projectRoot,
  process.env.FAULTLINE_DEVICE_RELEASE_ROOT ?? "data/device-releases",
));
const realtimeHub = new RealtimeHub();
const attentionSummary = new IncidentAttentionSummary(store);
const pushNotifier = new PushNotifier();
const websocketAgents = new WeakMap<FastifyRequest, AgentInventory>();
const activeAgentSockets = new Map<string, Map<string, {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}>>();
const mutationContexts = new WeakMap<FastifyRequest, { organizationId: string; key: string }>();
const { requirePortalPermission, requirePortalMutation } = createPortalGuards({
  portalAuth,
  store,
  mutationContexts,
  portalAuthor,
  portalOrganization,
});
const requestLimiter = new RequestRateLimiter(databaseUrl);
const admission = new BrokerAdmissionController(admissionLimits(process.env));
const enforceRateLimit = async (request: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
  const policy = rateLimitPolicy(request);
  if (!policy) return true;
  const decision = await requestLimiter.consume(`${policy.bucket}:${rateLimitIdentity(request)}`, policy.limit, policy.windowMs);
  reply.header("x-ratelimit-limit", String(decision.limit));
  reply.header("x-ratelimit-remaining", String(decision.remaining));
  reply.header("x-ratelimit-reset", String(Math.ceil(decision.resetAt / 1_000)));
  if (!decision.allowed) {
    reply.header("retry-after", String(Math.max(1, Math.ceil((decision.resetAt - Date.now()) / 1_000))));
    void reply.code(429).send({ error: "Request rate limit exceeded" });
    return false;
  }
  return true;
};
await store.initialize();
const developerWorkDispatcher = new DeveloperWorkDispatcher(
  store,
  (error) => app.log.warn({
    error: safeError(error, "Developer work dispatch failed"),
  }, "Developer work dispatch failed"),
);
await developerWorkDispatcher.initialize();
// Active sessions are shared PostgreSQL ownership records. A newly started
// broker must not invalidate sessions owned by healthy peer brokers; the
// periodic stale-session reaper handles genuinely abandoned ownership.
await requestLimiter.initialize();
await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
await app.register(cors, {
  credentials: true,
  origin: [/^http:\/\/(127\.0\.0\.1|localhost):9680$/],
});

app.addHook("onRequest", async (request, reply) => {
  reply.header("x-correlation-id", requestCorrelation(request));
  const admissionClass = requestAdmissionClass(request);
  if (!admission.beginRequest(request, admissionClass)) {
    return reply
      .header("retry-after", "5")
      .code(503)
      .send({
        error: "Broker request capacity is temporarily saturated",
        code: "FAULTLINE_BROKER_SATURATED",
      });
  }
  if ((request.url.split("?", 1)[0] ?? request.url) !== "/api/agent-tokens") {
    if (!await enforceRateLimit(request, reply)) return reply;
  }
});

// Token issuance is limited by the parsed agent identity, not the reverse
// proxy address shared by every connected endpoint.
app.addHook("preValidation", async (request, reply) => {
  if ((request.url.split("?", 1)[0] ?? request.url) === "/api/agent-tokens") {
    if (!await enforceRateLimit(request, reply)) return reply;
  }
});

app.addHook("onResponse", async (request) => {
  admission.completeRequest(request);
});
app.addHook("onRequestAbort", async (request) => {
  admission.completeRequest(request);
});
app.addHook("onTimeout", async (request) => {
  admission.completeRequest(request);
});

installMutationReceiptCompletion(app, store, mutationContexts);

app.get("/health", async () => ({
  service: "broker",
  status: "online",
  port,
  now: new Date().toISOString(),
  admission: admission.snapshot(),
  optionalSubsystems: { emailClassifier: emailClassifierHealth },
}));

registerAuthRoutes({
  app,
  store,
  portalAuth,
  localPortalAuth,
});

const routeContext: BrokerRouteContext = {
  attentionSummary,
  app,
  store,
  portalAuth,
  agentTokens,
  artifactStorage,
  deviceReleases,
  websocketAgents,
  activeAgentSockets,
  admission,
  brokerInstanceId,
  tenantLimits,
  commandLeaseSeconds,
  compatibilityMode,
  compatibilityMonitorAgentId,
  broadcast,
  authenticatedAgent,
  authenticateWebSocketAgent,
  authenticatedDeveloper,
  requirePortalPermission,
  requirePortalMutation,
  requireCompatibilityInternal,
  portalAuthor,
  portalOrganization,
  requestCorrelation,
  safeError,
  monitorTargets,
  revisionSummary,
  synchronizeDesiredState,
  dispatchDeveloperWork: (organizationId) =>
    developerWorkDispatcher.request(organizationId),
  aggregateHealth,
  internalFetch,
  repositoryCatalogForPortal: (request) => loadRepositoryCatalog(request, { store, portalOrganization, compatibilityMode, internalFetch, revisionSummary }),
};

registerAgentRoutes(routeContext);
registerWorkRoutes(routeContext);
registerOdinIngestionRoutes(routeContext);
registerConfigurationRoutes(routeContext);
const emailIngestionWorker = registerEmailWorker(routeContext, store, artifactStorage, `${brokerInstanceId}:email`,
  emailClassifierHealth.state === "enabled");
const azureDevOpsWorker = registerAzureDevOpsWorker(routeContext, store, `${brokerInstanceId}:azure-devops`);
registerDeviceRoutes(routeContext);
registerIdentityRoutes(routeContext);
registerMobileRoutes(routeContext);
registerReleaseRoutes({
  app,
  requireReleaseView: requirePortalPermission("releases:view"),
  projectRoot,
  deviceReleases,
  deviceCandidateRoot: resolve(
    process.env.FAULTLINE_DEVICE_RELEASE_ROOT ?? "data/device-releases",
    ".candidates",
  ),
  authenticatedAgent,
  legacyAgentReleasesEnabled: compatibilityMode,
});
registerObservabilityRoutes({
  app,
  store,
  requireInternal: internalAuth.requireInternal,
  requirePortalPermission,
  portalOrganization,
});
registerRoutingAnalysisRoutes({
  app,
  store,
  artifactStorage,
  requireRoutingAnalysis: routingAnalysisAuth.requireCapability,
});
registerRealtimeRoutes({
  attentionSummary,
  app,
  portalAuth,
  backend: store.backend,
  hub: realtimeHub,
  admission,
  requirePortalPermission,
});
const mcpServer = await registerMcpServer({
  app,
  store,
  portalAuth,
  principals: mcpPrincipals,
  requirePortalPermission,
  requirePortalMutation,
  portalOrganization,
  publicUrl: process.env.FAULTLINE_PUBLIC_URL,
  brokerPort: port,
  databaseUrl,
});
await registerPortalStatic(app, process.env.FAULTLINE_PORTAL_ROOT);

for (const worker of [emailIngestionWorker, azureDevOpsWorker]) worker.start();

async function aggregateHealth(organizationId: string) {
  const [inventory, observedStates] = await Promise.all([store.listAgents(organizationId), store.listObservedStates(organizationId)]);
  const agents = inventory.filter((agent) => agent.status === "active");
  if (agents.length) {
    const communication = hostedCommunicationHealth(agents);
    const devices = agents.map((agent) => {
      const observed = observedStates.find((state) => state.agentId === agent.id);
      const connected = communication.connectedAgentIds.has(agent.id);
      return { ...agent, connected, observed };
    });
    const developer = devices.find((device) => device.type === "developer");
    const activeAccount = developer?.observed?.engineAccounts?.accounts.find((account) => account.active);
    return {
      overall: communication.overall,
      services: communication.services,
      devices,
      device: developer ? {
        id: developer.id,
        label: developer.displayName,
        status: developer.connected ? "online" : "offline",
        codex: { authenticated: Boolean(activeAccount?.authenticated), detail: activeAccount?.label ?? activeAccount?.limits.reason ?? "No active engine account" },
        engineAccounts: developer.observed?.engineAccounts,
        desiredState: { appliedRevisionId: developer.observed?.appliedRevisionId, authoredBy: developer.observed?.appliedRevisionAuthor, checkouts: developer.observed?.checkouts ?? [] },
        worker: { workerId: developer.id, capacity: developer.observed?.capacity, activeJobs: developer.observed?.activeCommands ?? [] },
      } : undefined,
      checkedAt: new Date().toISOString(),
    };
  }
  if (!compatibilityMode) {
    return {
      overall: "healthy",
      services: [{ id: "broker", label: "Cloud broker", status: "online", detail: "Authenticated control plane; no agents are enrolled." }],
      devices: [],
      checkedAt: new Date().toISOString(),
    };
  }
  const [monitor, developer] = await Promise.all([
    internalJson(`http://127.0.0.1:${PORTS.monitor}/health`),
    internalJson(`http://127.0.0.1:${PORTS.developer}/health`),
  ]);
  const services: Array<{ id: string; label: string; status: string; detail: string; lastActivityAt?: string }> = [
    { id: "broker", label: "Local broker", status: "online", detail: "Authenticated event stream" },
    {
      id: "monitor",
      label: "Monitor agent",
      status: monitor.ok ? "online" : "offline",
      detail: monitor.ok
        ? "Authenticated local agent connection"
        : "Unavailable on 9682",
    },
    {
      id: "developer",
      label: "Developer agent",
      status: developer.ok ? "online" : "offline",
      detail: developer.ok
        ? "Authenticated local agent connection"
        : "Unavailable on 9683",
    },
  ];
  const codex = developer.ok ? developer.value.codex : { authenticated: false, detail: "Developer station unavailable" };
  const degraded = services.some((service) => service.status === "offline");
  return {
    overall: degraded ? "degraded" : "healthy",
    services,
    device: developer.ok ? {
      id: developer.value.worker.workerId,
      label: "Local developer station",
      status: "online",
      codex,
      engineAccounts: developer.value.engineAccounts,
      desiredState: developer.value.desiredState,
      worker: developer.value.worker,
    } : undefined,
    checkedAt: new Date().toISOString(),
  };
}

async function monitorTargets(organizationId: string) {
  const [allAgents, observedStates, desiredState, revisions] = await Promise.all([
    store.listAgents(organizationId),
    store.listObservedStates(organizationId),
    store.getRepositoryDesiredState(organizationId),
    store.listRepositoryDesiredStateRevisions(organizationId, 500),
  ]);
  const agents = allAgents.filter(
    (agent) => agent.type === "monitor" && agent.status !== "revoked",
  );
  const now = Date.now();
  const targets: MonitorTarget[] = agents.map((agent) => {
    const observed = observedStates.find((state) => state.agentId === agent.id);
    const connected = Boolean(
      agent.status === "active" &&
        agent.lastHeartbeatAt &&
        now - Date.parse(agent.lastHeartbeatAt) < 45_000,
    );
    const configurationCurrent = agentConfigurationIsCurrent(
      revisions,
      desiredState,
      agent,
      observed,
    );
    return {
      id: agent.id,
      displayName: agent.displayName,
      kind: "fabric",
      platform: agent.platform,
      supportedAdapterIds: supportedSourceAdapterIds(
        agent.capabilities.map((capability) => capability.id),
      ),
      desiredRevisionId:
        configurationCurrent && observed?.appliedRevisionId
          ? observed.appliedRevisionId
          : desiredState.revisionId,
      appliedRevisionId: observed?.appliedRevisionId,
      rejectedRevisionId: observed?.rejectedRevisionId,
      rejectionReason: observed?.rejectionReason,
      observedAt: observed?.observedAt,
      sourceHealth: observed?.sourceHealth ?? [],
      status:
        agent.status === "pending"
          ? "pending"
          : connected
            ? "online"
            : "offline",
      detail:
        agent.status === "pending"
          ? "Enrolled and waiting for tenant activation."
          : connected
            ? "Authenticated fabric session is connected."
            : "Configured monitor is currently offline.",
    };
  });
  if (!compatibilityMode) return targets;

  const health = await internalJson(
    `http://127.0.0.1:${PORTS.monitor}/health`,
  );
  const enrolledLocalId = health.ok
    ? health.value.fabric?.agent?.id
    : undefined;
  if (
    typeof enrolledLocalId === "string" &&
    targets.some((target) => target.id === enrolledLocalId)
  ) {
    return targets;
  }
  return targets.concat({
    id: compatibilityMonitorAgentId,
    displayName: "Local monitor",
    kind: "local",
    platform: publicPlatform(health.ok ? health.value.fabric?.agent?.platform : undefined),
    supportedAdapterIds: supportedSourceAdapterIds(
      health.ok ? publicCapabilityIds(health.value.capabilities) : [],
    ),
    desiredRevisionId: desiredState.revisionId,
    appliedRevisionId: health.ok && typeof health.value.appliedRevisionId === "string"
      ? health.value.appliedRevisionId
      : undefined,
    rejectionReason: health.ok && typeof health.value.configurationFailure === "string"
      ? health.value.configurationFailure
      : undefined,
    sourceHealth: publicSourceHealth(health.ok ? health.value.sources : undefined),
    status: health.ok ? "online" : "offline",
    detail: health.ok
      ? "Running on this machine through loopback compatibility mode."
      : "Configured locally; the process on port 9682 is currently offline.",
  });
}

async function internalJson(url: string): Promise<{ ok: true; value: any } | { ok: false }> {
  try {
    const response = await internalFetch(url);
    return response.ok ? { ok: true, value: await response.json() } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function internalFetch(url: string, init: RequestInit = {}, timeoutMs = 2_500): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), headers: { ...init.headers, authorization: `Bearer ${internalAuth.token}` } });
}

async function requireCompatibilityInternal(request: FastifyRequest, reply: FastifyReply) {
  if (!compatibilityMode) return reply.code(404).send({ error: "Compatibility endpoint is disabled" });
  return internalAuth.requireInternal(request, reply);
}

async function authenticatedAgent(request: FastifyRequest): Promise<AgentInventory | undefined> {
  return authenticateAgentRequest({
    authorization: firstHeader(request.headers.authorization),
    contractVersion: firstHeader(
      request.headers["x-faultline-contract-version"],
    ),
    transportVersion: firstHeader(
      request.headers["x-faultline-agent-transport-version"],
    ),
    store,
    agentTokens,
  });
}

async function authenticateWebSocketAgent(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const agent = await authenticatedAgent(request);
  if (!agent) {
    await reply.code(401).send({ error: "A valid agent access token is required" });
    return;
  }
  websocketAgents.set(request, agent);
}

async function authenticatedDeveloper(request: FastifyRequest, reply: FastifyReply): Promise<AgentInventory | undefined> {
  const agent = await authenticatedAgent(request);
  if (!agent) {
    await reply.code(401).send({ error: "A valid agent access token is required" });
    return undefined;
  }
  if (agent.type !== "developer") {
    await reply.code(403).send({ error: "Only developer stations may access investigation work" });
    return undefined;
  }
  return agent;
}

function safeError(error: unknown, fallback: string): string {
  return error instanceof Error ? redactCredentials(error.message).slice(0, 2_000) : fallback;
}

function rewriteVersionedApiUrl(request: IncomingMessage): string {
  const url = request.url ?? "/";
  return url === "/api/v1" ? "/api" : url.startsWith("/api/v1/") ? `/api/${url.slice("/api/v1/".length)}` : url;
}

function broadcast(event: string, payload: unknown, explicitOrganizationId?: string, mode: "route" | "database" | "push" = "route"): void {
  const organizationId = explicitOrganizationId ?? organizationFromPayload(payload);
  if (!organizationId) return;
  if (event === "agent.updated" && payload && typeof payload === "object") {
    const agent = payload as { id?: unknown; status?: unknown };
    if (typeof agent.id === "string" && agent.status === "revoked") {
      for (const socket of activeAgentSockets.get(`${organizationId}:${agent.id}`)?.values() ?? []) socket.close(1008, "Agent revoked");
    }
  }
  if (mode !== "route") return;
  if (store.backend.subscribeOutbox) return;
  const envelope = localRealtimeEnvelope(event, payload, organizationId);
  if (envelope) {
    attentionSummary.invalidate(envelope.event, organizationId);
    realtimeHub.publish(envelope);
  }
  void sendPush(event, payload, organizationId).catch((error) => {
    app.log.warn({
      organizationId,
      event,
      error: safeError(error, "Push delivery failed"),
    }, "Mobile push notification failed");
  });
}

async function sendPush(
  event: string,
  payload: unknown,
  organizationId: string,
): Promise<void> {
  const notice = pushNotice(event, payload);
  if (!notice) return;
  const devices = await store.listMobileDevices(organizationId);
  const result = await pushNotifier.send(devices, notice);
  await store.disableMobileTokens(organizationId, result.invalidTokens);
}

function portalAuthor(request: FastifyRequest): string {
  return portalAuth.session(request)?.userId ?? "portal:unknown";
}

function portalOrganization(request: FastifyRequest): string {
  return portalAuth.session(request)?.organizationId ?? DEFAULT_ORGANIZATION_ID;
}

async function synchronizeDesiredState(
  desiredState: RepositoryDesiredState,
  previousRevisionId?: string,
): Promise<void> {
  const [agents, previousState] = await Promise.all([
    store.listAgents(desiredState.organizationId),
    previousRevisionId
      ? store.getRepositoryDesiredStateRevision(
          desiredState.organizationId,
          previousRevisionId,
        )
      : Promise.resolve(undefined),
  ]);
  const targets = agents.filter((agent) =>
    agent.status === "active"
    && (
      !previousState
      || agentConfigurationChanged(previousState, desiredState, agent)
    ));
  const commands = await store.createCommands(targets.map((agent) => {
    const type = agent.type === "monitor" ? "monitor.configuration.apply" : "developer.configuration.apply";
    return CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId: desiredState.organizationId,
      target: { kind: "agent", agentId: agent.id },
      type,
      payload: { type, data: { revisionId: desiredState.revisionId } },
      requestedBy: desiredState.authoredBy,
      requestedAt: new Date().toISOString(),
      idempotencyKey: `configuration-${desiredState.revisionId}-${agent.id}`,
      correlationId: `config_${desiredState.revisionId}`,
      traceId: `trace_${randomUUID()}`,
      policyRevisionId: desiredState.revisionId,
      approvalIds: [],
    });
  }));
  for (const command of commands) broadcast("command.updated", command);
  void store.sweepConvergedLegacyHolds().catch((error) => {
    app.log.warn({
      error: safeError(error, "Legacy duplicate retirement failed"),
    }, "Legacy duplicate retirement failed");
  });
  if (!compatibilityMode) return;
  const body = JSON.stringify(agentRepositoryDesiredState(desiredState));
  const changedTypes = new Set(targets.map((agent) => agent.type));
  const compatibilityTargets = agents.length
    ? changedTypes
    : new Set(["developer", "monitor"]);
  await Promise.allSettled([
    compatibilityTargets.has("developer")
      ? internalFetch(`http://127.0.0.1:${PORTS.developer}/api/desired-state/repositories`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
    }, 10_000)
      : Promise.resolve(),
    compatibilityTargets.has("monitor")
      ? internalFetch(`http://127.0.0.1:${PORTS.monitor}/api/desired-state/repositories`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
    }, 10_000)
      : Promise.resolve(),
  ]);
}

async function enforceRetention(): Promise<void> {
  try {
    const result = await store.runRetentionSweep();
    if (result.queuedArtifactDeletions || result.detailedRecordsPruned || result.highLevelRecordsDeleted) {
      app.log.info({
        organizationsProcessed: result.organizationsProcessed,
        queuedArtifactDeletions: result.queuedArtifactDeletions,
        detailedRecordsPruned: result.detailedRecordsPruned,
        highLevelRecordsDeleted: result.highLevelRecordsDeleted,
      }, "Retention sweep completed");
    }
  } catch (error) {
    app.log.error({ error: safeError(error, "Retention sweep failed") }, "Retention sweep failed");
  }
}

const retentionWorkerId = `broker-${randomUUID()}`;
let artifactDeletionInProgress = false;

async function enforceArtifactDeletion(): Promise<void> {
  if (artifactDeletionInProgress) return;
  artifactDeletionInProgress = true;
  try {
    const result = await processArtifactRetention(store, artifactStorage, retentionWorkerId);
    for (const failure of result.failures) {
      app.log.warn(failure, "Artifact retention deletion will be retried");
    }
    if (result.completed || result.failed) {
      app.log.info({
        claimed: result.claimed,
        completed: result.completed,
        failed: result.failed,
      }, "Artifact retention deletion cycle completed");
    }
  } catch (error) {
    app.log.error({ error: safeError(error, "Artifact retention deletion failed") }, "Artifact retention deletion cycle failed");
  } finally {
    artifactDeletionInProgress = false;
  }
}

let deviceReleaseReconcileInProgress = false;
async function reconcilePublishedDeviceReleases(): Promise<void> {
  if (deviceReleaseReconcileInProgress) return;
  deviceReleaseReconcileInProgress = true;
  try {
    const revisions = await store.reconcilePublishedDeviceReleases(
      await deviceReleases.list(),
    );
    for (const revision of revisions) {
      await synchronizeDesiredState(
        revision.desiredState,
        revision.previousRevisionId,
      );
      broadcast(
        "configuration.updated",
        revisionSummary(revision.desiredState),
      );
    }
    if (revisions.length) {
      app.log.info({
        organizationsUpdated: revisions.length,
      }, "Published Device installers applied to desired state");
    }
  } catch (error) {
    app.log.error({
      error: safeError(error, "Published Device installer reconciliation failed"),
    }, "Published Device installer reconciliation failed");
  } finally {
    deviceReleaseReconcileInProgress = false;
  }
}

const maintenance = registerMaintenanceTimers(store, app.log, {
  enforceRetention,
  enforceArtifactDeletion,
  reconcilePublishedDeviceReleases,
  dispatchDeveloperWork: () => developerWorkDispatcher.sweep(),
  processJevAssessment: () => store.processNextJevAssessment(),
  backfillRecentMergedJevAssessments: () => store.backfillRecentMergedJevAssessments(),
});
const dispatchOutbox = createOutboxDispatcher({
  backend: store.backend,
  sendPush,
  logger: app.log,
  safeError,
});
const outboxRecoveryTimer = setInterval(() => void dispatchOutbox(), 60_000);
outboxRecoveryTimer.unref();
void dispatchOutbox();
const unsubscribeOutbox = await store.backend.subscribeOutbox?.((event) => {
  const envelope = durableRealtimeEnvelope(event);
  if (envelope) {
    attentionSummary.invalidate(envelope.event, envelope.organizationId);
    realtimeHub.publish(envelope);
    if (envelope.event === "approval.updated") {
      void pushApprovalUpdateToAgent(
        store,
        activeAgentSockets,
        envelope.organizationId,
        envelope.payload,
        app.log,
      );
    }
  }
  if (event.topic.startsWith("artifactDeletionJobs.")) {
    void enforceArtifactDeletion();
  }
  // Only push events are claimed; the one-minute recovery pass covers misses.
  if (isPushOutboxEvent(event.topic, event.payload)) void dispatchOutbox();
}, () => {
  realtimeHub.closeAll();
  void dispatchOutbox();
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    maintenance.stop();
    attentionSummary.close();
    clearInterval(outboxRecoveryTimer);
    developerWorkDispatcher.close();
    void Promise.all([emailIngestionWorker.stop(), azureDevOpsWorker.stop()])
      .then(() => store.closeBrokerAgentSessions(brokerInstanceId))
      .catch((error) => {
        app.log.warn({
          error: safeError(error, "Agent session close failed"),
        }, "Agent session close failed");
      })
      .then(() => {
        for (const sockets of activeAgentSockets.values()) {
          for (const socket of sockets.values()) {
            socket.close(1012, "Broker shutting down");
          }
        }
        realtimeHub.closeAll();
        return app.close();
      })
      .finally(() => requestLimiter.close())
      .finally(() => mcpServer.close())
      .finally(() => unsubscribeOutbox?.())
      .finally(() => store.backend.close?.())
      .finally(() => process.exit(0));
  });
}

try {
await app.listen({ host: process.env.FAULTLINE_BROKER_HOST ?? "0.0.0.0", port });
} catch (error) {
  app.log.error(
    { error: safeErrorMessage(error, "Broker startup failed.") },
    "Broker startup failed",
  );
  process.exit(1);
}
