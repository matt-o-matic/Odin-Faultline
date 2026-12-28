import {
  redactCredentials,
  type LocalDeviceStatusProjection,
  type LocalDiagnosticResult,
} from "@faultline/contracts";
import type {
  LocalLogExcerpt,
  LocalRemovalRequest,
  LocalRemovalResult,
  LocalSupportBundleArtifact,
} from "@faultline/local-manager";
import {
  CliUsageError,
  parseCommand,
  type AgentCliCommand,
  type CliLogComponent,
  type CliRoleSelection,
} from "./command.js";
import { runTerminalMenu } from "./tui.js";

export const CliExitCode = {
  success: 0,
  usage: 2,
  unavailable: 3,
  unhealthy: 4,
  failed: 5,
  cancelled: 130,
} as const;

export interface AgentCliIo {
  readonly interactive: boolean;
  stdout(value: string): void;
  stderr(value: string): void;
  question(prompt: string): Promise<string>;
  secret(prompt: string): Promise<string>;
}

export interface LocalEngineStatus {
  id: string;
  label: string;
  state: "connected" | "attention" | "unknown";
  detail: string;
}

export interface AgentCliServices {
  status(): Promise<LocalDeviceStatusProjection>;
  engines(): Promise<LocalEngineStatus[]>;
  logs(
    component?: CliLogComponent,
    maximumBytes?: number,
  ): Promise<LocalLogExcerpt[]>;
  doctor(): Promise<LocalDiagnosticResult[]>;
  supportBundle(): Promise<LocalSupportBundleArtifact>;
  update(): Promise<LocalDeviceStatusProjection>;
  repairPackage(
    payloadRoot: string,
    role?: CliRoleSelection,
  ): Promise<{ operationId: string; roles: string[]; resumed: boolean }>;
  repairInstaller(
    installer: string,
    role?: CliRoleSelection,
    quiet?: boolean,
  ): Promise<void>;
  remove(input: LocalRemovalRequest): Promise<LocalRemovalResult>;
  enroll(installer: string): Promise<void>;
  install(payloadRoot: string): Promise<{
    deviceId?: string;
    authorizedRoles: string[];
  }>;
  upgrade(payloadRoot: string): Promise<{
    fromVersion: string;
    toVersion: string;
  }>;
  machineEnrollment(
    payloadRoot: string,
    ownerUserId: number,
    action: "complete" | "cancel" | "synchronize",
  ): Promise<void>;
  verify(payloadRoot: string): Promise<{
    version: string;
    platform: string;
    architecture: string;
    componentCount: number;
  }>;
}

export class CliUnavailableError extends Error {}
export class CliCancelledError extends Error {}

