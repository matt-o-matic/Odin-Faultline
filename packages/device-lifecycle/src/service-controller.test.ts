import {
  access,
  chown,
  mkdir,
  mkdtemp,
  readlink,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION } from "@faultline/contracts";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { LinuxSystemdAdapter, renderSystemdUnit } from "./linux-systemd.js";
import {
  MacosLaunchdAdapter,
  renderLaunchdPlist,
  renderLifecycleHelperPlist,
} from "./macos-launchd.js";
import {
  ManagedServiceController,
  serviceEnvironment,
} from "./managed-service-controller.js";
import type { PlatformCommandRunner } from "./platform-command.js";
import type { EndpointServiceDefinition } from "./service-controller.js";
import {
  WindowsServiceAdapter,
  renderWindowsTaskXml,
  renderWinswXml,
} from "./windows-services.js";
import { createPlatformServiceController } from "./service-factory.js";

const directories: string[] = [];

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chown: vi.fn(async () => undefined) };
});

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("platform service control", () => {
  it("installs a user-scoped systemd service, probes health, activates, and removes it", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const definition = testDefinition(root, "developer");
    let authorization = "";
    let healthAttempts = 0;
    const controller = new ManagedServiceController({
      statePath: join(root, "state", "services.json"),
      nodePath: join(root, "runtime", "node"),
      adapter: new LinuxSystemdAdapter({
        userUnitDirectory: join(root, "systemd", "user"),
        machineUnitDirectory: join(root, "systemd", "system"),
        commandRunner: commands,
      }),
      fetch: async (_input, init) => {
        healthAttempts += 1;
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        if (healthAttempts === 1) throw new Error("Endpoint is still starting.");
        return new Response(JSON.stringify({
          service: "developer-agent",
          status: "setup-only",
          version: "1.2.3",
          capabilities: [{ id: "developer.status", version: 1 }],
        }), { status: 200 });
      },
    });

    await controller.install(definition);
    expect(await controller.installed("developer")).toBe(true);
    expect(await controller.installed("developer", definition)).toBe(true);
    expect(await controller.installed("developer", {
      ...definition,
      version: "1.2.4",
    })).toBe(false);
    await controller.start("developer", true);
    await expect(controller.health("developer", {} as never)).resolves.toEqual({
      healthy: true,
      installedVersion: "1.2.3",
      owningUserLabel: expect.any(String),
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
      detail: "developer-agent reported setup-only.",
    });
    expect(authorization).toMatch(/^Bearer \S+$/);
    expect(healthAttempts).toBe(2);

    const environmentPath = join(root, "data", "developer", "service.env");
    expect(await readFile(environmentPath, "utf8")).toContain('FAULTLINE_SETUP_ONLY="true"');
    expect(await readFile(environmentPath, "utf8")).toContain("FAULTLINE_PLATFORM_CRYPTO_ROOT=");
    expect(await readFile(environmentPath, "utf8")).not.toMatch(/token|secret|password/i);

    await controller.activate("developer");
    expect(await readFile(environmentPath, "utf8")).toContain('FAULTLINE_SETUP_ONLY="false"');
    expect(commands.calls).toEqual(expect.arrayContaining([
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", "faultline-developer.service"]],
      ["systemctl", ["--user", "restart", "faultline-developer.service"]],
    ]));

    await controller.remove("developer");
    expect(await controller.installed("developer")).toBe(false);
  });

  it("renders hardened launchd, systemd, Windows task, and WinSW definitions without secret fields", async () => {
    const root = await temporaryRoot();
    const developer = testDefinition(root, "developer");
    const intake = {
      ...testDefinition(root, "intake"),
      serviceWrapperPath: join(root, "release", "FaultlineIntake.exe"),
    };
    const developerEnvironment = serviceEnvironment(developer);
    const intakeEnvironment = serviceEnvironment(intake);

    const systemd = renderSystemdUnit(
      developer,
      join(root, "developer.env"),
      join(root, "node"),
    );
    expect(systemd).toContain("NoNewPrivileges=true");
    // Developer runs as a user-scope unit: mount-namespace hardening would
    // force an implicit PrivateUsers mapping and break OpenSSH ownership
    // checks for git operations.
    expect(systemd).not.toContain("ProtectSystem=strict");
    expect(systemd).not.toContain("PrivateTmp=true");
    const intakeSystemd = renderSystemdUnit(
      intake,
      join(root, "intake.env"),
      join(root, "node"),
    );
    expect(intakeSystemd).toContain("ProtectSystem=strict");
    expect(intakeSystemd).toContain("PrivateTmp=true");
    expect(systemd).toContain("faultline-supervisor.js");
    expect(systemd).toMatch(/^WorkingDirectory=[^"].+$/m);
    expect(systemd).not.toContain('WorkingDirectory="');

    const launchd = renderLaunchdPlist(developer, developerEnvironment, join(root, "node"));
    expect(launchd).toContain("<key>KeepAlive</key><true/>");
    expect(launchd).toContain("FAULTLINE_SETUP_ONLY");
    expect(launchd).toContain(
      "<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>",
    );
    const intakeLaunchd = renderLaunchdPlist(
      intake,
      intakeEnvironment,
      join(root, "node"),
    );
    expect(intakeLaunchd).not.toContain("<key>UserName</key>");
    expect(intakeLaunchd).toContain(
      "<key>FAULTLINE_AZURE_CREDENTIALS_FILE</key>",
    );
    expect(intakeLaunchd).toContain("<key>AbandonProcessGroup</key><false/>");
    expect(intakeLaunchd).toContain("<key>ExitTimeOut</key><integer>10</integer>");
    expect(intakeLaunchd).toContain(
      join(root, "data", "intake", "azure-credentials.json"),
    );

    const task = renderWindowsTaskXml(
      developer,
      join(root, "node.exe"),
      join(root, "launcher.mjs"),
      "TEST\\owner",
    );
    expect(task).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(task).toContain("<Hidden>true</Hidden>");

    const winsw = renderWinswXml(intake, intakeEnvironment, join(root, "node.exe"));
    expect(winsw).toContain("<id>FaultlineIntake</id>");
    expect(winsw).toContain('name="FAULTLINE_SETUP_ONLY" value="true"');
    expect([systemd, launchd, task, winsw].join("\n")).not.toMatch(/access[_-]?token|api[_-]?key|password/i);
  });

  it("retries only a transient launchd bootout/bootstrap overlap", async () => {
    const root = await temporaryRoot();
    const commands = new TransientLaunchdCommands();
    const adapter = new MacosLaunchdAdapter({
      userAgentDirectory: join(root, "launch-agents"),
      machineDaemonDirectory: join(root, "launch-daemons"),
      commandRunner: commands,
    });
    const definition = testDefinition(root, "intake");

    await adapter.install(
      definition,
      serviceEnvironment(definition),
      join(root, "runtime", "node"),
    );

    expect(commands.calls.filter(([, args]) => args[0] === "bootstrap"))
      .toHaveLength(26);
  });

  it("restarts a user LaunchAgent directly through its GUI domain when running as root", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const adapter = new MacosLaunchdAdapter({
      userAgentDirectory: join(root, "launch-agents"),
      machineDaemonDirectory: join(root, "launch-daemons"),
      userId: 501,
      effectiveUserId: 0,
      commandRunner: commands,
    });

    await adapter.restart(testDefinition(root, "developer"));

    expect(commands.calls).toEqual([[
      "launchctl",
      [
        "kickstart",
        "-k",
        "gui/501/com.faultline.developer",
      ],
    ]]);
  });

  it("retries a transient user LaunchAgent registration race", async () => {
    const root = await temporaryRoot();
    const commands = new TransientLaunchdRestartCommands();
    const adapter = new MacosLaunchdAdapter({
      userAgentDirectory: join(root, "launch-agents"),
      machineDaemonDirectory: join(root, "launch-daemons"),
      userId: 501,
      effectiveUserId: 0,
      commandRunner: commands,
    });

    await adapter.restart(testDefinition(root, "developer"));

    expect(commands.calls).toHaveLength(6);
  });

  it("does not kickstart an Intake LaunchDaemon that bootstrap already started", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const definition = testDefinition(root, "intake");
    const controller = new ManagedServiceController({
      statePaths: { intake: join(root, "state", "services.json") },
      nodePath: join(root, "runtime", "node"),
      adapter: new MacosLaunchdAdapter({
        userAgentDirectory: join(root, "launch-agents"),
        machineDaemonDirectory: join(root, "launch-daemons"),
        commandRunner: commands,
      }),
    });

    await controller.install(definition);
    await controller.start("intake", true);

    expect(commands.calls.some(([, args]) => args[0] === "kickstart")).toBe(false);
    expect(commands.calls.filter(([, args]) => args[0] === "bootstrap"))
      .toHaveLength(2);
  });

  it("kickstarts a Developer LaunchAgent after privileged bootstrap", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const definition = testDefinition(root, "developer");
    const controller = new ManagedServiceController({
      statePath: join(root, "state", "services.json"),
      nodePath: join(root, "runtime", "node"),
      adapter: new MacosLaunchdAdapter({
        userAgentDirectory: join(root, "launch-agents"),
        machineDaemonDirectory: join(root, "launch-daemons"),
        userId: 501,
        effectiveUserId: 0,
        commandRunner: commands,
      }),
    });

    await controller.install(definition);
    await controller.start("developer", true);

    expect(commands.calls.filter(([, args]) => args[0] === "kickstart"))
      .toEqual([["launchctl", [
        "kickstart",
        "-k",
        "gui/501/com.faultline.developer",
      ]]]);
  });

  it("keeps the root lifecycle helper on stable links that advance during updates", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const machineDaemonDirectory = join(root, "launch-daemons");
    const machineDataDirectory = join(root, "machine-data");
    const adapter = new MacosLaunchdAdapter({
      userAgentDirectory: join(root, "launch-agents"),
      machineDaemonDirectory,
      machineDataDirectory,
      userId: process.getuid?.() ?? 501,
      commandRunner: commands,
    });
    const definition = testDefinition(root, "intake");
    const nodePath = join(root, "release", "runtime", "node");

    await adapter.install(
      definition,
      serviceEnvironment(definition),
      nodePath,
    );

    const helperPath = join(
      machineDaemonDirectory,
      "com.faultline.lifecycle.plist",
    );
    const initial = await readFile(helperPath, "utf8");
    const stableRoot = join(root, "lifecycle");
    expect(initial).toBe(renderLifecycleHelperPlist(
      definition,
      definition.installationRecordPath,
      join(stableRoot, "node"),
      join(machineDataDirectory, "lifecycle-requests"),
      join(stableRoot, "lifecycle-runner.js"),
    ));
    expect(await readlink(join(stableRoot, "node"))).toBe(nodePath);
    expect(await readlink(join(stableRoot, "lifecycle-runner.js"))).toBe(
      join(definition.installRoot, "bin", "machine", "lifecycle-runner.js"),
    );
    expect(initial).toContain("<key>QueueDirectories</key>");
    expect(initial).toContain("<key>StartInterval</key><integer>15</integer>");
    expect(initial).not.toContain("<key>UserName</key>");

    await adapter.install(
      { ...definition, installRoot: join(root, "next-release") },
      serviceEnvironment(definition),
      join(root, "next-release", "runtime", "node"),
    );

    expect(await readFile(helperPath, "utf8")).toBe(initial);
    expect(await readlink(join(stableRoot, "node"))).toBe(
      join(root, "next-release", "runtime", "node"),
    );
    expect(await readlink(join(stableRoot, "lifecycle-runner.js"))).toBe(
      join(root, "next-release", "bin", "machine", "lifecycle-runner.js"),
    );
    expect(commands.calls.filter(([, args]) =>
      args.includes("system/com.faultline.lifecycle")
    )).toEqual([
      ["launchctl", ["enable", "system/com.faultline.lifecycle"]],
    ]);
    expect(await adapter.installed(definition)).toBe(true);

    await adapter.remove(definition);
    await expect(access(helperPath)).rejects.toThrow();
  });

  it("waits for the macOS endpoint port to close after unloading launchd", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const probes = [true, true, false];
    const adapter = new MacosLaunchdAdapter({
      userAgentDirectory: join(root, "launch-agents"),
      machineDaemonDirectory: join(root, "launch-daemons"),
      commandRunner: commands,
      endpointPortOpen: async (port) => {
        expect(port).toBe(9682);
        return probes.shift() ?? false;
      },
    });

    await adapter.stop(testDefinition(root, "intake"));

    expect(commands.calls).toEqual([
      ["launchctl", ["bootout", "system/com.faultline.intake"]],
    ]);
    expect(probes).toHaveLength(0);
  });

  it("targets the enrolled developer user manager during privileged Linux cleanup", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const definition = testDefinition(root, "developer");
    const adapter = new LinuxSystemdAdapter({
      userUnitDirectory: join(root, "systemd", "user"),
      machineUnitDirectory: join(root, "systemd", "system"),
      developerUserLabel: "faultline-user",
      developerUserId: 1001,
      effectiveUserId: 0,
      commandRunner: commands,
    });

    await adapter.stop(definition);

    expect(commands.calls).toEqual([
      ["systemctl", ["start", "user@1001.service"]],
      [
        "runuser",
        [
          "--user", "faultline-user",
          "--", "env",
          "XDG_RUNTIME_DIR=/run/user/1001",
          "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus",
          "systemctl", "--user",
          "stop",
          "faultline-developer.service",
        ],
      ],
    ]);
  });

  it("controls the Developer user service directly when already running as its owner", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const adapter = new LinuxSystemdAdapter({
      userUnitDirectory: join(root, "systemd", "user"),
      developerUserLabel: "faultline-user",
      developerUserId: 1001,
      effectiveUserId: 1001,
      commandRunner: commands,
    });

    await adapter.stop(testDefinition(root, "developer"));

    expect(commands.calls).toEqual([[
      "systemctl",
      ["--user", "stop", "faultline-developer.service"],
    ]]);
  });

  it("uses Task Scheduler for logged-in Developer and WinSW for machine Intake without opening consoles", async () => {
    const root = await temporaryRoot();
    const commands = new RecordingCommands();
    const adapter = new WindowsServiceAdapter({
      commandRunner: commands,
      interactiveAccount: "TEST\\owner",
    });
    const developer = testDefinition(root, "developer");
    const intake = {
      ...testDefinition(root, "intake"),
      serviceWrapperPath: join(root, "release", "FaultlineIntake.exe"),
    };

    await adapter.install(developer, serviceEnvironment(developer), join(root, "node.exe"));
    await adapter.restart(developer);
    await adapter.install(intake, serviceEnvironment(intake), join(root, "node.exe"));
    await adapter.restart(intake);

    expect(commands.calls).toEqual(expect.arrayContaining([
      ["schtasks.exe", expect.arrayContaining(["/Create", "/TN", "Faultline Developer"])],
      ["schtasks.exe", ["/Run", "/TN", "Faultline Developer"]],
      [join(root, "release", "FaultlineIntake.exe"), ["install"]],
      [join(root, "release", "FaultlineIntake.exe"), ["restart"]],
    ]));
    expect(await readFile(join(root, "data", "developer", "developer-user-host.mjs"), "utf8"))
      .toContain("windowsHide: true");
  });

  it("keeps user Developer and machine Intake service definitions in their privilege scopes", async () => {
    const root = await temporaryRoot();
    const paths = testPaths(root);
    const controller = createPlatformServiceController({
      paths,
      nodePath: join(root, "runtime", "node"),
      commandRunner: new RecordingCommands(),
    });

    await controller.install(testDefinition(root, "developer"));
    await controller.install(testDefinition(root, "intake"));

    const developerState = JSON.parse(await readFile(
      join(paths.user.data, "developer", "service-state.json"),
      "utf8",
    )) as { definitions: Record<string, unknown> };
    const intakeState = JSON.parse(await readFile(
      join(paths.machine.data, "intake", "service-state.json"),
      "utf8",
    )) as { definitions: Record<string, unknown> };
    expect(Object.keys(developerState.definitions)).toEqual(["developer"]);
    expect(Object.keys(intakeState.definitions)).toEqual(["intake"]);
  });

  it("assigns an endpoint identity to the service owner before launch", async () => {
    const root = await temporaryRoot();
    const definition = testDefinition(root, "intake");
    const ownerId = process.getuid?.() ?? 501;
    await mkdir(join(root, "data", "intake"), { recursive: true });
    await writeFile(definition.identityPath, "{}\n", { mode: 0o600 });
    const controller = new ManagedServiceController({
      statePath: join(root, "state", "services.json"),
      stateOwnerIds: { intake: ownerId },
      nodePath: join(root, "runtime", "node"),
      adapter: new MacosLaunchdAdapter({
        userAgentDirectory: join(root, "launch-agents"),
        machineDaemonDirectory: join(root, "launch-daemons"),
        commandRunner: new RecordingCommands(),
      }),
    });

    await controller.install(definition);

    expect(chown).toHaveBeenCalledWith(definition.identityPath, ownerId, -1);
  });

  it("keeps macOS Intake root-owned and omits a LaunchDaemon user override", async () => {
    const root = await temporaryRoot();
    const paths = { ...testPaths(root), platform: "macos" as const };
    const definition = testDefinition(root, "intake");
    await mkdir(join(root, "data", "intake"), { recursive: true });
    await writeFile(definition.identityPath, "{}\n", { mode: 0o600 });
    const controller = createPlatformServiceController({
      paths,
      macosUserId: process.getuid?.() ?? 501,
      nodePath: join(definition.installRoot, "runtime", "machine", "node"),
      commandRunner: new RecordingCommands(),
    });

    await controller.install(definition);

    expect(chown).toHaveBeenCalledWith(definition.identityPath, 0, -1);
    const intakePlist = await readFile(
      join(paths.supervision.intakeRegistrationRoot, "com.faultline.intake.plist"),
      "utf8",
    );
    expect(intakePlist).not.toContain("<key>UserName</key>");
  });
});

