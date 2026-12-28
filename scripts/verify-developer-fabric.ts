import {
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  AGENT_TRANSPORT_VERSION,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  agentTokenProof,
  type AgentInventory,
  type InvestigationJob,
  type RepositoryDesiredState,
  type TriageTask,
} from "@faultline/contracts";
import { finalizeFixtureEndpoints } from "./fabric-test-fixture.js";

const root = resolve(import.meta.dirname, "..");
const temporaryDirectory = await mkdtemp(join(tmpdir(), "faultline-developer-fabric-"));
const sourceRoot = join(temporaryDirectory, "source");
const checkoutPath = join(sourceRoot, "api");
await mkdir(checkoutPath, { recursive: true });
const port = 9686;
const base = `http://127.0.0.1:${port}`;
let broker = startBroker(true);

try {
  await waitForBroker();
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Developer Fabric Admin",
      password: "integration-password-123",
    }),
  });
  assertResponse(setup, "portal setup");
  const cookie = setup.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("Portal setup did not return a session cookie.");
  let adminFetch = createAdminFetch(cookie);

  const developer = await enrollAgent(adminFetch, "developer", [
    "developer.status",
    "developer.investigation",
    "provider.github",
    "tracker.github",
    "engine.codex",
    "engine.classification.nano",
    "engine.classification.mini",
  ]);
  const monitor = await enrollAgent(adminFetch, "monitor", [
    "monitor.source.flat-file",
  ]);
  await stopProcess(broker);
  await finalizeFixtureEndpoints(temporaryDirectory, [developer.agent.id, monitor.agent.id]);
  broker = startBroker(false);
  await waitForBroker();
  adminFetch = createAdminFetch(await loginCookie());
  await assertLegacyEnrollmentUnavailable(adminFetch);
  const developerFetch = createAgentFetch(developer.accessToken);
  const monitorFetch = createAgentFetch(monitor.accessToken);
  const retiredPollingEndpoint = await developerFetch(
    "/api/agent/jobs/next?jobId=job_one&jobId=job_two",
  );
  if (retiredPollingEndpoint.status !== 404) {
    throw new Error(`Removed job polling endpoint returned ${retiredPollingEndpoint.status}.`);
  }

  let desired = await configurationMutation(adminFetch, "/api/configuration/stations", {
    stationId: developer.agent.id,
    displayName: "Integration station",
    enabledCapabilities: [
      "developer.investigation",
      "provider.github",
      "tracker.github",
      "engine.codex",
      "engine.classification.nano",
      "engine.classification.mini",
    ],
    sourceFolders: [sourceRoot],
    maxConcurrentInvestigations: 1,
    engineSettings: { adapterId: "codex" },
  });
  desired = await configurationMutation(
    adminFetch,
    "/api/configuration/providers",
    {
      adapterId: "github",
      label: "Integration GitHub",
      baseUrl: "https://github.com",
      organizationOrProject: "acme",
      enabled: true,
    },
    desired.revisionId,
  );
  const githubRegistration = desired.configuration.providerRegistrations
    .find((registration) => registration.adapterId === "github");
  if (!githubRegistration) {
    throw new Error("Provider registration was not persisted.");
  }
  desired = await configurationMutation(adminFetch, "/api/system/repositories/configuration", {
    slug: "acme/api",
    eligibleStationIds: [developer.agent.id],
    checkoutSelections: [{ stationId: developer.agent.id, path: checkoutPath }],
    scm: {
      adapterId: "github",
      registrationId: githubRegistration.id,
    },
    tracker: {
      adapterId: "github",
      registrationId: githubRegistration.id,
    },
  }, desired.revisionId);

  const beforeObserved = await developerFetch(
    "/api/agent/jobs/job_before-observed/claim",
    { method: "POST" },
  );
  if (beforeObserved.status !== 503) {
    throw new Error(`Station claimed before reporting observed state (${beforeObserved.status}): ${await beforeObserved.text()}`);
  }
  assertResponse(await developerFetch("/api/agent/observed-state", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(observedState(developer.agent, desired, sourceRoot, checkoutPath)),
  }), "developer observed state");

  for (const suffix of ["first", "second"]) {
    const errorResponse = await monitorFetch("/api/agent/events/errors", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        organizationId: DEFAULT_ORGANIZATION_ID,
        source: "flat-file",
        service: "api",
        environment: "production",
        severity: "critical",
        message: `Fatal integration failure ${suffix}`,
        occurredAt: new Date(Date.now() + (suffix === "first" ? 0 : 1_000)).toISOString(),
        repository: { slug: "acme/api" },
        attributes: {},
      }),
    });
    assertResponse(errorResponse, `monitor error ${suffix}`);
    const recorded = await errorResponse.json() as {
      triageTask?: { id: string };
    };
    if (!recorded.triageTask) {
      throw new Error(`monitor error ${suffix} created no triage task`);
    }
    await completeFatalTriage(developerFetch, recorded.triageTask.id);
  }

  const initiallyQueued = await jobs(adminFetch);
  const firstId = initiallyQueued.find((job) => job.state === "queued")?.id;
  const secondQueuedId = initiallyQueued.find(
    (job) => job.state === "queued" && job.id !== firstId,
  )?.id;
  if (!firstId || !secondQueuedId) {
    throw new Error("Two queued investigations were not found.");
  }
  const firstClaimResponse = await developerFetch(
    `/api/agent/jobs/${encodeURIComponent(firstId)}/claim`,
    { method: "POST" },
  );
  assertResponse(firstClaimResponse, "first investigation claim");
  const first = await firstClaimResponse.json() as InvestigationJob;
  const overCapacity = await developerFetch(
    `/api/agent/jobs/${encodeURIComponent(secondQueuedId)}/claim`,
    { method: "POST" },
  );
  if (overCapacity.status !== 204) {
    throw new Error(`Atomic station capacity did not prevent a second claim (${overCapacity.status}).`);
  }
  const obsoleteUpdate = await developerFetch(`/api/agent/jobs/${first.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      state: "checking-duplicates",
      message: "Obsolete claim",
      claimAttempt: first.attempts + 1,
    }),
  });
  if (obsoleteUpdate.status !== 409) {
    throw new Error(`Obsolete claim update was not rejected (${obsoleteUpdate.status}).`);
  }
  assertResponse(await developerFetch(`/api/agent/jobs/${first.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      state: "checking-duplicates",
      message: "Duplicate-search progress is visible.",
      claimAttempt: first.attempts,
    }),
  }), "investigation progress");

  assertResponse(await adminFetch(`/api/jobs/${first.id}/cancel`, {
    method: "POST",
  }), "investigation cancellation request");
  assertResponse(await developerFetch(`/api/agent/jobs/${first.id}/cancellation-acceptance`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobId: first.id, claimAttempt: first.attempts }),
  }), "investigation cancellation acceptance");
  assertResponse(await developerFetch(`/api/agent/jobs/${first.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      state: "cancelled",
      message: "Cancellation completed.",
      claimAttempt: first.attempts,
    }),
  }), "investigation cancellation completion");

  const queued = await jobs(adminFetch);
  const secondId = queued.find((job) => job.state === "queued")?.id;
  if (!secondId) throw new Error("Second queued investigation was not found.");
  const secondClaimResponse = await developerFetch(
    `/api/agent/jobs/${encodeURIComponent(secondId)}/claim`,
    { method: "POST" },
  );
  assertResponse(secondClaimResponse, "exact pushed investigation claim");
  const second = await secondClaimResponse.json() as InvestigationJob;
  if (second.id !== secondId) throw new Error("Exact pushed claim selected the wrong investigation.");
  const renewal = await developerFetch("/api/agent/jobs/leases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      claims: [
        { jobId: second.id, claimAttempt: second.attempts },
        { jobId: second.id, claimAttempt: second.attempts + 1 },
      ],
    }),
  });
  assertResponse(renewal, "investigation lease renewal");
  const renewalBody = await renewal.json() as {
    renewed: Array<{ jobId: string; claimAttempt: number }>;
    rejected: Array<{ jobId: string; claimAttempt: number }>;
  };
  if (renewalBody.renewed.length !== 1 || renewalBody.rejected.length !== 1) {
    throw new Error("Lease renewal did not distinguish current and obsolete claims.");
  }

  const finalJobs = await jobs(adminFetch);
  const cancelled = finalJobs.find((job) => job.id === first.id);
  if (!cancelled?.cancellationRequestedAt
    || !cancelled.cancellationAcceptedAt
    || !cancelled.cancellationCompletedAt) {
    throw new Error("Cancellation lifecycle timestamps are incomplete.");
  }
  process.stdout.write(`${JSON.stringify({
    authenticatedAssignment: true,
    desiredStateGate: true,
    atomicCapacity: true,
    progress: true,
    obsoleteClaimRejected: true,
    cancellationLifecycle: true,
    exactPushClaim: true,
    pollingRetired: true,
    leaseRenewal: true,
  })}\n`);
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

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill();
  await new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
}

async function assertLegacyEnrollmentUnavailable(
  adminFetch: ReturnType<typeof createAdminFetch>,
): Promise<void> {
  if ((await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType: "developer" }),
  })).status !== 404) {
    throw new Error(
      "Fabric-only broker still exposed legacy enrollment-token creation.",
    );
  }
  if ((await fetch(`${base}/api/agent-enrollment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })).status !== 404) {
    throw new Error(
      "Fabric-only broker still exposed one-step Agent enrollment.",
    );
  }
}

