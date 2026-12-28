import { spawn } from "node:child_process";
import {
  access,
  realpath,
  stat,
} from "node:fs/promises";
import { hostname } from "node:os";
import { resolve } from "node:path";
import {
  redactCredentials,
  type LocalDeviceStatusProjection,
} from "@faultline/contracts";
import {
  DeviceEnrollmentSession,
  executeEmbeddedDeviceUpdate,
  executeEmergencyRemoval,
  healthUrl,
  installationRecordPath,
  parseEmbeddedReleaseTrust,
  readInstallationRecord,
  requestDeviceUpdateReconciliation,
  stageAndExecuteDeviceRepair,
  type DeviceInstallationRecord,
  type ReleaseTrustValue,
} from "@faultline/device-lifecycle";
import {
  BoundedLogReader,
  EndpointSupervisorProbe,
  LocalDoctor,
  LocalStatusRepository,
  LocalSupportBundleGenerator,
  type ManagedPathProbe,
  type ServiceHealthProbe,
} from "@faultline/local-manager";
import { createPlatformCrypto } from "@faultline/platform-crypto";
import {
  assertPathContained,
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import type {
  AgentCliIo,
  AgentCliServices,
  LocalEngineStatus,
} from "./application.js";
import { sampleDeveloperEngines } from "./engine-status.js";
import type {
  CliLogComponent,
  CliRoleSelection,
} from "./command.js";
import { CliLifecycleSupportEvidence } from "./lifecycle-evidence.js";
import {
  completeLinuxEnrollment,
  continuePrivilegedLinuxEnrollment,
  LinuxEnrollmentPrivilegeBoundary,
  validateLinuxPayloadInvocation,
} from "./linux-enrollment.js";
import { LinuxLifecycleLauncher } from "./linux-lifecycle-launcher.js";
import {
  currentLinuxOwner,
  faultlinePathsForLinuxUser,
} from "./linux-user-context.js";
import { CliUnavailableError as Unavailable } from "./application.js";

export class InstalledAgentCliRuntime implements AgentCliServices {
  private readonly statusRepository: LocalStatusRepository;
  private readonly logReader: BoundedLogReader;
  private readonly lifecycle = new LinuxLifecycleLauncher();

  constructor(
    private readonly io: AgentCliIo,
    private readonly embeddedTrust: string,
    private readonly brokerOrigin: string,
    private readonly paths: FaultlinePlatformPaths = faultlinePlatformPaths(),
  ) {
    this.statusRepository = new LocalStatusRepository(
      assertPathContained(
        resolve(paths.user.data, "status.json"),
        paths.user.data,
      ),
    );
    this.logReader = new BoundedLogReader([
      managedLog("manager", paths.user.logs),
      managedLog("developer", paths.user.logs),
      managedLog("updater", paths.user.logs),
      managedLog("installer", paths.user.logs),
      managedLog("intake", paths.machine.logs),
    ]);
  }

  async status(): Promise<LocalDeviceStatusProjection> {
    const value = await this.statusRepository.read();
    if (!value) {
      throw new Unavailable(
        "Faultline is not installed or has not produced local status.",
      );
    }
    return value;
  }

  async engines(): Promise<LocalEngineStatus[]> {
    const status = await this.statusRepository.read();
    const developer = status?.endpoints.find(
      (endpoint) => endpoint.role === "developer",
    );
    if (!developer?.installed) return [];
    return sampleDeveloperEngines(
      healthUrl("developer"),
      assertPathContained(
        resolve(this.paths.user.data, "developer", "data", "internal-token"),
        this.paths.user.data,
      ),
    );
  }

  logs(component?: CliLogComponent, maximumBytes?: number) {
    return this.logReader.read(component, maximumBytes);
  }

  async doctor() {
    const status = await this.status();
    return (await this.doctorFor(status)).run();
  }

  async supportBundle() {
    const status = await this.status();
    return new LocalSupportBundleGenerator({
      outputRoot: assertPathContained(
        resolve(this.paths.user.data, "support"),
        this.paths.user.data,
      ),
      ownedRoot: this.paths.user.data,
      statusRepository: this.statusRepository,
      doctor: await this.doctorFor(status),
      logReader: this.logReader,
      lifecycleEvidence: new CliLifecycleSupportEvidence(
        this.paths,
        this.statusRepository.path,
      ),
    }).create();
  }

  async update(): Promise<LocalDeviceStatusProjection> {
    await requestDeviceUpdateReconciliation(await this.recordPath());
    return this.status();
  }

  async repairPackage(
    payloadRoot: string,
    role?: CliRoleSelection,
  ) {
    const result = await stageAndExecuteDeviceRepair({
      payloadRoot: resolve(payloadRoot),
      installationRecordPath: await this.recordPath(),
      roles: role && role !== "all" ? [role] : undefined,
      trust: this.trust(),
      operationBase: assertPathContained(
        resolve(this.paths.user.data, "lifecycle", "repairs"),
        this.paths.user.data,
      ),
      executeStaged: (staged) => this.lifecycle.repair(staged),
    });
    return {
      operationId: result.operationId,
      roles: result.roles,
      resumed: result.resumed,
    };
  }

  repairInstaller(
    installer: string,
    role?: CliRoleSelection,
    quiet = false,
  ): Promise<void> {
    return this.runInstaller(
      installer,
      [
        "--repair",
        ...(role ? ["--role", role] : []),
      ],
      quiet,
    );
  }

  async remove(input: Parameters<AgentCliServices["remove"]>[0]) {
    return executeEmergencyRemoval(await this.recordPath(), input, {
      launch: (staged) => this.lifecycle.cleanup(staged),
    });
  }

  enroll(installer: string): Promise<void> {
    return this.runInstaller(installer, [], false);
  }

  async install(payloadRoot: string) {
    const owner = currentLinuxOwner();
    const root = resolve(payloadRoot);
    const session = this.enrollmentSession(root, owner.paths, owner.userId);
    const inspection = await session.inspect();
    let roles = inspection.authorizedRoles;
    if (inspection.resumable) {
      this.io.stdout("Resuming the protected enrollment transaction…\n");
    } else {
      const pairingKey = await this.io.secret("Pairing key: ");
      if (!/^flk_[A-Za-z0-9_-]{32,240}$/.test(pairingKey)) {
        throw new Error("Pairing key format is invalid.");
      }
      const friendlyName = inspection.installedDeviceId
        ? undefined
        : (await this.io.question(`Device name [${hostname()}]: `)).trim()
          || hostname();
      let reducedAssuranceAcknowledged = false;
      if (!inspection.installedDeviceId
        && !inspection.capability.hardwareBacked) {
        this.io.stderr([
          "Security warning",
          inspection.capability.detail,
          "This Device cannot provide hardware-bound identity and will be",
          "marked with a reduced-assurance warning throughout the Hub.",
          "",
        ].join("\n"));
        reducedAssuranceAcknowledged = /^(?:y|yes)$/i.test(
          (await this.io.question(
            "Continue with reduced assurance? [y/N]: ",
          )).trim(),
        );
        if (!reducedAssuranceAcknowledged) {
          throw new Error(
            "Installation cancelled because reduced assurance was not accepted.",
          );
        }
      }
      const reserved = await session.reserve({
        friendlyName,
        pairingKey,
        reducedAssuranceAcknowledged,
      });
      roles = reserved.authorizedRoles;
    }
    const synchronizeMachineAfterCompletion = Boolean(
      inspection.installedDeviceId
      && new Set([...inspection.installedRoles, ...roles]).has("developer")
      && new Set([...inspection.installedRoles, ...roles]).has("intake"),
    );
    const result = await completeLinuxEnrollment(
      session,
      roles,
      roles.includes("intake") || synchronizeMachineAfterCompletion
        ? new LinuxEnrollmentPrivilegeBoundary({
            payloadRoot: root,
            ownerUserId: owner.userId,
          })
        : undefined,
      synchronizeMachineAfterCompletion,
    );
    return {
      deviceId: result.deviceId,
      authorizedRoles: result.authorizedRoles,
    };
  }

  async upgrade(payloadRoot: string): Promise<{
    fromVersion: string;
    toVersion: string;
  }> {
    if (this.paths.platform !== "linux") {
      throw new Error("The signed .run upgrade is available only on Linux.");
    }
    if (process.geteuid?.() === 0) {
      throw new Error(
        "Run the signed installer with --upgrade as the Device owner, without sudo. Faultline requests machine elevation only when required.",
      );
    }
    const result = await executeEmbeddedDeviceUpdate({
      installationRecordPath: await this.recordPath(),
      payloadRoot: resolve(payloadRoot),
      trust: this.trust(),
      executeStaged: (staged) => this.lifecycle.update(staged),
    });
    if (result.state === "not-installed") {
      throw new Unavailable(
        "No installed Device was found; omit --upgrade for first enrollment.",
      );
    }
    if (result.state === "current") {
      return {
        fromVersion: result.version,
        toVersion: result.version,
      };
    }
    return result;
  }

  async machineEnrollment(
    payloadRoot: string,
    ownerUserId: number,
    action: "complete" | "cancel" | "synchronize",
  ): Promise<void> {
    if (this.paths.platform !== "linux"
      || process.getuid?.() !== 0) {
      throw new Error(
        "The Intake enrollment continuation requires Linux root privilege.",
      );
    }
    const root = await validateLinuxPayloadInvocation({ payloadRoot });
    const ownerPaths = await faultlinePathsForLinuxUser(ownerUserId);
    const session = this.enrollmentSession(
      root,
      ownerPaths,
      ownerUserId,
      true,
    );
    const inspection = await session.inspect();
    if (action === "synchronize") {
      if (inspection.phase !== "active"
        || !inspection.installedRoles.includes("developer")
        || !inspection.installedRoles.includes("intake")) {
        throw new Error(
          "No active two-role Device is ready for machine-state synchronization.",
        );
      }
    } else if (!inspection.resumable
      || !inspection.authorizedRoles.includes("intake")) {
        throw new Error(
          "No broker-authorized Intake enrollment is ready for elevation.",
        );
    }
    await continuePrivilegedLinuxEnrollment(session, action);
  }

  async verify(payloadRoot: string) {
    const manifest = await this.enrollmentSession(resolve(payloadRoot)).verify();
    return {
      version: manifest.version,
      platform: manifest.platform,
      architecture: manifest.architecture,
      componentCount: manifest.components.length,
    };
  }

  private enrollmentSession(
    payloadRoot: string,
    paths: FaultlinePlatformPaths = this.paths,
    linuxDeveloperUserId?: number,
    machineScopeOnly = false,
  ): DeviceEnrollmentSession {
    return new DeviceEnrollmentSession({
      payloadRoot,
      brokerOrigin: this.validBrokerOrigin(),
      releaseTrust: this.trust(),
      paths,
      linuxDeveloperUserId,
      machineScopeOnly,
    });
  }

  private trust(): Readonly<Record<string, ReleaseTrustValue>> {
    if (!this.embeddedTrust.trim()) {
      throw new Error(
        "This package has no embedded release-verification trust root.",
      );
    }
    return parseEmbeddedReleaseTrust(this.embeddedTrust);
  }

  private validBrokerOrigin(): string {
    const url = new URL(this.brokerOrigin);
    if (url.protocol !== "https:"
      && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new Error("The embedded broker origin does not use HTTPS.");
    }
    return url.toString();
  }

  private async recordPath(): Promise<string> {
    for (const scope of ["user", "machine"] as const) {
      const candidate = installationRecordPath(this.paths, scope);
      try {
        await access(candidate);
        return candidate;
      } catch {
        // Try the other exact Faultline configuration scope.
      }
    }
    throw new Unavailable(
      "No installed Device record was found; use the signed installer.",
    );
  }

  private async doctorFor(
    status: LocalDeviceStatusProjection,
  ): Promise<LocalDoctor> {
    const record = await this.installedRecord();
    const releaseRoot = assertPathContained(
      resolve(
        this.paths.user.developerInstall,
        "releases",
        status.managerVersion,
      ),
      resolve(this.paths.user.developerInstall, "releases"),
    );
    const crypto = await createPlatformCrypto({
      dataRoot: assertPathContained(
        resolve(this.paths.user.data, "device", "platform-crypto"),
        this.paths.user.data,
      ),
      nativeBindingPath: assertPathContained(
        resolve(releaseRoot, "native", nativeCryptoFilename()),
        releaseRoot,
      ),
    });
    return new LocalDoctor({
      brokerOrigin: status.brokerOrigin,
      requiredPaths: this.requiredPaths(record),
      services: this.serviceProbes(status, record),
      capabilities: [
        ...status.endpoints.flatMap((endpoint) =>
          endpoint.capabilitySummary.map((capability) => ({
            ...capability,
            id: `${endpoint.role}-${capability.id}`,
          }))),
        ...(await this.engines()).map((engine) => ({
          id: `developer-engine-${engine.id}`,
          state: engine.state === "connected"
            ? "ready" as const
            : engine.state === "unknown"
              ? "not_configured" as const
              : "unavailable" as const,
          detail: engine.detail,
        })),
      ],
      crypto,
    });
  }

  private async installedRecord(): Promise<DeviceInstallationRecord | undefined> {
    try {
      const record = await readInstallationRecord(await this.recordPath());
      const status = await this.status();
      return record.deviceId === status.deviceId ? record : undefined;
    } catch (error) {
      if (error instanceof Unavailable) throw error;
      return undefined;
    }
  }

  private requiredPaths(
    record: DeviceInstallationRecord | undefined,
  ): ManagedPathProbe[] {
    return [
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
      ...(record?.endpoints ?? []).map((endpoint) => ({
        id: `${endpoint.role}-install`,
        path: endpoint.installRoot,
        access: "read" as const,
      })),
    ];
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
              platform: "linux",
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

  private async runInstaller(
    installerInput: string,
    arguments_: string[],
    quiet: boolean,
  ): Promise<void> {
    if (this.paths.platform !== "linux") {
      throw new Error("The signed .run workflow is available only on Linux.");
    }
    const installer = await realpath(resolve(installerInput));
    const metadata = await stat(installer);
    if (!metadata.isFile() || !installer.endsWith(".run")) {
      throw new Error("The selected installer is not a regular .run file.");
    }
    await waitForProcess(
      spawn(installer, arguments_, {
        stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
        env: safeEnvironment(),
        windowsHide: true,
      }),
      quiet,
    );
  }
}

function managedLog(
  component: CliLogComponent,
  ownedRoot: string,
) {
  return {
    component,
    path: resolve(ownedRoot, `${component}.log`),
    ownedRoot,
  };
}

function nativeCryptoFilename(): string {
  if (process.arch !== "x64" && process.arch !== "arm64") {
    throw new Error(`Unsupported Linux architecture ${process.arch}.`);
  }
  return `faultline-platform-crypto.linux-${process.arch}.node`;
}

function waitForProcess(
  child: ReturnType<typeof spawn>,
  captureOutput: boolean,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let output = "";
    if (captureOutput) {
      const capture = (chunk: Buffer) => {
        output = `${output}${chunk.toString()}`.slice(-32_000);
      };
      child.stdout?.on("data", capture);
      child.stderr?.on("data", capture);
    }
    child.once("error", () => {
      reject(new Error("The signed Faultline installer did not start."));
    });
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      const detail = redactCredentials(output.trim()).slice(0, 2_000);
      reject(new Error(detail || `The signed Faultline installer failed${
        code === null ? ` after signal ${signal ?? "unknown"}` : ` with code ${code}`
      }.`));
    });
  });
}

function safeEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USER",
      "LOGNAME",
      "LANG",
      "LC_ALL",
      "TERM",
      "TMPDIR",
      "XDG_DATA_HOME",
      "XDG_CONFIG_HOME",
      "XDG_STATE_HOME",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
    ].flatMap((name) =>
      process.env[name] ? [[name, process.env[name]!]] : []),
  );
}
