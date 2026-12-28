import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  chown,
  lstat,
  mkdir,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { connect } from "node:net";
import { dirname, resolve } from "node:path";
import type { DeviceRole } from "@faultline/contracts";
import { assertPathContained } from "@faultline/platform-paths";
import type {
  ManagedServiceEnvironment,
  ServicePlatformAdapter,
} from "./managed-service-controller.js";
import {
  ExecFileCommandRunner,
  safeConfigurationValue,
  type PlatformCommandRunner,
} from "./platform-command.js";
import type { EndpointServiceDefinition } from "./service-controller.js";

export interface MacosLaunchdAdapterOptions {
  userAgentDirectory: string;
  machineDaemonDirectory?: string;
  machineDataDirectory?: string;
  userId?: number;
  effectiveUserId?: number;
  commandRunner?: PlatformCommandRunner;
  endpointPortOpen?: (port: number) => Promise<boolean>;
  stopTimeoutMs?: number;
}

export class MacosLaunchdAdapter implements ServicePlatformAdapter {
  private readonly runner: PlatformCommandRunner;
  private readonly machineDirectory: string;
  private readonly userId: number;

  constructor(private readonly options: MacosLaunchdAdapterOptions) {
    this.runner = options.commandRunner ?? new ExecFileCommandRunner();
    this.machineDirectory = resolve(options.machineDaemonDirectory ?? "/Library/LaunchDaemons");
    this.userId = options.userId ?? process.getuid?.() ?? 0;
  }

  startsServiceOnInstall(definition: EndpointServiceDefinition): boolean {
    return definition.role === "intake";
  }

  async install(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    const path = this.plistPath(definition.role);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, renderLaunchdPlist(
      definition,
      environment,
      nodePath,
    ), {
      encoding: "utf8",
      mode: 0o600,
    });
    await this.runner.run("launchctl", ["bootout", this.serviceTarget(definition.role)])
      .catch(() => undefined);
    await bootstrapLaunchdService(
      this.runner,
      this.domain(definition.role),
      path,
    );
    await this.runner.run("launchctl", ["enable", this.serviceTarget(definition.role)]);
    if (definition.role === "intake" && this.options.machineDataDirectory) {
      await this.installLifecycleHelper(definition, environment, nodePath);
    }
  }

  async installed(definition: EndpointServiceDefinition): Promise<boolean> {
    const endpointInstalled = await access(this.plistPath(definition.role))
      .then(() => true)
      .catch(() => false);
    if (!endpointInstalled
      || definition.role !== "intake"
      || !this.options.machineDataDirectory) {
      return endpointInstalled;
    }
    return access(this.lifecycleHelperPlistPath())
      .then(() => true)
      .catch(() => false);
  }

  async restart(definition: EndpointServiceDefinition): Promise<void> {
    const target = this.serviceTarget(definition.role);
    await restartLaunchdService(this.runner, ["kickstart", "-k", target]);
  }

  async stop(definition: EndpointServiceDefinition): Promise<void> {
    await this.runner.run("launchctl", ["bootout", this.serviceTarget(definition.role)]);
    const port = definition.role === "intake" ? 9682 : 9683;
    const portOpen = this.options.endpointPortOpen ?? isEndpointPortOpen;
    const deadline = Date.now() + (this.options.stopTimeoutMs ?? 10_000);
    while (await portOpen(port)) {
      if (Date.now() >= deadline) {
        throw new Error(
          `${definition.role} endpoint retained port ${port} after launchd stopped its supervisor.`,
        );
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }

  async remove(definition: EndpointServiceDefinition): Promise<void> {
    await this.runner.run("launchctl", ["bootout", this.serviceTarget(definition.role)])
      .catch(() => undefined);
    await unlink(this.plistPath(definition.role)).catch(ignoreMissing);
    if (definition.role === "intake" && this.options.machineDataDirectory) {
      await this.runner.run("launchctl", ["bootout", "system/com.faultline.lifecycle"])
        .catch(() => undefined);
      await unlink(this.lifecycleHelperPlistPath()).catch(ignoreMissing);
    }
  }

  private async installLifecycleHelper(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    const requestDirectory = resolve(
      this.options.machineDataDirectory!,
      "lifecycle-requests",
    );
    await mkdir(requestDirectory, { recursive: true, mode: 0o700 });
    if (process.geteuid?.() === 0) {
      await chown(requestDirectory, this.userId, -1);
    }
    await chmod(requestDirectory, 0o700);
    const metadata = await lstat(requestDirectory);
    if (!metadata.isDirectory()
      || metadata.isSymbolicLink()
      || metadata.uid !== this.userId) {
      throw new Error("The macOS lifecycle request directory owner is invalid.");
    }
    const stableRoot = resolve(dirname(this.options.machineDataDirectory!), "lifecycle");
    const stableNodePath = resolve(stableRoot, "node");
    const stableRunnerPath = resolve(stableRoot, "lifecycle-runner.js");
    await installStableLifecycleLink(
      stableNodePath,
      assertPathContained(resolve(nodePath), definition.installRoot),
      stableRoot,
    );
    await installStableLifecycleLink(
      stableRunnerPath,
      assertPathContained(
        resolve(definition.installRoot, "bin", "machine", "lifecycle-runner.js"),
        definition.installRoot,
      ),
      stableRoot,
    );
    const plistPath = this.lifecycleHelperPlistPath();
    if (await access(plistPath).then(() => true).catch(() => false)) return;
    await writeFile(
      plistPath,
      renderLifecycleHelperPlist(
        definition,
        environment.FAULTLINE_INSTALLATION_RECORD,
        stableNodePath,
        requestDirectory,
        stableRunnerPath,
      ),
      { encoding: "utf8", mode: 0o600 },
    );
    try {
      await bootstrapLaunchdService(this.runner, "system", plistPath);
      await this.runner.run(
        "launchctl",
        ["enable", "system/com.faultline.lifecycle"],
      );
    } catch (error) {
      await unlink(plistPath).catch(ignoreMissing);
      throw error;
    }
  }

  private label(role: DeviceRole): string {
    return `com.faultline.${role}`;
  }

  private domain(role: DeviceRole): string {
    return role === "developer" ? `gui/${this.userId}` : "system";
  }

  private serviceTarget(role: DeviceRole): string {
    return `${this.domain(role)}/${this.label(role)}`;
  }

  private plistPath(role: DeviceRole): string {
    const root = role === "developer"
      ? resolve(this.options.userAgentDirectory)
      : this.machineDirectory;
    return assertPathContained(resolve(root, `${this.label(role)}.plist`), root);
  }

  private lifecycleHelperPlistPath(): string {
    return assertPathContained(
      resolve(this.machineDirectory, "com.faultline.lifecycle.plist"),
      this.machineDirectory,
    );
  }
}

export function renderLifecycleHelperPlist(
  definition: EndpointServiceDefinition,
  installationRecordPath: string,
  nodePath: string,
  requestDirectory: string,
  lifecycleRunnerPath = resolve(
    definition.installRoot,
    "bin",
    "machine",
    "lifecycle-runner.js",
  ),
): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<plist version=\"1.0\"><dict>",
    "<key>Label</key><string>com.faultline.lifecycle</string>",
    `<key>ProgramArguments</key><array><string>${xml(nodePath)}</string><string>${xml(lifecycleRunnerPath)}</string><string>--request-directory</string><string>${xml(requestDirectory)}</string><string>--installation-record</string><string>${xml(installationRecordPath)}</string></array>`,
    `<key>QueueDirectories</key><dict><key>${xml(requestDirectory)}</key><true/></dict>`,
    "<key>StartInterval</key><integer>15</integer>",
    "<key>ProcessType</key><string>Background</string>",
    "<key>ThrottleInterval</key><integer>5</integer>",
    "<key>Umask</key><integer>63</integer>",
    "</dict></plist>",
    "",
  ].join("\n");
}