class RecordingCommands implements PlatformCommandRunner {
  readonly calls: Array<[string, string[]]> = [];

  async run(command: string, args: string[]): Promise<void> {
    this.calls.push([command, args]);
  }
}

class TransientLaunchdCommands extends RecordingCommands {
  private transientFailuresRemaining = 25;

  override async run(command: string, args: string[]): Promise<void> {
    this.calls.push([command, args]);
    if (args[0] === "bootstrap" && this.transientFailuresRemaining > 0) {
      this.transientFailuresRemaining -= 1;
      const error = new Error("Command failed: launchctl bootstrap");
      Object.assign(error, {
        stderr: "Bootstrap failed: 5: Input/output error",
      });
      throw error;
    }
  }
}

class TransientLaunchdRestartCommands extends RecordingCommands {
  private transientFailuresRemaining = 5;

  override async run(command: string, args: string[]): Promise<void> {
    this.calls.push([command, args]);
    if (this.transientFailuresRemaining > 0) {
      this.transientFailuresRemaining -= 1;
      const error = new Error("Command failed: launchctl kickstart");
      Object.assign(error, {
        stderr: "Could not find service \"com.faultline.developer\" in domain for user gui: 501",
      });
      throw error;
    }
  }
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-service-control-"));
  directories.push(root);
  return root;
}

