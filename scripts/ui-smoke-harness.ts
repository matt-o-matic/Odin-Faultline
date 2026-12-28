import {
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import {
  AGENT_TRANSPORT_VERSION,
  agentTokenProof,
  CONTRACT_VERSION,
  DEFAULT_ORGANIZATION_ID,
  deviceEnrollmentFinalizationPayload,
  deviceEnrollmentProofPayload,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import { createDeviceReleaseFixture } from "./ui-device-release-fixture.js";
import { retainedT3RunFixture } from "./ui-retained-t3-run-fixture.js";
import { providerAccountReport } from "../services/developer-agent/src/t3-engine-support.js";

const projectRoot = resolve(import.meta.dirname, "..");
const action = process.argv[2];

if (action === "start") {
  const root = await mkdtemp(join(tmpdir(), "faultline-ui-verify-"));
  await createDeviceReleaseFixture(root);
  const brokerLog = join(root, "broker.log");
  const portalLog = join(root, "portal.log");
  const broker = launch("services/broker/dist/index.js", brokerLog, {
    NODE_ENV: "development",
    FAULTLINE_COMPATIBILITY_MODE: "true",
    FAULTLINE_BROKER_HOST: "127.0.0.1",
    FAULTLINE_BROKER_PORT: "9686",
    FAULTLINE_PROJECT_ROOT: root,
    FAULTLINE_DATA_FILE: join(root, "data", "faultline.json"),
    FAULTLINE_PAIRING_DISPLAY_SECRET:
      "faultline-ui-harness-pairing-display-secret",
  });
  const portal = launch("services/portal-host/dist/index.js", portalLog, {
    NODE_ENV: "production",
    FAULTLINE_PORTAL_HOST: "127.0.0.1",
    FAULTLINE_PORTAL_PORT: "9684",
    FAULTLINE_PROJECT_ROOT: projectRoot,
    FAULTLINE_PORTAL_STATIC_ROOT: join(projectRoot, "apps", "console", "dist"),
    FAULTLINE_BROKER_URL: "http://127.0.0.1:9686",
  });
  const manifestPath = join(root, "manifest.json");
  await writeFile(manifestPath, JSON.stringify({ root, brokerPid: broker.pid, portalPid: portal.pid }, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    await waitFor("http://127.0.0.1:9686/health");
    await waitFor("http://127.0.0.1:9684/");
    process.stdout.write(`${manifestPath}\n`);
  } catch (error) {
    terminate(broker.pid);
    terminate(portal.pid);
    throw error;
  }
} else if (action === "restart-broker") {
  const manifestPath = validatedManifestPath(process.argv[3]);
  const manifest = await readManifest(manifestPath);
  terminate(manifest.brokerPid);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  const broker = launch("services/broker/dist/index.js", join(manifest.root, "broker.log"), {
    NODE_ENV: "development",
    FAULTLINE_COMPATIBILITY_MODE: "true",
    FAULTLINE_BROKER_HOST: "127.0.0.1",
    FAULTLINE_BROKER_PORT: "9686",
    FAULTLINE_PROJECT_ROOT: manifest.root,
    FAULTLINE_DATA_FILE: join(manifest.root, "data", "faultline.json"),
    FAULTLINE_PAIRING_DISPLAY_SECRET:
      "faultline-ui-harness-pairing-display-secret",
  });
  manifest.brokerPid = broker.pid;
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", mode: 0o600 });
  await waitFor("http://127.0.0.1:9686/health");
} else if (action === "seed-portal-fixtures"
  || action === "seed-engine-limits") {
  const manifestPath = validatedManifestPath(process.argv[3]);
  const manifest = await readManifest(manifestPath);
  await seedPortalFixtures(manifest.root);
} else if (action === "stop") {
  const manifestPath = validatedManifestPath(process.argv[3]);
  const manifest = await readManifest(manifestPath);
  terminate(manifest.portalPid);
  terminate(manifest.brokerPid);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
  await rm(manifest.root, { recursive: true, force: true });
} else {
  throw new Error("Usage: tsx scripts/ui-smoke-harness.ts start|restart-broker|seed-portal-fixtures|stop [manifest]");
}

function launch(script: string, logPath: string, settings: Record<string, string>) {
  const descriptor = openSync(logPath, "a");
  const child = spawn(process.execPath, [join(projectRoot, script)], {
    cwd: projectRoot,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", descriptor, descriptor],
    env: { ...safePlatformEnvironment(), ...settings },
  });
  closeSync(descriptor);
  child.unref();
  if (!child.pid) throw new Error(`Unable to launch ${script}.`);
  return { pid: child.pid };
}

function safePlatformEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set([
    "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "TEMP", "TMP",
    "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA",
    "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "OS",
    "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
  ]);
  return Object.fromEntries(Object.entries(process.env).filter(([name, value]) => allowed.has(name.toUpperCase()) && value !== undefined));
}

async function waitFor(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = "unavailable";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "request failed";
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`${url} did not become healthy: ${lastError}`);
}

function terminate(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try { process.kill(pid, "SIGTERM"); } catch { /* already stopped */ }
}

function validatedManifestPath(value: string | undefined): string {
  const manifestPath = resolve(value ?? "");
  const temporaryRoot = resolve(tmpdir()) + sep;
  if (!manifestPath.startsWith(temporaryRoot) || !basename(resolve(manifestPath, "..")).startsWith("faultline-ui-verify-")) {
    throw new Error("Refusing to operate on a UI harness outside the Faultline temporary root.");
  }
  return manifestPath;
}

async function readManifest(manifestPath: string): Promise<{ root: string; brokerPid: number; portalPid: number }> {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { root: string; brokerPid: number; portalPid: number };
  if (resolve(manifest.root) !== resolve(manifestPath, "..")) throw new Error("UI harness manifest root does not match its directory.");
  return manifest;
}

async function seedPortalFixtures(root: string): Promise<void> {
  const base = "http://127.0.0.1:9686";
  const password = "faultline-ui-verification";
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Faultline UI verification",
      password,
    }),
  });
  assertResponse(setup, "local administrator setup");
  const cookie = setup.headers.get("set-cookie")?.split(";", 1)[0];
  if (!cookie) throw new Error("UI fixture setup did not return a session cookie.");
  const adminFetch = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    headers.set("origin", base);
    if (!["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase())) {
      headers.set("idempotency-key", `ui-engine-limits-${randomUUID()}`);
    }
    return fetch(`${base}${path}`, { ...init, headers });
  };
  const deviceFixture = await seedDeviceFixture(base, adminFetch);
  const deviceId = deviceFixture.deviceId;
  const agent = { id: deviceFixture.developerEndpointId };
  const sourceFolder = "/srv/faultline-source";
  const currentConfiguration = await adminFetch("/api/configuration");
  assertResponse(currentConfiguration, "current configuration");
  const currentConfigurationState = (
    await currentConfiguration.json()
  ) as RepositoryDesiredState;
  const stationConfiguration = await adminFetch("/api/configuration/stations", {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "if-match": currentConfigurationState.revisionId,
    },
    body: JSON.stringify({
      stationId: agent.id,
      displayName: "Engine limits UI fixture",
      enabledCapabilities: [
        "developer.investigation",
        "engine.codex",
        "engine.claude-code",
        "provider.github",
        "tracker.github",
      ],
      sourceFolders: [sourceFolder],
      maxConcurrentInvestigations: 1,
      engineSettings: { adapterId: "codex" },
    }),
  });
  assertResponse(stationConfiguration, "developer station configuration");
  const stationState = (
    await stationConfiguration.json()
  ) as RepositoryDesiredState;
  const providerConfiguration = await adminFetch(
    "/api/configuration/providers",
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": stationState.revisionId,
      },
      body: JSON.stringify({
        adapterId: "github",
        label: "Acme GitHub",
        baseUrl: "https://github.com",
        organizationOrProject: "acme",
        enabled: true,
      }),
    },
  );
  assertResponse(providerConfiguration, "provider registration");
  const providerState = (await providerConfiguration.json()) as RepositoryDesiredState;
  const githubRegistration = providerState.configuration.providerRegistrations
    .find((registration) => registration.adapterId === "github");
  if (!githubRegistration) {
    throw new Error("Provider registration was not persisted.");
  }
  const repositoryConfiguration = await adminFetch(
    "/api/system/repositories/configuration",
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "if-match": providerState.revisionId,
      },
      body: JSON.stringify({
        slug: "acme/api",
        defaultBranch: "main",
        eligibleStationIds: [agent.id],
        scm: {
          adapterId: "github",
          registrationId: githubRegistration.id,
        },
        tracker: {
          adapterId: "github",
          registrationId: githubRegistration.id,
        },
      }),
    },
  );
  assertResponse(repositoryConfiguration, "repository configuration");
  const desiredResponse = await adminFetch("/api/configuration");
  assertResponse(desiredResponse, "desired-state read");
  const desiredState = await desiredResponse.json() as RepositoryDesiredState;
  const accessToken = await mintP256FixtureAccessToken(
    base,
    agent.id,
    deviceFixture.developerPrivateKey,
  );
  const observedAt = new Date().toISOString();
  const codexAccountReport = {
    adapterId: "codex",
    adapterLabel: "Codex",
    supportsLimitReporting: true,
    supportsAccountLinking: true,
    observedAt,
    accounts: [
      {
        id: "codex_ui_available",
        provider: "codex",
        label: "Available-limit fixture",
        email: "ui-fixture@example.com",
        plan: "pro",
        active: true,
        authenticated: true,
        limits: {
          availability: "available",
          source: "app-server",
          collectedAt: observedAt,
          windows: [
            {
              id: "codex.primary",
              label: "Codex · Primary",
              usedPercent: 12.34,
              windowDurationMinutes: 300,
              resetsAt: new Date(Date.now() + 90 * 60_000).toISOString(),
            },
          ],
        },
      },
      {
        id: "codex_ui_unavailable",
        provider: "codex",
        label: "Unavailable-limit fixture",
        active: false,
        authenticated: true,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: observedAt,
          windows: [],
          reason: "The adapter returned an unsupported response shape.",
        },
      },
    ],
  } as const;
  const claudeAccountReport = {
    adapterId: "claude-code",
    adapterLabel: "Claude Code",
    supportsLimitReporting: false,
    supportsAccountLinking: false,
    observedAt,
    accounts: [],
  } as const;
  const t3AccountReport = providerAccountReport([
    {
      instanceId: "codex-personal", driver: "codex", enabled: true, installed: true,
      status: "ready", authenticationStatus: "authenticated", models: [],
      usageLimits: {
        checkedAt: observedAt,
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 37.5,
            windowDurationMins: 300, resetsAt: new Date(Date.now() + 90 * 60_000).toISOString() },
          { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 100,
            windowDurationMins: 10080 },
        ],
      },
    },
    {
      instanceId: "claude-work", driver: "claudeCode", enabled: true, installed: true,
      status: "ready", authenticationStatus: "authenticated", models: [],
      usageLimits: { checkedAt: observedAt, windows: [], unavailable: { reason: "probeFailed" } },
    },
  ], observedAt);
  const observation = await fetch(`${base}/api/agent/observed-state`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "x-faultline-contract-version": String(CONTRACT_VERSION),
      "x-faultline-agent-transport-version": String(AGENT_TRANSPORT_VERSION),
    },
    body: JSON.stringify({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: agent.id,
      observedAt,
      appliedRevisionId: desiredState.revisionId,
      appliedRevisionAuthor: desiredState.authoredBy,
      activeCommands: [],
      capacity: { active: 0, maximum: 1 },
      checkouts: [{
        stationId: agent.id,
        repositorySlug: "acme/api",
        status: "available",
        sourceFolders: [sourceFolder],
        path: join(sourceFolder, "api"),
        observedAt,
      }],
      engineAccounts: codexAccountReport,
      engineAccountReports: [t3AccountReport, codexAccountReport, claudeAccountReport],
      engineRouting: {
        observedAt,
        catalogs: [
          {
            adapterId: "codex",
            accountId: "codex_ui_available",
            availability: "available",
            modelCount: 4,
            models: [
              {
                adapterId: "codex",
                accountId: "codex_ui_available",
                modelId: "gpt-5.3-codex-spark",
                displayName: "GPT-5.3 Codex Spark",
                available: true,
                inputModalities: ["text"],
                tools: ["repository.read", "repository.edit", "shell"],
                plugins: [],
                maximumComplexity: "standard",
                costClass: "lowest",
                latencyClass: "instant",
                usagePoolId: "codex.spark",
                reasoningEfforts: ["low", "medium", "high", "xhigh"],
                automaticTaskKinds: [],
                defaultReasoningEffort: "low",
              },
              {
                adapterId: "codex",
                accountId: "codex_ui_available",
                modelId: "gpt-5.6-terra",
                displayName: "GPT-5.6 Terra",
                available: true,
                inputModalities: ["text", "image"],
                tools: ["repository.read", "repository.edit", "shell"],
                plugins: [],
                maximumComplexity: "standard",
                costClass: "low",
                latencyClass: "fast",
                reasoningEfforts: ["low", "medium", "high", "xhigh"],
                automaticTaskKinds: ["visual-validation"],
                defaultReasoningEffort: "low",
              },
              {
                adapterId: "codex",
                accountId: "codex_ui_available",
                modelId: "gpt-5.6-luna",
                displayName: "GPT-5.6 Luna",
                available: true,
                inputModalities: ["text", "image"],
                tools: ["repository.read", "repository.edit", "shell"],
                plugins: [],
                maximumComplexity: "standard",
                costClass: "lowest",
                latencyClass: "fast",
                reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
                automaticTaskKinds: ["nano-triage", "mini-triage",
                  "duplicate-classification", "simple-fix"],
                defaultReasoningEffort: "max",
              },
              {
                adapterId: "codex",
                accountId: "codex_ui_available",
                modelId: "gpt-5.6-sol",
                displayName: "GPT-5.6 Sol",
                available: true,
                inputModalities: ["text", "image"],
                tools: ["repository.read", "repository.edit", "shell"],
                plugins: [],
                maximumComplexity: "advanced",
                costClass: "standard",
                latencyClass: "standard",
                reasoningEfforts: ["low", "medium", "high", "xhigh"],
                automaticTaskKinds: ["complex-fix"],
                defaultReasoningEffort: "xhigh",
              },
            ],
          },
          {
            adapterId: "claude-code",
            accountId: "claude_ui_available",
            availability: "available",
            modelCount: 1,
            models: [{
              adapterId: "claude-code",
              accountId: "claude_ui_available",
              modelId: "fable",
              displayName: "Fable",
              available: true,
              inputModalities: ["text"],
              tools: ["repository.read", "repository.edit", "shell"],
              plugins: ["reasoning.fable"],
              maximumComplexity: "advanced",
              costClass: "premium",
              latencyClass: "standard",
              reasoningEfforts: [],
            }],
          },
        ],
        effectiveRoutes: [
          ["nano-triage", "codex", "codex_ui_available", "gpt-5.6-luna", "codex.standard", "max"],
          ["mini-triage", "codex", "codex_ui_available", "gpt-5.6-luna", "codex.standard", "max"],
          ["simple-fix", "codex", "codex_ui_available", "gpt-5.6-luna", "codex.standard", "max"],
          ["complex-fix", "codex", "codex_ui_available", "gpt-5.6-sol", undefined, "xhigh"],
          ["visual-validation", "codex", "codex_ui_available", "gpt-5.6-terra", undefined, "low"],
        ].map(([
          taskKind,
          adapterId,
          accountId,
          modelId,
          usagePoolId,
          reasoningEffort,
        ]) => ({
          taskKind,
          adapterId,
          accountId,
          modelId,
          ...(usagePoolId ? { usagePoolId } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          reason: "Fixture route selected from adapter automatic preferences.",
        })),
      },
      providerAuthentication: [{
        adapterId: "github",
        registrationId: githubRegistration.id,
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
        accountLabel: "fixture-user",
        detail: "Connected as fixture-user",
      }],
      repositoryCatalog: {
        github: {
          authenticated: true,
          account: "fixture-user",
          detail: "Connected as fixture-user",
        },
        repositories: [
          {
            slug: "acme/api",
            description: "Repository checkout UI fixture",
            isPrivate: true,
            url: "https://github.com/acme/api",
            defaultBranch: "main",
            pushedAt: observedAt,
            viewerPermission: "ADMIN",
          },
          {
            slug: "acme/new-service",
            description: "Repository enrollment UI fixture",
            isPrivate: true,
            url: "https://github.com/acme/new-service",
            defaultBranch: "main",
            pushedAt: observedAt,
            viewerPermission: "ADMIN",
          },
        ],
        processes: [],
      },
    }),
  });
  assertResponse(observation, "engine limit observation");
  const testEvent = await adminFetch("/api/system/test-event", { method: "POST" });
  assertResponse(testEvent, "approval fixture incident");
  const { incidentId } = await testEvent.json() as { incidentId: string };
  const jobResponse = await adminFetch(`/api/incidents/${incidentId}/jobs`, {
    method: "POST",
  });
  assertResponse(jobResponse, "approval fixture investigation");
  const { id: jobId } = await jobResponse.json() as { id: string };
  const internalToken = (await readFile(join(root, "data", "internal-token"), "utf8")).trim();
  const claimResponse = await fetch(
    `${base}/api/agent/jobs/${encodeURIComponent(jobId)}/claim`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "x-faultline-contract-version": String(CONTRACT_VERSION),
        "x-faultline-agent-transport-version": String(AGENT_TRANSPORT_VERSION),
      },
    },
  );
  assertResponse(claimResponse, "approval fixture claim");
  const claimed = await claimResponse.json() as { id: string };
  if (claimed.id !== jobId) {
    throw new Error("Approval fixture claimed a different investigation.");
  }
  const awaitingApprovalResponse = await fetch(`${base}/api/jobs/${jobId}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${internalToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      state: "awaiting-publication-approval",
      message: "Verified UI fixture is waiting for approval to open a pull request.",
      manifest: { capturedAt: observedAt, files: [{ path: "src/ui-fixture.ts", state: "modified" }], preexistingFiles: [], diffSummary: "1 file changed, 3 insertions(+)" },
      verification: { tier: "focused", commands: [["npm", "test", "--", "ui-fixture"]], commandResults: [{ command: ["npm", "test", "--", "ui-fixture"], startedAt: observedAt, completedAt: observedAt, passed: true, stdout: "UI fixture passed", stderr: "" }], startedAt: observedAt, completedAt: observedAt, passed: true, summary: "Targeted UI fixture passed." },
    }),
  });
  assertResponse(awaitingApprovalResponse, "approval fixture waiting state");
  const approvalResponse = await fetch(`${base}/api/agent/jobs/${jobId}/approvals`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "x-faultline-contract-version": String(CONTRACT_VERSION),
      "x-faultline-agent-transport-version": String(AGENT_TRANSPORT_VERSION),
    },
    body: JSON.stringify({
      type: "change-request-publication",
      summary: "Publish the verified Faultline UI fixture as a pull request for provider review.",
    }),
  });
  assertResponse(approvalResponse, "approval fixture request");
  const { id: approvalId } = await approvalResponse.json() as { id: string };
  const completedIncidentResponse = await fetch(`${base}/api/events/errors`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${internalToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      organizationId: DEFAULT_ORGANIZATION_ID,
      source: "flat-file",
      service: "payments-api",
      environment: "production",
      severity: "error",
      message: "Payment settlement timed out in the UI verification fixture",
      occurredAt: new Date().toISOString(),
      repository: { slug: "acme/api" },
      attributes: {},
    }),
  });
  assertResponse(completedIncidentResponse, "completed run fixture incident");
  const completedIncident = await completedIncidentResponse.json() as {
    incident: { id: string };
  };
  const completedJobResponse = await adminFetch(
    `/api/incidents/${completedIncident.incident.id}/jobs`,
    { method: "POST" },
  );
  assertResponse(completedJobResponse, "completed run fixture investigation");
  const { id: completedRunId } = await completedJobResponse.json() as {
    id: string;
  };
  const completedAt = new Date().toISOString();
  const completedRunResponse = await fetch(`${base}/api/jobs/${completedRunId}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${internalToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(retainedT3RunFixture({
      completedAt,
      runId: completedRunId,
      stationId: agent.id,
    })),
  });
  assertResponse(completedRunResponse, "completed run fixture result");
  process.stdout.write(`${JSON.stringify({
    loginPassword: password,
    agentId: agent.id,
    deviceId,
    approvalId,
    completedRunId,
    fixtures: [
      "device-add-role",
      "engine-limits",
      "repository-checkout",
      "publication-approval",
      "retained-t3-sync",
    ],
  })}\n`);
}

