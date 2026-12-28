import { homedir, platform as runtimePlatform } from "node:os";
import { posix, win32 } from "node:path";

export type FaultlinePlatform = "windows" | "macos" | "linux";

export interface PlatformPathEnvironment {
  platform?: FaultlinePlatform;
  home?: string;
  localAppData?: string;
  programFiles?: string;
  programData?: string;
  xdgDataHome?: string;
  xdgConfigHome?: string;
  xdgStateHome?: string;
  xdgRuntimeDir?: string;
}

export interface FaultlinePlatformPaths {
  platform: FaultlinePlatform;
  supervision: {
    developerRegistrationRoot: string;
    intakeRegistrationRoot: string;
  };
  user: {
    root: string;
    config: string;
    data: string;
    logs: string;
    runtime: string;
    developerInstall: string;
    worktrees: string;
    bin?: string;
  };
  machine: {
    install: string;
    config: string;
    data: string;
    logs: string;
    runtime: string;
  };
}

export function faultlinePlatformPaths(environment: PlatformPathEnvironment = {}): FaultlinePlatformPaths {
  const platform = environment.platform ?? currentPlatform();
  const { join, resolve } = platform === "windows" ? win32 : posix;
  const home = resolve(environment.home ?? homedir());
  if (platform === "windows") {
    const local = resolve(environment.localAppData ?? process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"));
    const programFiles = resolve(environment.programFiles ?? process.env.ProgramFiles ?? "C:\\Program Files");
    const programData = resolve(environment.programData ?? process.env.ProgramData ?? "C:\\ProgramData");
    const userRoot = join(local, "Faultline");
    const machineData = join(programData, "Faultline");
    return {
      platform,
      supervision: {
        developerRegistrationRoot: join(userRoot, "config", "services"),
        intakeRegistrationRoot: join(machineData, "config", "services"),
      },
      user: {
        root: userRoot,
        config: join(userRoot, "config"),
        data: join(userRoot, "data"),
        logs: join(userRoot, "logs"),
        runtime: join(userRoot, "runtime"),
        developerInstall: join(userRoot, "app"),
        worktrees: join(userRoot, "worktrees"),
      },
      machine: {
        install: join(programFiles, "Faultline"),
        config: join(machineData, "config"),
        data: join(machineData, "data"),
        logs: join(machineData, "logs"),
        runtime: join(machineData, "runtime"),
      },
    };
  }
  if (platform === "macos") {
    const userRoot = join(home, "Library", "Application Support", "Faultline");
    const machineRoot = resolve("/Library/Application Support/Faultline");
    return {
      platform,
      supervision: {
        developerRegistrationRoot: join(home, "Library", "LaunchAgents"),
        intakeRegistrationRoot: resolve("/Library/LaunchDaemons"),
      },
      user: {
        root: userRoot,
        config: join(userRoot, "config"),
        data: join(userRoot, "data"),
        logs: join(home, "Library", "Logs", "Faultline"),
        runtime: join(userRoot, "runtime"),
        developerInstall: join(userRoot, "app"),
        worktrees: join(userRoot, "worktrees"),
      },
      machine: {
        install: machineRoot,
        config: join(machineRoot, "config"),
        data: join(machineRoot, "data"),
        logs: resolve("/Library/Logs/Faultline"),
        runtime: join(machineRoot, "runtime"),
      },
    };
  }
  const data = resolve(environment.xdgDataHome ?? process.env.XDG_DATA_HOME ?? join(home, ".local", "share"));
  const config = resolve(environment.xdgConfigHome ?? process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  const state = resolve(environment.xdgStateHome ?? process.env.XDG_STATE_HOME ?? join(home, ".local", "state"));
  const runtime = resolve(environment.xdgRuntimeDir ?? process.env.XDG_RUNTIME_DIR ?? join(state, "runtime"));
  const userRoot = join(data, "faultline");
  return {
    platform,
    supervision: {
      developerRegistrationRoot: join(config, "systemd", "user"),
      intakeRegistrationRoot: resolve("/etc/systemd/system"),
    },
    user: {
      root: userRoot,
      config: join(config, "faultline"),
      data: join(userRoot, "data"),
      logs: join(state, "faultline", "logs"),
      runtime: join(runtime, "faultline"),
      developerInstall: join(userRoot, "app"),
      worktrees: join(userRoot, "worktrees"),
      bin: join(home, ".local", "bin"),
    },
    machine: {
      install: resolve("/opt/faultline"),
      config: resolve("/etc/faultline"),
      data: resolve("/var/lib/faultline"),
      logs: resolve("/var/log/faultline"),
      runtime: resolve("/run/faultline"),
    },
  };
}

export function assertPathContained(target: string, allowedRoot: string, allowRoot = false): string {
  const pathApi = /^[A-Za-z]:[\\/]/.test(target) || /^[A-Za-z]:[\\/]/.test(allowedRoot)
    ? win32
    : posix;
  if (!pathApi.isAbsolute(target) || !pathApi.isAbsolute(allowedRoot)) {
    throw new Error("Managed paths must be absolute.");
  }
  const normalizedTarget = pathApi.resolve(target);
  const normalizedRoot = pathApi.resolve(allowedRoot);
  const child = pathApi.relative(normalizedRoot, normalizedTarget);
  if ((!allowRoot && !child) || child.startsWith(`..${pathApi.sep}`) || child === ".." || pathApi.isAbsolute(child)) {
    throw new Error(`Path is outside the Faultline-owned root: ${normalizedTarget}`);
  }
  return normalizedTarget;
}

export function currentPlatform(): FaultlinePlatform {
  if (runtimePlatform() === "win32") return "windows";
  if (runtimePlatform() === "darwin") return "macos";
  return "linux";
}
