import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  CONTRACT_VERSION,
  LocalDeviceStatusProjectionSchema,
  LocalDiagnosticResultSchema,
} from "@faultline/contracts";

const host = "127.0.0.1";
const port = 9684;
const dist = resolve("apps/desktop/dist");
const status = LocalDeviceStatusProjectionSchema.parse({
  schemaVersion: CONTRACT_VERSION,
  deviceId: "dvc_ui-harness",
  hostname: "studio-workstation",
  friendlyName: "Studio workstation",
  platform: { os: "windows", architecture: "x64", version: "11" },
  enrollmentState: "active",
  assuranceLevel: "hardware_bound",
  assuranceProvider: "windows_tpm",
  managerVersion: "0.1.0",
  desiredVersion: "0.1.1",
  updateState: "pending",
  updateHistory: [
    {
      fromVersion: "0.0.9",
      toVersion: "0.1.0",
      state: "healthy",
      completedAt: "2026-07-23T20:00:00.000Z",
      detail: "Canary health checks passed.",
    },
    {
      fromVersion: "0.0.8",
      toVersion: "0.0.9",
      state: "rolled_back",
      completedAt: "2026-07-22T18:00:00.000Z",
      detail: "Intake health check failed; restored 0.0.8.",
    },
  ],
  endpoints: [
    {
      role: "developer",
      installed: true,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "0.1.0",
      owningUserLabel: "MATTH\\matth",
      connectionState: "online",
      capabilitySummary: [
        { id: "codex", state: "ready", detail: "Local Codex login detected." },
        { id: "github", state: "ready", detail: "GitHub CLI authenticated." },
      ],
    },
    {
      role: "intake",
      installed: true,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "0.1.0",
      connectionState: "online",
      capabilitySummary: [
        { id: "pm2", state: "ready", detail: "Three configured processes." },
        { id: "app-insights", state: "not_configured" },
      ],
    },
  ],
  brokerOrigin: "https://faultline.example.com/",
  brokerConnection: "online",
  updatedAt: new Date().toISOString(),
});
const diagnostics = [
  {
    id: "device-identity",
    state: "pass",
    summary: "Hardware-backed Device identity is available.",
    detail: "Windows TPM key is non-exportable.",
    repairable: false,
  },
  {
    id: "broker",
    state: "pass",
    summary: "Broker is reachable with operating-system TLS validation.",
    repairable: false,
  },
  {
    id: "service-developer",
    state: "warning",
    summary: "Developer account usage data is temporarily unavailable.",
    detail: "Investigations are unaffected.",
    repairable: false,
  },
].map((value) => LocalDiagnosticResultSchema.parse(value));
const notInstalled = {
  installed: false,
  hostname: "studio-workstation",
  platform: "win32",
  managerVersion: "0.1.0",
  hubOrigin: "https://faultline.example.com/",
};

