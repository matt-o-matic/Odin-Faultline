import {
  execFile,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { win32 } from "node:path";
import type {
  StagedDeviceRepairExecution,
  StagedEmergencyCleanup,
} from "@faultline/device-lifecycle";
import {
  hardwareUpgradePrivilegeNarration,
  removalPrivilegeNarration,
  repairPrivilegeNarration,
  type PrivilegeNarrator,
  withPrivilegeNarration,
} from "./privilege-narration.js";

export type CleanupElevationExecutor = (
  executable: string,
  arguments_: readonly string[],
  options: {
    windowsHide: boolean;
    timeout: number;
  },
  callback: (error: Error | null) => void,
) => void;

export class DesktopLifecycleLauncher {
  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly systemRoot = process.env.SystemRoot ?? "C:\\Windows",
    private readonly execute: CleanupElevationExecutor = executeElevation,
    private readonly spawnProcess = spawn,
    private readonly narrator: PrivilegeNarrator = async () => undefined,
  ) {}

  async launch(staged: StagedEmergencyCleanup): Promise<void> {
    if (!staged.requiresElevation) {
      await this.launchDetached(staged);
      return;
    }
    if (this.platform === "win32") {
      await this.elevated(
        removalPrivilegeNarration(
          staged.roles,
          this.platform === "win32" ? "confirmation" : "persistent",
        ),
        () => this.launchWindowsElevated(staged),
      );
      return;
    }
    if (this.platform === "darwin") {
      await this.elevated(
        removalPrivilegeNarration(staged.roles, "persistent"),
        () => this.launchMacosElevated(staged),
      );
      return;
    }
    throw new Error(
      "Privileged Intake cleanup must be run from the supported Linux CLI.",
    );
  }

  async repair(staged: StagedDeviceRepairExecution): Promise<void> {
    if (!staged.roles.includes("intake")) {
      throw new Error(
        "Unprivileged Device repair must run inside the local manager.",
      );
    }
    if (this.platform === "win32") {
      await this.elevated(
        repairPrivilegeNarration(staged.roles, "confirmation"),
        () => this.launchWindowsElevated(staged, true),
      );
      return;
    }
    if (this.platform === "darwin") {
      await this.elevated(
        repairPrivilegeNarration(staged.roles, "persistent"),
        () => this.launchMacosElevated(staged, true),
      );
      return;
    }
    throw new Error(
      "Privileged Intake repair must be run from the supported Linux CLI.",
    );
  }

  async hardwareUpgrade(staged: LifecycleInvocation): Promise<void> {
    if (this.platform !== "darwin") {
      throw new Error("Hardware protection requires macOS.");
    }
    await this.elevated(
      hardwareUpgradePrivilegeNarration(),
      () => this.launchMacosElevated(staged, true, "macOS did not authorize the hardware-protection record update. Resume to try again."),
    );
  }

  private elevated<T>(
    narration: Parameters<PrivilegeNarrator>[0],
    action: () => Promise<T>,
  ): Promise<T> {
    if (!narration) return action();
    return withPrivilegeNarration(this.narrator, narration, action);
  }

  private launchDetached(staged: StagedEmergencyCleanup): Promise<void> {
    const child = this.spawnProcess(
      staged.runtimeExecutable,
      [staged.lifecycleExecutable, staged.planPath],
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: safeEnvironment(),
      },
    );
    return launched(child);
  }

  private launchWindowsElevated(
    staged: LifecycleInvocation,
    wait = false,
  ): Promise<void> {
    const powershell = win32.join(
      this.systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const script = [
      "$process = Start-Process",
      `-FilePath ${powershellLiteral(staged.runtimeExecutable)}`,
      `-ArgumentList @(${
        [
          staged.lifecycleExecutable,
          staged.planPath,
        ].map(powershellLiteral).join(", ")
      })`,
      "-Verb RunAs",
      "-WindowStyle Hidden",
      ...(wait ? ["-Wait"] : []),
      "-PassThru;",
      "if (-not $process) { exit 1 };",
      ...(wait
        ? ["if ($process.ExitCode -ne 0) { exit $process.ExitCode };"]
        : []),
      "exit 0",
    ].join(" ");
    return execute(
      this.execute,
      powershell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      "Windows did not authorize Faultline cleanup.",
    );
  }

  private launchMacosElevated(
    staged: LifecycleInvocation,
    wait = false,
    failure = "macOS did not authorize Faultline cleanup.",
  ): Promise<void> {
    const command = [
      ...(wait ? [] : ["/usr/bin/nohup"]),
      shellLiteral(staged.runtimeExecutable),
      shellLiteral(staged.lifecycleExecutable),
      shellLiteral(staged.planPath),
      ...(wait ? [] : [">/dev/null 2>&1 &"]),
    ].join(" ");
    const script =
      `do shell script ${appleScriptLiteral(command)} with administrator privileges`;
    return execute(
      this.execute,
      "/usr/bin/osascript",
      ["-e", script],
      failure,
    );
  }
}

interface LifecycleInvocation {
  planPath: string;
  lifecycleExecutable: string;
  runtimeExecutable: string;
}

function launched(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", () => {
      reject(new Error("The installed Faultline cleanup helper did not start."));
    });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function execute(
  executor: CleanupElevationExecutor,
  executable: string,
  arguments_: readonly string[],
  failure: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    executor(
      executable,
      arguments_,
      { windowsHide: true, timeout: 5 * 60_000 },
      (error) => error ? reject(new Error(failure)) : resolve(),
    );
  });
}

function executeElevation(
  executable: string,
  arguments_: readonly string[],
  options: {
    windowsHide: boolean;
    timeout: number;
  },
  callback: (error: Error | null) => void,
): void {
  execFile(executable, [...arguments_], options, (error) => callback(error));
}

function safeEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP"]
      .flatMap((name) =>
        process.env[name] ? [[name, process.env[name]!]] : []),
  );
}

function powershellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shellLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function appleScriptLiteral(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