export async function runAgentCli(
  arguments_: readonly string[],
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<number> {
  let command: AgentCliCommand;
  try {
    command = parseCommand(arguments_, io.interactive);
  } catch (error) {
    return reportFailure("command", false, error, io);
  }
  try {
    const outcome = await executeCommand(command, io, services);
    return outcome;
  } catch (error) {
    return reportFailure(command.name, command.json, error, io);
  }
}

async function executeCommand(
  command: AgentCliCommand,
  io: AgentCliIo,
  services: AgentCliServices,
): Promise<number> {
  if (command.name === "help") {
    output(command, io, helpDocument(), helpText());
    return CliExitCode.success;
  }
  if (command.name === "self-check") {
    output(
      command,
      io,
      { state: "healthy" },
      "Faultline local manager healthy.\n",
    );
    return CliExitCode.success;
  }
  if (command.name === "tui") {
    requireInteractive(io, "The terminal interface requires an interactive TTY.");
    await runTerminalMenu(io, services);
    return CliExitCode.success;
  }
  if (command.name === "status") {
    const status = await services.status();
    const engines = await services.engines();
    output(
      command,
      io,
      { ...status, engines },
      formatStatus(status, engines),
    );
    return CliExitCode.success;
  }
  if (command.name === "logs") {
    const logs = await services.logs(command.component, command.maximumBytes);
    output(command, io, logs, formatLogs(logs));
    return CliExitCode.success;
  }
  if (command.name === "doctor") {
    const diagnostics = await services.doctor();
    output(command, io, diagnostics, formatDiagnostics(diagnostics));
    return diagnostics.some((result) => result.state === "fail")
      ? CliExitCode.unhealthy
      : CliExitCode.success;
  }
  if (command.name === "support-bundle") {
    const artifact = await services.supportBundle();
    output(command, io, artifact, [
      `Created ${artifact.file}`,
      `${formatBytes(artifact.size)} · SHA-256 ${artifact.sha256}`,
      `Saved to ${artifact.path}`,
      "",
    ].join("\n"));
    return CliExitCode.success;
  }
  if (command.name === "update") {
    const status = await services.update();
    output(
      command,
      io,
      status,
      status.desiredVersion
        && status.desiredVersion !== status.managerVersion
        ? `Requested reconciliation to broker-selected release ${status.desiredVersion}.\n`
        : `Faultline ${status.managerVersion} is the broker-selected release.\n`,
    );
    return CliExitCode.success;
  }
  if (command.name === "repair") {
    if (command.payloadRoot) {
      const result = await services.repairPackage(
        command.payloadRoot,
        command.role,
      );
      output(command, io, result, [
        `Repair ${result.operationId} restored ${result.roles.join(" + ")}${
          result.resumed ? " after resuming interrupted work" : ""
        }.`,
        "",
      ].join("\n"));
    } else {
      await services.repairInstaller(
        command.installer!,
        command.role,
        command.json,
      );
      output(
        command,
        io,
        { state: "completed" },
        "The signed installer completed Device repair.\n",
      );
    }
    return CliExitCode.success;
  }
  if (command.name === "remove") {
    await confirmRemoval(command, io);
    const result = await services.remove({
      ...(command.role ? { endpointRole: command.role } : {}),
      removeWorktrees: command.removeWorktrees,
      removeMetadata: command.removeMetadata,
      allowOffline: command.allowOffline,
    });
    output(command, io, result, `${result.detail}\n`);
    return CliExitCode.success;
  }
  if (command.name === "enroll") {
    requireInteractive(
      io,
      "Enrollment requires an interactive TTY for hidden pairing-key entry.",
    );
    await services.enroll(command.installer);
    io.stdout("The signed installer completed enrollment.\n");
    return CliExitCode.success;
  }
  if (command.name === "install") {
    requireInteractive(
      io,
      "Installation requires an interactive TTY for hidden pairing-key entry.",
    );
    const result = await services.install(command.payloadRoot);
    io.stdout(
      `Faultline ${result.deviceId ?? "Device"} is active with ${
        result.authorizedRoles.join(" + ")
      }.\nUse \`faultline status\` to inspect local readiness.\n`,
    );
    return CliExitCode.success;
  }
  if (command.name === "package-upgrade") {
    const result = await services.upgrade(command.payloadRoot);
    io.stdout(
      `Faultline Device ${result.fromVersion} -> ${result.toVersion} succeeded.\n`,
    );
    return CliExitCode.success;
  }
  if (command.name === "machine-enrollment") {
    await services.machineEnrollment(
      command.payloadRoot,
      command.ownerUserId,
      command.action,
    );
    return CliExitCode.success;
  }
  const result = await services.verify(command.payloadRoot);
  output(command, io, result, [
    `Verified Faultline Device release ${result.version} for ${
      result.platform
    }/${result.architecture} (${result.componentCount} components).`,
    "",
  ].join("\n"));
  return CliExitCode.success;
}

async function confirmRemoval(
  command: Extract<AgentCliCommand, { name: "remove" }>,
  io: AgentCliIo,
): Promise<void> {
  if (command.confirmed) return;
  if (command.json || !io.interactive) {
    throw new CliUsageError(
      "remove requires --yes in non-interactive or JSON mode.",
    );
  }
  const target = command.role
    ? `the ${command.role} endpoint`
    : "this entire Faultline Device";
  const offline = command.allowOffline
    ? " The Hub may retain a stale Device entry."
    : "";
  const answer = await io.question(
    `Remove ${target}?${offline} Type REMOVE to continue: `,
  );
  if (answer.trim() !== "REMOVE") {
    throw new CliCancelledError("Removal cancelled.");
  }
}

function requireInteractive(io: AgentCliIo, message: string): void {
  if (!io.interactive) throw new CliUsageError(message);
}

function output(
  command: { name: string; json: boolean },
  io: AgentCliIo,
  data: unknown,
  text: string,
): void {
  io.stdout(command.json
    ? `${JSON.stringify({
        schemaVersion: 1,
        command: command.name,
        ok: true,
        data,
      })}\n`
    : text);
}

function reportFailure(
  command: string,
  json: boolean,
  error: unknown,
  io: AgentCliIo,
): number {
  const detail = safeError(error);
  io.stderr(json
    ? `${JSON.stringify({
        schemaVersion: 1,
        command,
        ok: false,
        error: {
          code: errorCode(error),
          detail,
        },
      })}\n`
    : `${detail}\n`);
  if (error instanceof CliUsageError) return CliExitCode.usage;
  if (error instanceof CliUnavailableError) return CliExitCode.unavailable;
  if (error instanceof CliCancelledError) return CliExitCode.cancelled;
  return CliExitCode.failed;
}

function errorCode(error: unknown): string {
  if (error instanceof CliUsageError) return "usage";
  if (error instanceof CliUnavailableError) return "unavailable";
  if (error instanceof CliCancelledError) return "cancelled";
  return "operation_failed";
}

function safeError(error: unknown): string {
  return redactCredentials(
    error instanceof Error ? error.message : "Faultline failed.",
  ).replace(/[\0\r]/g, "").slice(0, 2_000);
}

function formatStatus(
  value: LocalDeviceStatusProjection,
  engines: LocalEngineStatus[] = [],
): string {
  return [
    `${value.friendlyName} (${value.hostname})`,
    `Device: ${value.deviceId ?? "not enrolled"}`,
    `State: ${value.enrollmentState}`,
    `Assurance: ${value.assuranceLevel ?? "unknown"}`,
    `Broker: ${value.brokerConnection}`,
    `Release: ${value.managerVersion}${
      value.desiredVersion ? ` · desired ${value.desiredVersion}` : ""
    }`,
    ...value.endpoints.map((endpoint) =>
      `${endpoint.role}: ${endpoint.lifecycleState} · ${
        endpoint.healthState
      } · ${endpoint.readinessState} · ${endpoint.connectionState}`),
    ...engines.map((engine) =>
      `${engine.label}: ${engine.state} · ${engine.detail}`),
    "",
  ].join("\n");
}

function formatLogs(logs: LocalLogExcerpt[]): string {
  if (!logs.length) return "No matching Faultline component logs are available.\n";
  return `${logs.map((log) => [
    `== ${log.component} · ${log.file}${
      log.truncated ? " · tail truncated" : ""
    } ==`,
    log.content,
  ].join("\n")).join("\n")}\n`;
}

function formatDiagnostics(results: LocalDiagnosticResult[]): string {
  return `${results.map((result) =>
    `[${result.state.toUpperCase()}] ${result.summary}${
      result.detail ? `\n  ${result.detail}` : ""
    }`).join("\n")}\n`;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

function helpDocument() {
  return {
    commands: [
      "status",
      "logs",
      "doctor",
      "support-bundle",
      "update",
      "repair",
      "remove",
      "enroll",
      "tui",
    ],
    json: ["status", "logs", "doctor", "support-bundle", "update", "repair", "remove"],
  };
}

function helpText(): string {
  return [
    "Faultline local manager",
    "",
    "  faultline                         Open the interactive terminal manager",
    "  faultline status [--json]",
    "  faultline logs [--component <name>] [--bytes <1024..1048576>] [--json]",
    "  faultline doctor [--json]",
    "  faultline support-bundle [--json]",
    "  faultline update [--json]",
    "  faultline repair --installer <signed.run> [--role all|developer|intake] [--json]",
    "  faultline enroll --installer <signed.run>",
    "  faultline remove [--role developer|intake] [--remove-worktrees]",
    "                   [--keep-metadata] [--offline] [--yes] [--json]",
    "",
    "Enrollment is always interactive. Pairing keys are accepted only through",
    "hidden terminal input inside the signed installer.",
    "",
  ].join("\n");
}