function fixtureScript(state: string): string {
  const enrollment = enrollmentFixture(state);
  return `
let fixtureInstalled = ${JSON.stringify(state === "installed")};
const requiresAcknowledgement = ${JSON.stringify(state === "reduced")};
let fixtureEnrollment = ${JSON.stringify(enrollment)};
const installedStatus = {
  installed: true,
  status: ${JSON.stringify(status)},
  actions: {
    enabled: true,
    repairRoles: ["developer", "intake"],
    addRoles: [],
    removableRoles: ["developer", "intake"],
    canRemoveDevice: true,
    canReconcileUpdate: true
  }
};
const notInstalledStatus = ${JSON.stringify(notInstalled)};
window.faultlineDesktop = {
  platform: "win32",
  versions: { chrome: "fixture", electron: "fixture" },
  status: async () => fixtureInstalled ? installedStatus : notInstalledStatus,
  logs: async (component) => [{
    component: component || "developer",
    file: (component || "developer") + ".log",
    content: "2026-07-23T20:00:00Z ready\\n2026-07-23T20:00:04Z broker session established\\n",
    truncated: false
  }],
  doctor: async () => fixtureInstalled ? ${JSON.stringify(diagnostics)} : [{
    id: "installation-state",
    state: "fail",
    summary: "Faultline has not completed enrollment on this machine.",
    detail: "Enroll this Device before running installed-service diagnostics.",
    repairable: true
  }],
  notifications: async () => fixtureInstalled ? [{
    id: "update-rolled-back",
    category: "update",
    severity: "warning",
    title: "Faultline update rolled back",
    body: "The prior signed Device release was restored after a failed health check.",
    observedAt: "2026-07-24T11:45:00.000Z"
  }] : [],
  createSupportBundle: async () => {
    if (!fixtureInstalled) {
      throw new Error("A completed Device installation is required for a support bundle.");
    }
    document.documentElement.dataset.supportBundleCreated = "true";
    return {
      bundleId: "support_ui",
      createdAt: "2026-07-24T12:00:00.000Z",
      file: "faultline-support-ui.json",
      size: 18432,
      sha256: "a".repeat(64)
    };
  },
  enrollment: async () => fixtureEnrollment,
  startEnrollment: async (input) => {
    if (requiresAcknowledgement && !input.reducedAssuranceAcknowledged) {
      throw new Error("Reduced-assurance device identity requires explicit acknowledgment.");
    }
    fixtureInstalled = true;
    document.documentElement.dataset.enrollmentSubmitted = "true";
    return {
      phase: "active",
      deviceId: "dvc_ui-harness",
      roles: ["developer", "intake"],
      message: "Device enrollment completed with developer + intake endpoints."
    };
  },
  resumeEnrollment: async () => {
    fixtureInstalled = true;
    document.documentElement.dataset.enrollmentResumed = "true";
    return {
      phase: "active",
      deviceId: "dvc_ui-harness",
      roles: ["developer", "intake"],
      message: "Device enrollment completed with developer + intake endpoints."
    };
  },
  cancelEnrollment: async () => {
    fixtureEnrollment = { ...fixtureEnrollment, phase: "ready" };
    document.documentElement.dataset.enrollmentCancelled = "true";
    return {
      phase: "cancelled",
      roles: [],
      message: "The pending enrollment was cancelled and staged components were removed."
    };
  },
  repair: async (input) => {
    document.documentElement.dataset.repairedRoles = input.roles.join(",");
    return {
      operation: "repair",
      message: "Repair rep_ui restored and verified developer and intake.",
      status: installedStatus.status,
      repair: {
        operationId: "rep_ui",
        roles: input.roles,
        resumed: false
      }
    };
  },
  reconcileUpdate: async () => {
    document.documentElement.dataset.updateReconciled = "true";
    return {
      operation: "update",
      message: "Faultline is reconciling broker-selected release 0.1.1.",
      status: installedStatus.status
    };
  },
  remove: async (input) => {
    if (!input.allowOffline) {
      throw new Error(
        "The Hub could not authorize removal. Nothing was removed locally. Confirm offline removal to continue."
      );
    }
    document.documentElement.dataset.offlineRemoval = JSON.stringify(input);
    return {
      operation: "remove",
      message: "Local cleanup started without Hub revocation.",
      removal: {
        brokerNotified: false,
        localCleanupStarted: true,
        detail: "Local cleanup started without Hub revocation."
      }
    };
  },
  openHub: async () => { document.documentElement.dataset.hubOpened = "true"; }
};
`;
}

function enrollmentFixture(state: string) {
  if (state === "unavailable") {
    return {
      available: false,
      phase: "unavailable",
      detail: "Use a signed Faultline installer to enroll this machine.",
    };
  }
  const reduced = state === "reduced";
  return {
    available: true,
    phase: ["resumable", "finalized"].includes(state) ? "resumable" : "ready",
    cancellable: state !== "finalized",
    release: {
      version: "0.1.0",
      platform: "windows",
      architecture: "x64",
    },
    capability: {
      available: true,
      assuranceLevel: reduced ? "reduced" : "hardware_bound",
      provider: reduced ? "windows_dpapi" : "windows_tpm",
      hardwareBacked: !reduced,
      detail: reduced
        ? "Hardware-backed identity is unavailable; protected software storage will be used."
        : "Windows TPM identity is available and non-exportable.",
    },
  };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${host}:${port}`);
  try {
    if (url.pathname === "/") {
      const state = url.searchParams.get("state") ?? "installed";
      const html = await readFile(resolve(dist, "index.html"), "utf8");
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html.replace(
        '<script src="./renderer.js" type="module"></script>',
        `<script src="./fixture.js?state=${encodeURIComponent(state)}"></script><script src="./renderer.js" type="module"></script>`,
      ));
      return;
    }
    if (url.pathname === "/fixture.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(fixtureScript(url.searchParams.get("state") ?? "installed"));
      return;
    }
    const assets = new Map([
      ["/renderer.js", ["renderer.js", "text/javascript; charset=utf-8"]],
      ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
      ["/responsive.css", ["responsive.css", "text/css; charset=utf-8"]],
    ]);
    const asset = assets.get(url.pathname);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": asset[1]! });
    response.end(await readFile(resolve(dist, asset[0]!), "utf8"));
  } catch {
    response.writeHead(500).end("Desktop UI harness failed.");
  }
});

server.listen(port, host, () => {
  process.stdout.write(`Faultline desktop UI harness: http://${host}:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