function testDefinition(
  root: string,
  role: "developer" | "intake",
): EndpointServiceDefinition {
  return {
    role,
    entrypoint: join(root, "release", `${role}-agent.js`),
    supervisorEntrypoint: join(root, "release", "faultline-supervisor.js"),
    installRoot: join(root, "release"),
    identityPath: join(root, "data", role, "identity.json"),
    platformCryptoRoot: join(root, "data", role, "platform-crypto"),
    installationRecordPath: join(root, "config", `${role}-installation.json`),
    brokerOrigin: "https://faultline.test/",
    version: "1.2.3",
    setupOnly: true,
  };
}

function testPaths(root: string): FaultlinePlatformPaths {
  return {
    platform: "linux",
    supervision: {
      developerRegistrationRoot: join(root, "systemd", "user"),
      intakeRegistrationRoot: join(root, "systemd", "machine"),
    },
    user: {
      root: join(root, "user"),
      config: join(root, "user", "config"),
      data: join(root, "user", "data"),
      logs: join(root, "user", "logs"),
      runtime: join(root, "user", "runtime"),
      developerInstall: join(root, "user", "app"),
      worktrees: join(root, "user", "worktrees"),
    },
    machine: {
      install: join(root, "machine"),
      config: join(root, "machine", "config"),
      data: join(root, "machine", "data"),
      logs: join(root, "machine", "logs"),
      runtime: join(root, "machine", "runtime"),
    },
  };
}