function createAdminFetch(cookie: string) {
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", base);
    if (!["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase())) {
      headers.set("idempotency-key", `developer-fabric-${randomUUID()}`);
    }
    return fetch(`${base}${path}`, { ...init, headers });
  };
}

function createAgentFetch(accessToken: string) {
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    headers.set("x-faultline-contract-version", String(CONTRACT_VERSION));
    headers.set(
      "x-faultline-agent-transport-version",
      String(AGENT_TRANSPORT_VERSION),
    );
    return fetch(`${base}${path}`, { ...init, headers });
  };
}

async function enrollAgent(
  adminFetch: ReturnType<typeof createAdminFetch>,
  agentType: "developer" | "monitor",
  capabilities: string[],
): Promise<{ agent: AgentInventory; accessToken: string }> {
  const tokenResponse = await adminFetch("/api/agents/enrollment-tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentType }),
  });
  assertResponse(tokenResponse, `${agentType} enrollment token`);
  const { token } = await tokenResponse.json() as { token: string };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const enrollment = await fetch(`${base}/api/agent-enrollment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enrollmentToken: token,
      displayName: `Integration ${agentType}`,
      publicKeyJwk: publicKey.export({ format: "jwk" }),
      platform: { os: "windows", architecture: "x64", version: "test" },
      capabilities: capabilities.map((id) => ({ id, version: 1 })),
    }),
  });
  assertResponse(enrollment, `${agentType} enrollment`);
  const { agent } = await enrollment.json() as { agent: AgentInventory };
  assertResponse(await adminFetch(`/api/agents/${agent.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active" }),
  }), `${agentType} activation`);
  const active = { ...agent, status: "active" as const, lifecycleState: "active" as const };
  return { agent: active, accessToken: await mintAccessToken(active, privateKey) };
}

