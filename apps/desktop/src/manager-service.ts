import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import type {
  LocalDeviceStatusProjection,
  LocalDiagnosticResult,
  LocalEndpointStatus,
} from "@faultline/contracts";
import {
  BoundedLogReader,
  EndpointSupervisorProbe,
  LocalDoctor,
  LocalMaintenanceController,
  LocalNotificationEvaluator,
  LocalNotificationRepository,
  LocalStatusRepository,
  LocalSupportBundleGenerator,
  type LocalMaintenanceExecutor,
  type ManagedPathProbe,
  type LocalNotificationEvent,
  type LocalRemovalRequest,
  type LocalRepairRequest,
  type ServiceHealthProbe,
} from "@faultline/local-manager";
import { createPlatformCrypto } from "@faultline/platform-crypto";
import {
  assertPathContained,
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import type {
  DesktopLogComponent,
  DesktopMaintenanceActions,
  DesktopStatus,
} from "./types.js";
import { DesktopEnrollmentController } from "./enrollment-controller.js";
import {
  healthUrl,
  installationRecordPath,
  readInstallationRecord,
  type DeviceInstallationRecord,
} from "@faultline/device-lifecycle";
import { DesktopLifecycleSupportEvidence } from "./support-evidence.js";
import { embeddedBrokerOrigin } from "./enrollment-config.js";

export class DesktopLocalManager {
  private readonly statusRepository: LocalStatusRepository;
  private readonly logReader: BoundedLogReader;
  private readonly notificationRepository: LocalNotificationRepository;
  private readonly notificationEvaluator = new LocalNotificationEvaluator();
  private readonly maintenance?: LocalMaintenanceController;

  constructor(
    private readonly managerVersion: string,
    private readonly paths: FaultlinePlatformPaths = faultlinePlatformPaths(),
    private readonly host = hostname(),
    private readonly enrollmentController = new DesktopEnrollmentController(),
    maintenanceExecutor?: LocalMaintenanceExecutor,
    private readonly fetcher: typeof fetch =
      globalThis.fetch.bind(globalThis),
  ) {
    this.statusRepository = new LocalStatusRepository(
      assertPathContained(
        resolve(paths.user.data, "status.json"),
        paths.user.data,
      ),
    );
    this.logReader = new BoundedLogReader([
      managedLog("manager", paths.user.logs),
      ...managedAgentLogs(
        "developer",
        resolve(paths.user.data, "developer"),
      ),
      managedLog("developer", paths.user.logs),
      managedLog("updater", paths.user.logs),
      managedLog("installer", paths.user.logs),
      ...managedAgentLogs("intake", resolve(paths.machine.data, "intake")),
      managedLog("intake", paths.machine.logs),
    ]);
    this.notificationRepository = new LocalNotificationRepository(
      assertPathContained(
        resolve(paths.user.data, "notifications.json"),
        paths.user.data,
      ),
    );
    this.maintenance = maintenanceExecutor
      ? new LocalMaintenanceController(
          this.statusRepository,
          maintenanceExecutor,
        )
      : undefined;
  }

  async status(): Promise<DesktopStatus> {
    const stored = await this.statusRepository.read();
    const status = stored
      ? await this.liveStatus(stored)
      : undefined;
    return status
      ? {
          installed: true,
          appVersion: this.managerVersion,
          status,
          actions: this.maintenanceActions(status),
        }
      : {
          installed: false,
          appVersion: this.managerVersion,
          hostname: this.host,
          platform: process.platform,
          hubOrigin: embeddedBrokerOrigin(),
        };
  }

  logs(component?: DesktopLogComponent) {
    return this.logReader.read(component);
  }

  async doctor(): Promise<LocalDiagnosticResult[]> {
    const status = await this.statusRepository.read();
    if (!status) {
      return [{
        id: "installation-state",
        state: "fail",
        summary: "Faultline has not completed enrollment on this machine.",
        detail: "Download the installer from the Hub and enter a valid 24-hour pairing key.",
        repairable: true,
      }];
    }
    return (await this.doctorFor(status)).run();
  }

  async hubOrigin(): Promise<string> {
    return (await this.statusRepository.read())?.brokerOrigin ?? embeddedBrokerOrigin();
  }

  enrollment() {
    return this.enrollmentController.state();
  }

  startEnrollment(input: Parameters<DesktopEnrollmentController["start"]>[0]) {
    return this.enrollmentController.start(input);
  }

  resumeEnrollment() {
    return this.enrollmentController.resume();
  }

  cancelEnrollment() {
    return this.enrollmentController.cancel();
  }

  repair(input: LocalRepairRequest) {
    return this.requiredMaintenance().repair(input);
  }

  reconcileUpdate() {
    return this.requiredMaintenance().reconcileUpdate();
  }

  hardwareUpgrade() {
    return this.requiredMaintenance().hardwareUpgrade();
  }

  hardwareUpgradeStatus() {
    return this.requiredMaintenance().hardwareUpgradeStatus();
  }

  remove(input: LocalRemovalRequest) {
    return this.requiredMaintenance().remove(input);
  }

  async supportBundle() {
    const status = await this.statusRepository.read();
    if (!status) {
      throw new Error(
        "A completed Device installation is required for a support bundle.",
      );
    }
    return new LocalSupportBundleGenerator({
      outputRoot: assertPathContained(
        resolve(this.paths.user.data, "support"),
        this.paths.user.data,
      ),
      ownedRoot: this.paths.user.data,
      statusRepository: this.statusRepository,
      doctor: await this.doctorFor(status),
      logReader: this.logReader,
      lifecycleEvidence: new DesktopLifecycleSupportEvidence(
        this.paths,
        this.statusRepository.path,
      ),
    }).create();
  }

  async notificationCycle(): Promise<{
    newEvents: LocalNotificationEvent[];
    history: LocalNotificationEvent[];
  }> {
    const status = await this.statusRepository.read();
    if (!status) return this.notificationRepository.update([]);
    const diagnostics = await (await this.doctorFor(status)).run();
    return this.notificationRepository.update(
      this.notificationEvaluator.evaluate(status, diagnostics),
    );
  }

  notificationHistory() {
    return this.notificationRepository.history();
  }

  recordOperationFailure(
    operation: "enrollment" | "repair",
  ): Promise<LocalNotificationEvent> {
    return this.notificationRepository.append({
      id: `${operation}-failed`,
      category: "local-decision",
      severity: "error",
      title: `Faultline ${operation} failed`,
      body: operation === "enrollment"
        ? "Return to the local manager to retry setup or inspect the safe failure detail."
        : "Open Diagnostics for live service checks and a safe repair next step.",
      observedAt: new Date().toISOString(),
    });
  }

  private async liveStatus(
    status: LocalDeviceStatusProjection,
  ): Promise<LocalDeviceStatusProjection> {
    const record = await this.installationRecord(status);
    if (!record) return status;
    const endpoints = await Promise.all(status.endpoints.map(
      (endpoint) => this.liveEndpointStatus(endpoint, record),
    ));
    return {
      ...status,
      endpoints,
      brokerConnection: brokerConnectionState(
        endpoints,
        status.brokerConnection,
      ),
    };
  }

  private async liveEndpointStatus(
    endpoint: LocalEndpointStatus,
    record: DeviceInstallationRecord,
  ): Promise<LocalEndpointStatus> {
    const installed = record.endpoints.find(
      (candidate) => candidate.role === endpoint.role,
    );
    if (!installed) return endpoint;
    try {
      const projectRoot = resolve(dirname(installed.identityPath));
      const token = (await readFile(
        assertPathContained(
          resolve(projectRoot, "data", "internal-token"),
          projectRoot,
        ),
        "utf8",
      )).trim();
      if (!token) return endpoint;
      const response = await this.fetcher(healthUrl(endpoint.role), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) return endpoint;
      return endpointStatusFromHealth(await response.json(), endpoint);
    } catch {
      return endpoint;
    }
  }

  private requiredMaintenance(): LocalMaintenanceController {
    if (!this.maintenance) {
      throw new Error(
        "Lifecycle actions require a signed Faultline Device package.",
      );
    }
    return this.maintenance;
  }

  private maintenanceActions(
    status: LocalDeviceStatusProjection,
  ): DesktopMaintenanceActions {
    const roles = status.endpoints
      .filter((endpoint) => endpoint.installed)
      .map((endpoint) => endpoint.role);
    const enabled = Boolean(this.maintenance)
      && status.enrollmentState === "active";
    return {
      enabled,
      repairRoles: enabled ? roles : [],
      addRoles: status.enrollmentState === "active"
        ? (["developer", "intake"] as const).filter((role) =>
            !roles.includes(role))
        : [],
      removableRoles: enabled ? roles : [],
      canRemoveDevice: enabled && roles.length > 0,
      canReconcileUpdate: enabled,
      ...(enabled && status.platform.os === "macos"
        && this.maintenance?.supportsHardwareUpgrade
        ? { canUpgradeHardware: true }
        : {}),
      ...(!enabled
        ? {
            unavailableDetail: this.maintenance
              ? "Lifecycle actions require an active enrolled Device."
              : "Lifecycle actions require a signed Faultline Device package.",
          }
        : {}),
    };
  }

  private async doctorFor(
    status: LocalDeviceStatusProjection,
  ): Promise<LocalDoctor> {
    const crypto = await createPlatformCrypto({
      dataRoot: assertPathContained(
        resolve(this.paths.user.data, "device", "platform-crypto"),
        this.paths.user.data,
      ),
      nativeBindingPath: this.nativeBindingPath(status),
    });
    const record = await this.installationRecord(status);
    return new LocalDoctor({
      brokerOrigin: status.brokerOrigin,
      requiredPaths: this.requiredPaths(record),
      services: this.serviceProbes(status, record),
      capabilities: status.endpoints.flatMap((endpoint) =>
        endpoint.capabilitySummary.map((capability) => ({
          ...capability,
          id: `${endpoint.role}-${capability.id}`,
        }))),
      crypto,
    });
  }

  private async installationRecord(
    status: LocalDeviceStatusProjection,
  ): Promise<DeviceInstallationRecord | undefined> {
    try {
      const record = await readInstallationRecord(
        installationRecordPath(this.paths, "user"),
      );
      return record.deviceId === status.deviceId ? record : undefined;
    } catch {
      return undefined;
    }
  }

  private serviceProbes(
    status: LocalDeviceStatusProjection,
    record: DeviceInstallationRecord | undefined,
  ): ServiceHealthProbe[] {
    return status.endpoints
      .filter((endpoint) => endpoint.installed)
      .map((endpoint) => {
        const installed = record?.endpoints.find(
          (candidate) => candidate.role === endpoint.role,
        );
        return installed
          ? new EndpointSupervisorProbe({
              role: endpoint.role,
              platform: this.paths.platform,
              developerUserId: installed.owningUserId,
            })
          : {
              id: endpoint.role,
              probe: async () => {
                throw new Error(
                  "Installed service registration is unavailable.",
                );
              },
            };
      });
  }

  private requiredPaths(
    record: DeviceInstallationRecord | undefined,
  ): ManagedPathProbe[] {
    const paths: ManagedPathProbe[] = [
      {
        id: "user-config",
        path: this.paths.user.config,
        access: "read-write",
      },
      {
        id: "user-data",
        path: this.paths.user.data,
        access: "read-write",
      },
      {
        id: "user-logs",
        path: this.paths.user.logs,
        access: "read-write",
      },
    ];
    for (const endpoint of record?.endpoints ?? []) {
      paths.push({
        id: `${endpoint.role}-install`,
        path: endpoint.installRoot,
        access: "read",
      });
    }
    return paths;
  }

  private nativeBindingPath(status: LocalDeviceStatusProjection): string {
    const releaseRoot = assertPathContained(
      resolve(
        this.paths.user.developerInstall,
        "releases",
        status.managerVersion,
      ),
      this.paths.user.developerInstall,
    );
    const filename = platformCryptoFilename(process.platform, process.arch);
    return assertPathContained(resolve(releaseRoot, "native", filename), releaseRoot);
  }
}

export function connectionStateFromHealth(
  input: unknown,
  fallback: LocalEndpointStatus["connectionState"],
): LocalEndpointStatus["connectionState"] {
  if (!input || typeof input !== "object") return fallback;
  const health = input as Record<string, unknown>;
  if (!["developer-agent", "monitor-agent"].includes(String(health.service))
    || !health.fabric
    || typeof health.fabric !== "object") {
    return fallback;
  }
  const fabric = health.fabric as Record<string, unknown>;
  if (typeof fabric.failure === "string" && fabric.failure.trim()) {
    return "degraded";
  }
  const connection = fabric.connection
    && typeof fabric.connection === "object"
    ? fabric.connection as Record<string, unknown>
    : undefined;
  switch (connection?.state) {
    case "connected":
    case "fallback":
      return "online";
    case "authenticating":
    case "reconciling":
    case "connecting":
    case "reconnecting":
      return "connecting";
    case "disconnected":
    case "stopped":
      return "offline";
  }
  return fabric.enabled === true
    && fabric.setupOnly === false
    && Boolean(fabric.agent)
    ? "online"
    : fallback;
}

export function endpointStatusFromHealth(
  input: unknown,
  fallback: LocalEndpointStatus,
): LocalEndpointStatus {
  if (!input || typeof input !== "object") return fallback;
  const health = input as Record<string, unknown>;
  const expectedService = fallback.role === "developer"
    ? "developer-agent"
    : "monitor-agent";
  if (health.service !== expectedService) return fallback;
  const status = typeof health.status === "string" ? health.status : "";
  const capabilityState: LocalEndpointStatus["capabilitySummary"][number]["state"] =
    status === "online"
    ? "ready"
    : ["setup-only", "waiting-configuration"].includes(status)
      ? "not_configured"
      : "unavailable";
  const capabilities: LocalEndpointStatus["capabilitySummary"] =
    Array.isArray(health.capabilities)
    ? health.capabilities.flatMap((candidate) => {
        if (
          !candidate
          || typeof candidate !== "object"
          || typeof (candidate as Record<string, unknown>).id !== "string"
        ) {
          return [];
        }
        const id = String((candidate as Record<string, unknown>).id)
          .trim()
          .slice(0, 160);
        return id ? [{ id, state: capabilityState }] : [];
      })
    : fallback.capabilitySummary;
  return {
    ...fallback,
    lifecycleState: status === "online"
      ? "active"
      : status === "setup-only"
        ? "setup"
        : fallback.lifecycleState,
    healthState: ["online", "setup-only", "waiting-configuration"].includes(
      status,
    )
      ? "healthy"
      : ["attention", "degraded"].includes(status)
        ? "degraded"
        : fallback.healthState,
    readinessState: status === "online" ? "ready" : "not_ready",
    installedVersion: typeof health.version === "string"
      ? health.version.trim().slice(0, 120) || fallback.installedVersion
      : fallback.installedVersion,
    connectionState: connectionStateFromHealth(
      health,
      fallback.connectionState,
    ),
    capabilitySummary: capabilities,
  };
}

function brokerConnectionState(
  endpoints: LocalEndpointStatus[],
  fallback: LocalDeviceStatusProjection["brokerConnection"],
): LocalDeviceStatusProjection["brokerConnection"] {
  const states = endpoints
    .filter((endpoint) => endpoint.lifecycleState === "active")
    .map((endpoint) => endpoint.connectionState);
  if (!states.length) return fallback;
  if (states.includes("degraded")) return "degraded";
  if (states.every((state) => state === "online")) return "online";
  if (states.includes("connecting")) return "connecting";
  if (states.includes("online")) return "degraded";
  return "offline";
}

export function platformCryptoFilename(platform: NodeJS.Platform, architecture: string): string {
  return platform === "win32" && architecture === "arm64"
    ? "faultline-platform-crypto.win32-arm64.exe"
    : `faultline-platform-crypto.${platform}-${architecture}.node`;
}

function managedLog(
  component: DesktopLogComponent,
  ownedRoot: string,
  filename = `${component}.log`,
) {
  return {
    component,
    path: resolve(ownedRoot, filename),
    ownedRoot,
  };
}

function managedAgentLogs(
  component: Extract<DesktopLogComponent, "developer" | "intake">,
  ownedRoot: string,
) {
  return [
    managedLog(component, ownedRoot, `${component}.log.1`),
    managedLog(component, ownedRoot),
  ];
}
