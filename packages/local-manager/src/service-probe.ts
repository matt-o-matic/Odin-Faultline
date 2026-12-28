import {
  execFile,
  type ExecFileException,
} from "node:child_process";
import type { DeviceRole } from "@faultline/contracts";
import type { FaultlinePlatform } from "@faultline/platform-paths";
import type { ServiceHealthProbe } from "./doctor.js";

export interface SupervisorCommandResult {
  exitCode: number;
  stdout: string;
}

export interface SupervisorCommandRunner {
  run(
    executable: string,
    arguments_: readonly string[],
  ): Promise<SupervisorCommandResult>;
}

export interface EndpointSupervisorProbeOptions {
  role: DeviceRole;
  platform: FaultlinePlatform;
  developerUserId?: number;
  runner?: SupervisorCommandRunner;
}

export class EndpointSupervisorProbe implements ServiceHealthProbe {
  readonly id: string;
  private readonly runner: SupervisorCommandRunner;

  constructor(private readonly options: EndpointSupervisorProbeOptions) {
    this.id = options.role;
    this.runner = options.runner ?? new ExecSupervisorCommandRunner();
  }

  async probe(): Promise<{ healthy: boolean; detail: string }> {
    const query = supervisorQuery(this.options);
    const result = await this.runner.run(query.executable, query.arguments);
    const healthy = result.exitCode === 0 && query.healthy(result.stdout);
    return {
      healthy,
      detail: healthy
        ? `${sentence(this.options.role)} supervisor is active.`
        : `${sentence(this.options.role)} supervisor is not active.`,
    };
  }
}

export class ExecSupervisorCommandRunner
implements SupervisorCommandRunner {
  run(
    executable: string,
    arguments_: readonly string[],
  ): Promise<SupervisorCommandResult> {
    return new Promise((resolve) => {
      execFile(
        executable,
        [...arguments_],
        {
          encoding: "utf8",
          env: safeEnvironment(),
          maxBuffer: 64 * 1024,
          timeout: 5_000,
          windowsHide: true,
        },
        (error, stdout) => {
          resolve({
            exitCode: exitCode(error),
            stdout: String(stdout).slice(0, 64 * 1024),
          });
        },
      );
    });
  }
}

interface SupervisorQuery {
  executable: string;
  arguments: string[];
  healthy(stdout: string): boolean;
}

function supervisorQuery(
  options: EndpointSupervisorProbeOptions,
): SupervisorQuery {
  if (options.platform === "windows") return windowsQuery(options.role);
  if (options.platform === "macos") {
    return macosQuery(options.role, options.developerUserId);
  }
  return linuxQuery(options.role);
}

function windowsQuery(role: DeviceRole): SupervisorQuery {
  const expression = role === "developer"
    ? "(Get-ScheduledTask -TaskName 'Faultline Developer' -ErrorAction Stop).State.ToString()"
    : "(Get-Service -Name 'FaultlineIntake' -ErrorAction Stop).Status.ToString()";
  return {
    executable: "powershell.exe",
    arguments: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-WindowStyle",
      "Hidden",
      "-Command",
      expression,
    ],
    healthy: (stdout) => /\bRunning\b/i.test(stdout),
  };
}

function macosQuery(
  role: DeviceRole,
  developerUserId: number | undefined,
): SupervisorQuery {
  const userId = developerUserId ?? process.getuid?.();
  if (role === "developer"
    && (!Number.isSafeInteger(userId) || Number(userId) < 0)) {
    throw new Error(
      "The Developer supervisor cannot be identified for this macOS user.",
    );
  }
  const domain = role === "developer" ? `gui/${userId}` : "system";
  return {
    executable: "/bin/launchctl",
    arguments: ["print", `${domain}/com.faultline.${role}`],
    healthy: (stdout) => /\bstate\s*=\s*running\b/i.test(stdout),
  };
}

function linuxQuery(role: DeviceRole): SupervisorQuery {
  return {
    executable: "systemctl",
    arguments: [
      ...(role === "developer" ? ["--user"] : []),
      "is-active",
      `faultline-${role}.service`,
    ],
    healthy: (stdout) => stdout.trim() === "active",
  };
}

function exitCode(error: ExecFileException | null): number {
  if (!error) return 0;
  return typeof error.code === "number" ? error.code : 1;
}

function safeEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    [
      "PATH",
      "SystemRoot",
      "WINDIR",
      "HOME",
      "USERPROFILE",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "LANG",
    ].flatMap((name) =>
      process.env[name] ? [[name, process.env[name]!]] : []),
  );
}

function sentence(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
