import { access, mkdir, unlink, writeFile } from "node:fs/promises";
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

export interface LinuxSystemdAdapterOptions {
  userUnitDirectory: string;
  machineUnitDirectory?: string;
  developerUserLabel?: string;
  developerUserId?: number;
  effectiveUserId?: number;
  commandRunner?: PlatformCommandRunner;
}

export class LinuxSystemdAdapter implements ServicePlatformAdapter {
  private readonly runner: PlatformCommandRunner;
  private readonly machineUnitDirectory: string;

  constructor(private readonly options: LinuxSystemdAdapterOptions) {
    this.runner = options.commandRunner ?? new ExecFileCommandRunner();
    this.machineUnitDirectory = resolve(options.machineUnitDirectory ?? "/etc/systemd/system");
  }

  async install(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    const environmentPath = this.environmentPath(definition);
    const unitPath = this.unitPath(definition.role);
    await mkdir(dirname(environmentPath), { recursive: true });
    await mkdir(dirname(unitPath), { recursive: true });
    await writeFile(environmentPath, renderEnvironment(environment), {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(unitPath, renderSystemdUnit(definition, environmentPath, nodePath), {
      encoding: "utf8",
      mode: 0o644,
    });
    await this.systemctl(definition.role, ["daemon-reload"]);
    await this.systemctl(definition.role, ["enable", this.unitName(definition.role)]);
  }

  async installed(definition: EndpointServiceDefinition): Promise<boolean> {
    return access(this.unitPath(definition.role)).then(() => true).catch(() => false);
  }

  restart(definition: EndpointServiceDefinition): Promise<void> {
    return this.systemctl(definition.role, ["restart", this.unitName(definition.role)]);
  }

  stop(definition: EndpointServiceDefinition): Promise<void> {
    return this.systemctl(definition.role, ["stop", this.unitName(definition.role)]);
  }

  async remove(definition: EndpointServiceDefinition): Promise<void> {
    await this.systemctl(definition.role, ["disable", "--now", this.unitName(definition.role)])
      .catch(() => undefined);
    await unlink(this.unitPath(definition.role)).catch(ignoreMissing);
    await unlink(this.environmentPath(definition)).catch(ignoreMissing);
    await this.systemctl(definition.role, ["daemon-reload"]);
  }

  private unitName(role: DeviceRole): string {
    return `faultline-${role}.service`;
  }

  private unitPath(role: DeviceRole): string {
    const root = role === "developer"
      ? resolve(this.options.userUnitDirectory)
      : this.machineUnitDirectory;
    return assertPathContained(resolve(root, this.unitName(role)), root);
  }

  private environmentPath(definition: EndpointServiceDefinition): string {
    const root = resolve(dirname(definition.identityPath));
    return assertPathContained(resolve(root, "service.env"), root);
  }

  private async systemctl(role: DeviceRole, args: string[]): Promise<void> {
    if (role === "developer"
      && this.options.developerUserLabel
      && this.options.developerUserId !== undefined) {
      const label = safeLinuxUserLabel(this.options.developerUserLabel);
      const id = safeLinuxUserId(this.options.developerUserId);
      const effectiveUserId =
        this.options.effectiveUserId ?? process.geteuid?.();
      if (effectiveUserId === 0) {
        await this.runner.run("systemctl", [
          "start",
          `user@${id}.service`,
        ]);
        return this.runner.run("runuser", [
          "--user",
          label,
          "--",
          "env",
          `XDG_RUNTIME_DIR=/run/user/${id}`,
          `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${id}/bus`,
          "systemctl",
          "--user",
          ...args,
        ]);
      }
      if (effectiveUserId !== undefined && effectiveUserId !== id) {
        throw new Error(
          "The Developer service can be controlled only by its owning user.",
        );
      }
    }
    return this.runner.run("systemctl", [
      ...(role === "developer" ? ["--user"] : []),
      ...args,
    ]);
  }
}

function safeLinuxUserLabel(value: string): string {
  if (!/^[a-z_][a-z0-9_-]{0,31}\$?$/i.test(value)) {
    throw new Error("The developer account is not a supported Linux user label.");
  }
  return value;
}

function safeLinuxUserId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("The developer account has an invalid Linux user ID.");
  }
  return value;
}

export function renderSystemdUnit(
  definition: EndpointServiceDefinition,
  environmentPath: string,
  nodePath: string,
): string {
  const projectRoot = resolve(dirname(definition.identityPath));
  return [
    "[Unit]",
    `Description=Faultline ${definition.role} endpoint`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${systemdPath(projectRoot)}`,
    `EnvironmentFile=${systemdPath(environmentPath)}`,
    `ExecStart=${systemdQuote(nodePath)} ${systemdQuote(definition.supervisorEntrypoint)}`,
    "Restart=always",
    "RestartSec=3",
    "UMask=0077",
    "NoNewPrivileges=true",
    // Mount-namespace hardening is limited to the system-scope intake unit. On
    // a user-scope unit these options force an implicit PrivateUsers mapping,
    // which makes root-owned files appear as "nobody" and breaks OpenSSH's
    // /etc/ssh ownership checks for the developer role's git operations.
    ...(definition.role === "developer"
      ? []
      : [
          "PrivateTmp=true",
          "ProtectSystem=strict",
          `ReadWritePaths=${systemdPath(projectRoot)} ${systemdPath(definition.installRoot)}`,
        ]),
    "",
    "[Install]",
    `WantedBy=${definition.role === "developer" ? "default.target" : "multi-user.target"}`,
    "",
  ].join("\n");
}

function renderEnvironment(environment: ManagedServiceEnvironment): string {
  return `${Object.entries(environment)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([name, value]) => `${name}=${systemdQuote(value)}`)
    .join("\n")}\n`;
}

function systemdQuote(value: string): string {
  return `"${safeConfigurationValue(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function systemdPath(value: string): string {
  return safeConfigurationValue(value).replace(/[\\\s"]/g, (character) =>
    `\\x${character.codePointAt(0)!.toString(16).padStart(2, "0")}`);
}

function ignoreMissing(error: NodeJS.ErrnoException): void {
  if (error.code !== "ENOENT") throw error;
}