async function seedDeviceFixture(
  base: string,
  adminFetch: (path: string, init?: RequestInit) => Promise<Response>,
): Promise<{
  deviceId: string;
  developerEndpointId: string;
  developerPrivateKey: KeyObject;
}> {
  const pairingResponse = await adminFetch("/api/pairing-keys", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      roles: ["intake", "developer"],
      reason: "Device add-role UI verification fixture.",
    }),
  });
  assertResponse(pairingResponse, "Device pairing key");
  const pairing = await pairingResponse.json() as { secret: string };
  const binding = p256FixtureKey();
  const beginResponse = await fetch(`${base}/api/device-enrollment/begin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      pairingKey: pairing.secret,
      requestedRoles: ["intake", "developer"],
      bindingKey: binding.publicKey,
      platform: { os: "linux", architecture: "x64", version: "ui-fixture" },
      hostname: "faultline-ui-device",
      friendlyName: "Faultline UI Device",
      machineCommitment: "a".repeat(64),
      assuranceLevel: "hardware_bound",
      assuranceEvidence: { provider: "linux_tpm", hardwareBacked: true },
      reducedAssuranceAcknowledged: false,
      installerVersion: "0.1.0-ui-test",
      idempotencyKey: `ui-device-${randomUUID()}`,
    }),
  });
  assertResponse(beginResponse, "Device enrollment begin");
  const begin = await beginResponse.json() as {
    enrollmentTransactionId: string;
    proofNonce: string;
  };
  const proofResponse = await fetch(
    `${base}/api/device-enrollment/${begin.enrollmentTransactionId}/prove`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nonce: begin.proofNonce,
        signature: p256FixtureSignature(
          binding.privateKey,
          deviceEnrollmentProofPayload(
            begin.enrollmentTransactionId,
            begin.proofNonce,
          ),
        ),
      }),
    },
  );
  assertResponse(proofResponse, "Device enrollment proof");
  const setup = await proofResponse.json() as {
    setupToken: string;
    finalizeNonce: string;
  };
  for (const step of [
    "manager_installed",
    "intake_installed",
    "developer_installed",
    "supervision_configured",
    "health_verified",
  ]) {
    const stepResponse = await fetch(
      `${base}/api/device-enrollment/${begin.enrollmentTransactionId}/steps/${step}`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${setup.setupToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          state: "succeeded",
          completedAt: new Date().toISOString(),
        }),
      },
    );
    assertResponse(stepResponse, `Device enrollment ${step}`);
  }
  const intakeEndpoint = p256FixtureKey();
  const developerEndpoint = p256FixtureKey();
  const finalizeResponse = await fetch(
    `${base}/api/device-enrollment/${begin.enrollmentTransactionId}/finalize`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${setup.setupToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        endpointKeys: {
          intake: intakeEndpoint.publicKey,
          developer: developerEndpoint.publicKey,
        },
        endpointHealth: {
          intake: {
            healthy: true,
            installedVersion: "0.1.0-ui-test",
            capabilities: [
              { id: "agent.status", version: 1 },
              { id: "monitor.configuration", version: 1 },
              { id: "monitor.discovery", version: 1 },
              { id: "monitor.source.pm2", version: 1 },
              { id: "monitor.source.flat-file", version: 1 },
              { id: "monitor.source.app-insights", version: 1 },
            ],
            supportedContractVersions: [CONTRACT_VERSION],
          },
          developer: {
            healthy: true,
            installedVersion: "0.1.0-ui-test",
            capabilities: [
              { id: "developer.status", version: 1 },
              { id: "developer.investigation", version: 1 },
              { id: "engine.codex", version: 1 },
              { id: "engine.claude-code", version: 1 },
              { id: "provider.github", version: 1 },
              { id: "tracker.github", version: 1 },
            ],
            supportedContractVersions: [CONTRACT_VERSION],
          },
        },
        bindingNonce: setup.finalizeNonce,
        bindingSignature: p256FixtureSignature(
          binding.privateKey,
          deviceEnrollmentFinalizationPayload(
            begin.enrollmentTransactionId,
            setup.finalizeNonce,
          ),
        ),
      }),
    },
  );
  assertResponse(finalizeResponse, "Device enrollment finalization");
  const finalized = await finalizeResponse.json() as {
    device: { deviceId: string };
    endpoints: Array<{ endpointId: string; role: "intake" | "developer" }>;
  };
  const intakeEndpointId = finalized.endpoints.find(
    (candidate) => candidate.role === "intake",
  )?.endpointId;
  const developerEndpointId = finalized.endpoints.find(
    (candidate) => candidate.role === "developer",
  )?.endpointId;
  if (!intakeEndpointId || !developerEndpointId) {
    throw new Error("Device fixture did not create both endpoint roles.");
  }
  const accessToken = await mintP256FixtureAccessToken(
    base,
    intakeEndpointId,
    intakeEndpoint.privateKey,
  );
  const observedAt = new Date().toISOString();
  const releaseObservation = await fetch(`${base}/api/agent/observed-state`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "x-faultline-contract-version": String(CONTRACT_VERSION),
      "x-faultline-agent-transport-version": String(AGENT_TRANSPORT_VERSION),
    },
    body: JSON.stringify({
      organizationId: DEFAULT_ORGANIZATION_ID,
      agentId: intakeEndpointId,
      observedAt,
      activeCommands: [],
      deviceUpdate: {
        desiredVersion: "0.2.0-ui-test",
        currentVersion: "0.1.0-ui-test",
        previousVersion: "0.0.9-ui-test",
        manifestSha256: "b".repeat(64),
        rolloutRing: "canary",
        state: "rolled_back",
        componentHealth: {
          "local-manager": "healthy",
          "intake-agent": "unhealthy",
        },
        requestedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        startedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        completedAt: observedAt,
        failureDetail: "The Intake health check did not report ready.",
        rollbackDetail: "Restored 0.1.0-ui-test and verified the local manager.",
      },
    }),
  });
  assertResponse(releaseObservation, "Device release rollback observation");
  return {
    deviceId: finalized.device.deviceId,
    developerEndpointId,
    developerPrivateKey: developerEndpoint.privateKey,
  };
}

function p256FixtureKey() {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    privateKey: pair.privateKey,
    publicKey: {
      algorithm: "ES256" as const,
      publicJwk: pair.publicKey.export({ format: "jwk" }),
    },
  };
}

function p256FixtureSignature(privateKey: KeyObject, payload: string): string {
  return sign("sha256", Buffer.from(payload, "utf8"), privateKey)
    .toString("base64url");
}

async function mintP256FixtureAccessToken(
  base: string,
  agentId: string,
  privateKey: KeyObject,
): Promise<string> {
  const timestamp = new Date().toISOString();
  const nonce = `ui-device-release-${randomUUID()}`;
  const response = await fetch(`${base}/api/agent-tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId,
      transportVersion: AGENT_TRANSPORT_VERSION,
      timestamp,
      nonce,
      algorithm: "ES256",
      signature: p256FixtureSignature(
        privateKey,
        agentTokenProof(agentId, timestamp, nonce),
      ),
    }),
  });
  assertResponse(response, "Device endpoint access token");
  return ((await response.json()) as { accessToken: string }).accessToken;
}

function assertResponse(response: Response, operation: string): void {
  if (!response.ok) {
    throw new Error(`${operation} failed with HTTP ${response.status}.`);
  }
}
