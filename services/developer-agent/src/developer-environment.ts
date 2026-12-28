import { spawn, type ChildProcess } from "node:child_process";
import { userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";

const ENVIRONMENT_MARKER = "\0FAULTLINE_DEVELOPER_ENVIRONMENT\0";
const SHELL_COMMAND = `printf '${ENVIRONMENT_MARKER.replaceAll("\0", "\\0")}'; /usr/bin/env -0`;
const DEFAULT_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TOOLCHAIN_ENVIRONMENT_NAMES = new Set([
  "PATH",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "JAVA_HOME",
  "JDK_HOME",
  "DOTNET_ROOT",
  "DOTNET_ROOT_X64",
  "DOTNET_ROOT_X86",
  "BUN_INSTALL",
  "PNPM_HOME",
  "NVM_BIN",
  "NVM_DIR",
  "VOLTA_HOME",
  "SDKMAN_DIR",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_CONFIG_DIR",
  "MISE_DATA_DIR",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY",
  "PKG_CONFIG_PATH",
]);

interface DeveloperAccount {
  username: string;
  homedir: string;
  shell: string;
}

export interface DeveloperEnvironmentObservation {
  status: "applied" | "failed" | "unchanged";
  shell?: string;
  imported: number;
  failure?: string;
}

export interface DeveloperEnvironmentOptions {
  platform?: NodeJS.Platform;
  account?: DeveloperAccount;
  target?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  launch?: typeof spawn;
}

export async function initializeDeveloperEnvironment(
  options: DeveloperEnvironmentOptions = {},
): Promise<DeveloperEnvironmentObservation> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    return { status: "unchanged", imported: 0 };
  }
  const identity = options.account ?? userInfo();
  const account: DeveloperAccount = {
    username: identity.username,
    homedir: identity.homedir,
    shell: identity.shell ?? "",
  };
  try {
    const captured = await captureDeveloperShellEnvironment({
      ...options,
      platform,
      account,
    });
    const target = options.target ?? process.env;
    for (const [name, value] of Object.entries(captured)) {
      target[name] = value;
    }
    return {
      status: "applied",
      shell: basename(account.shell),
      imported: Object.keys(captured).length,
    };
  } catch (error) {
    return {
      status: "failed",
      shell: basename(account.shell),
      imported: 0,
      failure: environmentFailure(error),
    };
  }
}

export async function captureDeveloperShellEnvironment(
  options: DeveloperEnvironmentOptions & {
    account: DeveloperAccount;
    platform: "darwin" | "linux";
  },
): Promise<Record<string, string>> {
  const { account } = options;
  if (!isAbsolute(account.shell) || !isAbsolute(account.homedir)) {
    throw new Error("The owning user's configured shell or home directory is invalid.");
  }
  const output = await runShellProbe(
    account,
    options.launch ?? spawn,
    options.timeoutMs,
  );
  return parseShellEnvironment(output, account.shell);
}

export function developerSubprocessEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" && allowedEnvironmentName(entry[0]),
    ),
  );
}

function runShellProbe(
  account: DeveloperAccount,
  launch: typeof spawn,
  timeoutMs: number | undefined,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = launch(account.shell, ["-ilc", SHELL_COMMAND], {
      cwd: account.homedir,
      detached: true,
      env: shellProbeEnvironment(account),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    let outputBytes = 0;
    let failure: Error | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
      failure = new Error("The configured shell environment probe timed out.");
      terminateProcessGroup(child, "SIGTERM");
      forceTimer = setTimeout(() => terminateProcessGroup(child, "SIGKILL"), 500);
    }, timeoutMs);
    const capture = (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes <= MAX_OUTPUT_BYTES) {
        output += chunk.toString("utf8");
        return;
      }
      failure = new Error("The configured shell environment probe produced too much output.");
      terminateProcessGroup(child, "SIGTERM");
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", (chunk: Buffer) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_OUTPUT_BYTES && !failure) {
        failure = new Error("The configured shell environment probe produced too much output.");
        terminateProcessGroup(child, "SIGTERM");
      }
    });
    child.once("error", () => {
      failure = new Error("The configured user shell could not be started.");
    });
    child.once("exit", () => {
      terminateProcessGroup(child, "SIGTERM");
      forceTimer ??= setTimeout(() => terminateProcessGroup(child, "SIGKILL"), 500);
    });
    child.once("close", (code) => {
      if (timeout) clearTimeout(timeout);
      if (forceTimer) clearTimeout(forceTimer);
      if (failure) {
        rejectPromise(failure);
      } else if (code !== 0) {
        rejectPromise(new Error(`The configured user shell exited with code ${code ?? "unknown"}.`));
      } else {
        resolvePromise(output);
      }
    });
  });
}

function shellProbeEnvironment(account: DeveloperAccount): NodeJS.ProcessEnv {
  return {
    HOME: account.homedir,
    USER: account.username,
    LOGNAME: account.username,
    SHELL: account.shell,
    PATH: DEFAULT_PATH,
    TERM: "dumb",
    LANG: process.env.LANG ?? "C.UTF-8",
    ...copyEnvironment(["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]),
  };
}

function copyEnvironment(names: string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) =>
    process.env[name] ? [[name, process.env[name]!]] : []));
}

function parseShellEnvironment(
  output: string,
  shell: string,
): Record<string, string> {
  const marker = output.lastIndexOf(ENVIRONMENT_MARKER);
  if (marker < 0) {
    throw new Error("The configured shell did not return an environment snapshot.");
  }
  const environment: Record<string, string> = {};
  for (const entry of output.slice(marker + ENVIRONMENT_MARKER.length).split("\0")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const name = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (!allowedEnvironmentName(name) || !safeEnvironmentValue(value)) continue;
    environment[name] = name === "PATH" ? safePath(value) : value;
  }
  environment.SHELL = shell;
  if (!environment.PATH) {
    throw new Error("The configured shell returned no safe executable search path.");
  }
  return environment;
}

function allowedEnvironmentName(name: string): boolean {
  return TOOLCHAIN_ENVIRONMENT_NAMES.has(name) || /^LC_[A-Z_]+$/.test(name);
}

function safeEnvironmentValue(value: string): boolean {
  return value.length <= 32_768 && !/[\0\r\n]/.test(value);
}

function safePath(value: string): string {
  return [...new Set(value.split(":").filter((entry) =>
    entry.length > 0 && isAbsolute(entry) && safeEnvironmentValue(entry)))]
    .join(":");
}

function terminateProcessGroup(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
  }
}

function environmentFailure(error: unknown): string {
  return error instanceof Error
    ? error.message.slice(0, 1_000)
    : "The configured user shell environment is unavailable.";
}
