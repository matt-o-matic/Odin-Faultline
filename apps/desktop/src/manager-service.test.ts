import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalDeviceStatusProjection } from "@faultline/contracts";
import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import {
  LocalStatusRepository,
  type LocalMaintenanceExecutor,
} from "@faultline/local-manager";
import {
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "@faultline/device-lifecycle";
import {
  connectionStateFromHealth,
  DesktopLocalManager,
  endpointStatusFromHealth,
  platformCryptoFilename,
} from "./manager-service.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("DesktopLocalManager", () => {
  it("selects the managed Windows ARM64 hardware-identity helper", () => {
    expect(platformCryptoFilename("win32", "arm64"))
      .toBe("faultline-platform-crypto.win32-arm64.exe");
    expect(platformCryptoFilename("win32", "x64"))
      .toBe("faultline-platform-crypto.win32-x64.node");
  });

  it("returns an honest not-enrolled state without manufacturing a Device", async () => {
    const paths = await temporaryPaths();
    const manager = new DesktopLocalManager("1.2.3", paths, "desktop-fixture");

    await expect(manager.status()).resolves.toEqual({
      installed: false,
      appVersion: "1.2.3",
      hostname: "desktop-fixture",
      platform: process.platform,
      hubOrigin: "http://127.0.0.1:9680/",
    });
    await expect(manager.doctor()).resolves.toEqual([
      expect.objectContaining({
        id: "installation-state",
        state: "fail",
        repairable: true,
      }),
    ]);
  });

  it("uses the installer's configured Hub before enrollment", async () => {
    vi.stubGlobal("__FAULTLINE_BROKER_ORIGIN__", "https://hub.example.test");
    try {
      const manager = new DesktopLocalManager("1.2.3", await temporaryPaths());
      await expect(manager.status()).resolves.toMatchObject({ hubOrigin: "https://hub.example.test/" });
      await expect(manager.hubOrigin()).resolves.toBe("https://hub.example.test/");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads only validated status and redacted managed logs", async () => {
    const paths = await temporaryPaths();
    const status = testStatus();
    await new LocalStatusRepository(join(paths.user.data, "status.json")).write(status);
    const developerRoot = join(paths.user.data, "developer");
    await mkdir(developerRoot, { recursive: true });
    await writeFile(
      join(developerRoot, "developer.log"),
      "Developer ready\nAuthorization: Bearer secret-access-token-value\n",
      "utf8",
    );
    const intakeRoot = join(paths.machine.data, "intake");
    await mkdir(intakeRoot, { recursive: true });
    await writeFile(
      join(intakeRoot, "intake.log"),
      "Azure Monitor query failed (SEM0100)\n",
      "utf8",
    );
    const manager = new DesktopLocalManager("1.2.3", paths, "desktop-fixture");

    await expect(manager.status()).resolves.toEqual({
      installed: true,
      appVersion: "1.2.3",
      status,
      actions: {
        enabled: false,
        repairRoles: [],
        addRoles: ["developer", "intake"],
        removableRoles: [],
        canRemoveDevice: false,
        canReconcileUpdate: false,
        unavailableDetail:
          "Lifecycle actions require a signed Faultline Device package.",
      },
    });
    await expect(manager.hubOrigin()).resolves.toBe(status.brokerOrigin);
    const logs = await manager.logs("developer");
    expect(logs).toHaveLength(1);
    expect(logs[0]?.content).toContain("[redacted]");
    expect(logs[0]?.content).not.toContain("secret-access-token-value");
    await expect(manager.logs("intake")).resolves.toEqual([
      expect.objectContaining({
        component: "intake",
        file: "intake.log",
        content: expect.stringContaining("SEM0100"),
      }),
    ]);
  });

  it("projects the live Developer fabric connection instead of the installer snapshot", async () => {
    const paths = await temporaryPaths();
    const status = {
      ...testStatus(),
      brokerConnection: "connecting" as const,
      endpoints: [{
        role: "developer" as const,
        installed: true,
        lifecycleState: "active" as const,
        healthState: "healthy" as const,
        readinessState: "ready" as const,
        installedVersion: "1.2.3",
        connectionState: "connecting" as const,
        capabilitySummary: [],
      }],
    };
    await new LocalStatusRepository(join(paths.user.data, "status.json"))
      .write(status);
    const developerRoot = join(paths.user.data, "developer");
    await mkdir(join(developerRoot, "data"), { recursive: true });
    await writeFile(
      join(developerRoot, "data", "internal-token"),
      "local-control-token",
      "utf8",
    );
    const record: DeviceInstallationRecord = {
      schemaVersion: 1,
      deviceId: status.deviceId!,
      releaseVersion: "1.2.3",
      brokerOrigin: status.brokerOrigin,
      deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
      statusPath: join(paths.user.data, "status.json"),
      paths,
      lifecycleExecutable: join(paths.user.data, "lifecycle.js"),
      endpoints: [{
        endpointId: "dev_desktop-test",
        role: "developer",
        identityPath: join(developerRoot, "identity.json"),
        platformCryptoRoot: join(developerRoot, "platform-crypto"),
        serviceStatePath: join(developerRoot, "service-state.json"),
        installRoot: paths.user.developerInstall,
      }],
      worktrees: [],
      updatedAt: new Date().toISOString(),
    };
    await writeInstallationRecords(paths, record, ["user"]);
    let authorization = "";
    const manager = new DesktopLocalManager(
      "1.2.3",
      paths,
      "desktop-fixture",
      undefined,
      undefined,
      async (_input, init) => {
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        return new Response(JSON.stringify({
          service: "developer-agent",
          fabric: {
            enabled: true,
            setupOnly: false,
            agent: { id: "dev_desktop-test" },
            connection: { state: "connected" },
          },
        }));
      },
    );

    await expect(manager.status()).resolves.toMatchObject({
      status: {
        brokerConnection: "online",
        endpoints: [{ connectionState: "online" }],
      },
    });
    expect(authorization).toBe("Bearer local-control-token");
  });

  it("maps explicit fabric failures and transitional connection states honestly", () => {
    expect(connectionStateFromHealth({
      service: "developer-agent",
      fabric: {
        enabled: true,
        setupOnly: false,
        connection: { state: "reconnecting" },
      },
    }, "online")).toBe("connecting");
    expect(connectionStateFromHealth({
      service: "developer-agent",
      fabric: {
        enabled: true,
        setupOnly: false,
        failure: "Observed-state delivery failed.",
      },
    }, "online")).toBe("degraded");
  });

  it("projects live Intake failures, readiness, version, and capabilities", () => {
    const fallback = {
      role: "intake" as const,
      installed: true,
      lifecycleState: "active" as const,
      healthState: "healthy" as const,
      readinessState: "ready" as const,
      installedVersion: "1.2.2",
      connectionState: "connecting" as const,
      capabilitySummary: [],
    };
    expect(endpointStatusFromHealth({
      service: "monitor-agent",
      status: "degraded",
      version: "1.2.3",
      capabilities: [
        { id: "agent.status", version: 1 },
        { id: "monitor.source.app-insights", version: 1 },
      ],
      fabric: {
        enabled: true,
        setupOnly: false,
        agent: { id: "mon_desktop-test" },
        connection: { state: "connected" },
      },
    }, fallback)).toEqual({
      ...fallback,
      healthState: "degraded",
      readinessState: "not_ready",
      installedVersion: "1.2.3",
      connectionState: "online",
      capabilitySummary: [
        { id: "agent.status", state: "unavailable" },
        {
          id: "monitor.source.app-insights",
          state: "unavailable",
        },
      ],
    });
  });

  it("promotes a stale setup projection when live Intake is online", () => {
    const projected = endpointStatusFromHealth({
      service: "monitor-agent",
      status: "online",
      version: "1.2.3",
      capabilities: [{ id: "agent.status", version: 1 }],
      fabric: {
        enabled: true,
        setupOnly: false,
        agent: { id: "mon_desktop-test" },
        connection: { state: "connected" },
      },
    }, {
      role: "intake",
      installed: true,
      lifecycleState: "setup",
      healthState: "healthy",
      readinessState: "not_ready",
      installedVersion: "1.2.2",
      connectionState: "connecting",
      capabilitySummary: [],
    });

    expect(projected).toMatchObject({
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "1.2.3",
      connectionState: "online",
    });
  });

  it("exposes only installed-role fixed lifecycle actions", async () => {
    const paths = await temporaryPaths();
    const status = {
      ...testStatus(),
      endpoints: [{
        role: "developer" as const,
        installed: true,
        lifecycleState: "active" as const,
        healthState: "healthy" as const,
        readinessState: "ready" as const,
        installedVersion: "1.2.3",
        connectionState: "online" as const,
        capabilitySummary: [],
      }],
    };
    await new LocalStatusRepository(join(paths.user.data, "status.json"))
      .write(status);
    const executor: LocalMaintenanceExecutor = {
      repair: vi.fn(async (roles = ["developer"]) => ({
        operationId: "rep_desktop",
        roles: [...roles],
        resumed: false,
      })),
      reconcileUpdate: vi.fn(async () => undefined),
      remove: vi.fn(async () => ({
        brokerNotified: true,
        localCleanupStarted: false,
        detail: "Hub accepted removal.",
      })),
    };
    const manager = new DesktopLocalManager(
      "1.2.3",
      paths,
      "desktop-fixture",
      undefined,
      executor,
    );

    await expect(manager.status()).resolves.toMatchObject({
      actions: {
        enabled: true,
        repairRoles: ["developer"],
        addRoles: ["intake"],
        removableRoles: ["developer"],
        canRemoveDevice: true,
        canReconcileUpdate: true,
      },
    });
    await manager.repair({ roles: ["developer"] });
    await manager.reconcileUpdate();
    await manager.remove({
      endpointRole: "developer",
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: false,
    });
    expect(executor.repair).toHaveBeenCalledWith(["developer"]);
    expect(executor.reconcileUpdate).toHaveBeenCalledOnce();
    expect(executor.remove).toHaveBeenCalledWith({
      endpointRole: "developer",
      removeWorktrees: false,
      removeMetadata: true,
      allowOffline: false,
    });
  });
});

async function temporaryPaths(): Promise<FaultlinePlatformPaths> {
  const root = await mkdtemp(join(tmpdir(), "faultline-desktop-manager-"));
  temporaryDirectories.push(root);
  const paths = faultlinePlatformPaths({
    platform: "macos",
    home: join(root, "home"),
  });
  const machineRoot = join(root, "machine");
  return {
    ...paths,
    supervision: {
      ...paths.supervision,
      intakeRegistrationRoot: join(machineRoot, "LaunchDaemons"),
    },
    machine: {
      install: join(machineRoot, "install"),
      config: join(machineRoot, "config"),
      data: join(machineRoot, "data"),
      logs: join(machineRoot, "logs"),
      runtime: join(machineRoot, "runtime"),
    },
  };
}

function testStatus(): LocalDeviceStatusProjection {
  return {
    schemaVersion: 1,
    deviceId: "dvc_desktop-test",
    hostname: "desktop-fixture",
    friendlyName: "Desktop fixture",
    platform: { os: "windows", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "hardware_bound",
    assuranceProvider: "windows_tpm",
    managerVersion: "1.2.3",
    updateState: "healthy",
    endpoints: [],
    brokerOrigin: "https://faultline.test/",
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
  };
}