async function installStableLifecycleLink(
  linkPath: string,
  targetPath: string,
  stableRoot: string,
): Promise<void> {
  await mkdir(stableRoot, { recursive: true, mode: 0o755 });
  const rootMetadata = await lstat(stableRoot);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error("The stable macOS lifecycle directory is invalid.");
  }
  const path = assertPathContained(linkPath, stableRoot);
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && !existing.isSymbolicLink()) {
    throw new Error("The stable macOS lifecycle link is invalid.");
  }
  const temporary = assertPathContained(
    resolve(stableRoot, `.${randomUUID()}.tmp`),
    stableRoot,
  );
  await symlink(targetPath, temporary);
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(ignoreMissing);
    throw error;
  }
}

export function renderLaunchdPlist(
  definition: EndpointServiceDefinition,
  environment: ManagedServiceEnvironment,
  nodePath: string,
): string {
  const projectRoot = resolve(dirname(definition.identityPath));
  const environmentXml = Object.entries(environment)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([name, value]) => `<key>${xml(name)}</key><string>${xml(value)}</string>`)
    .join("");
  const executablePath = definition.role === "developer"
    ? "<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>"
    : "";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    "<plist version=\"1.0\"><dict>",
    `<key>Label</key><string>com.faultline.${definition.role}</string>`,
    `<key>ProgramArguments</key><array><string>${xml(nodePath)}</string><string>${xml(definition.supervisorEntrypoint)}</string></array>`,
    `<key>WorkingDirectory</key><string>${xml(projectRoot)}</string>`,
    `<key>EnvironmentVariables</key><dict>${environmentXml}${executablePath}</dict>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><true/>",
    "<key>AbandonProcessGroup</key><false/>",
    "<key>ExitTimeOut</key><integer>10</integer>",
    "<key>ProcessType</key><string>Background</string>",
    "</dict></plist>",
    "",
  ].join("\n");
}

function isEndpointPortOpen(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(open);
    };
    socket.setTimeout(250);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

function xml(value: string): string {
  return safeConfigurationValue(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== "ENOENT") throw error;
}

async function bootstrapLaunchdService(
  runner: PlatformCommandRunner,
  domain: string,
  path: string,
): Promise<void> {
  let failure: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await runner.run("launchctl", ["bootstrap", domain, path]);
      return;
    } catch (error) {
      failure = error;
      if (!isTransientLaunchdTransition(error) || attempt === 99) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }
  throw failure;
}

async function restartLaunchdService(
  runner: PlatformCommandRunner,
  arguments_: string[],
): Promise<void> {
  let failure: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await runner.run("launchctl", arguments_);
      return;
    } catch (error) {
      failure = error;
      if (!isTransientLaunchdTransition(error) || attempt === 99) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }
  throw failure;
}

function isTransientLaunchdTransition(error: unknown): boolean {
  const detail = error instanceof Error
    ? `${error.message} ${String((error as Error & { stderr?: unknown }).stderr ?? "")}`
    : String(error);
  return /Bootstrap failed:\s*5\b|Input\/output error|Operation already in progress|Could not find service/i
    .test(detail);
}