async function mintAccessToken(agent: AgentInventory, privateKey: KeyObject): Promise<string> {
  const timestamp = new Date().toISOString();
  const nonce = `developer-fabric-${randomUUID()}`;
  const response = await fetch(`${base}/api/agent-tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: agent.id,
      transportVersion: AGENT_TRANSPORT_VERSION,
      timestamp,
      nonce,
      signature: sign(
        null,
        Buffer.from(agentTokenProof(agent.id, timestamp, nonce)),
        privateKey,
      ).toString("base64url"),
    }),
  });
  assertResponse(response, `${agent.type} access token`);
  return ((await response.json()) as { accessToken: string }).accessToken;
}

async function configurationMutation(
  adminFetch: ReturnType<typeof createAdminFetch>,
  path: string,
  body: unknown,
  expectedRevisionId?: string,
): Promise<RepositoryDesiredState> {
  let revisionId = expectedRevisionId;
  if (!revisionId) {
    const current = await adminFetch("/api/configuration");
    assertResponse(current, "current configuration");
    revisionId = ((await current.json()) as RepositoryDesiredState).revisionId;
  }
  const response = await adminFetch(path, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": revisionId,
    },
    body: JSON.stringify(body),
  });
  assertResponse(response, `configuration ${path}`);
  return response.json() as Promise<RepositoryDesiredState>;
}

function observedState(
  agent: AgentInventory,
  desired: RepositoryDesiredState,
  sourceFolder: string,
  checkout: string,
) {
  const observedAt = new Date().toISOString();
  return {
    organizationId: agent.organizationId,
    agentId: agent.id,
    observedAt,
    appliedRevisionId: desired.revisionId,
    appliedRevisionAuthor: desired.authoredBy,
    activeCommands: [],
    capacity: { active: 0, maximum: 1 },
    checkouts: [{
      stationId: agent.id,
      repositorySlug: "acme/api",
      status: "available",
      sourceFolders: [sourceFolder],
      path: checkout,
      observedAt,
    }],
    engineAccounts: {
      adapterId: "codex",
      adapterLabel: "Codex",
      supportsLimitReporting: true,
      observedAt,
      accounts: [{
        id: "codex:integration",
        provider: "codex",
        label: "Integration account",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: observedAt,
          windows: [],
          reason: "Limit data is outside assignment integration scope.",
        },
      }],
    },
    engineRouting: {
      observedAt,
      catalogs: [{
        adapterId: "codex",
        accountId: "codex:integration",
        availability: "available",
        modelCount: 2,
      }],
      effectiveRoutes: [{
        taskKind: "simple-fix",
        adapterId: "codex",
        accountId: "codex:integration",
        modelId: "gpt-5.6-luna",
        usagePoolId: "codex.standard",
        reasoningEffort: "max",
        reason: "Luna at max is the required lightweight simple-fix route.",
      }],
    },
    providerAuthentication: desired.configuration.providerRegistrations.map(
      (registration) => ({
        adapterId: registration.adapterId,
        registrationId: registration.id,
        capabilities: [
          "repository-resolution",
          "checkout-materialization",
          "duplicate-search",
          "issue-operations",
          "change-publication",
          "reference-status",
          "authentication-probe",
        ],
        authenticated: true,
        accountLabel: "integration-user",
        detail: "Provider fixture is authenticated.",
      }),
    ),
    repositoryCatalog: {
      github: {
        authenticated: true,
        account: "integration-user",
        detail: "GitHub fixture is authenticated.",
      },
      repositories: [],
      processes: [],
    },
  };
}

async function completeFatalTriage(
  developerFetch: ReturnType<typeof createAgentFetch>,
  taskId: string,
): Promise<void> {
  const claim = await developerFetch(
    `/api/agent/triage/${encodeURIComponent(taskId)}/claim`,
    { method: "POST" },
  );
  assertResponse(claim, "triage claim");
  const task = await claim.json() as TriageTask;
  const complete = await developerFetch(`/api/agent/triage/${task.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      state: "complete",
      claimAttempt: task.attempts,
      result: {
        engine: {
          adapterId: "codex",
          accountId: "acct_integration",
        },
        nano: {
          classification: "fatal",
          confidence: 0.99,
          rationale: "Integration fatal signal.",
          resolvedModel: "integration-nano",
        },
        mini: {
          severity: "critical",
          recovery: "unhandled",
          userImpact: "high",
          confidence: 0.99,
          rationale: "Integration user impact.",
          resolvedModel: "integration-mini",
        },
      },
    }),
  });
  if (!complete.ok) {
    throw new Error(`triage completion failed (${complete.status}): ${await complete.text()}`);
  }
}

async function jobs(
  adminFetch: ReturnType<typeof createAdminFetch>,
): Promise<InvestigationJob[]> {
  const response = await adminFetch("/api/jobs?page=1&pageSize=20&sort=oldest&unstarted=include");
  assertResponse(response, "job inspection");
  return ((await response.json()) as { items: InvestigationJob[] }).items;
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
