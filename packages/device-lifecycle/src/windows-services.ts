import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { userInfo } from "node:os";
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

export interface WindowsServiceAdapterOptions {
  commandRunner?: PlatformCommandRunner;
  interactiveAccount?: string;
}

export class WindowsServiceAdapter implements ServicePlatformAdapter {
  private readonly runner: PlatformCommandRunner;
  private readonly account: string;

  constructor(options: WindowsServiceAdapterOptions = {}) {
    this.runner = options.commandRunner ?? new ExecFileCommandRunner();
    this.account = options.interactiveAccount ?? windowsAccount();
  }

  async install(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    if (definition.role === "developer") {
      await this.installDeveloperTask(definition, environment, nodePath);
      return;
    }
    await this.installIntakeService(definition, environment, nodePath);
  }

  async installed(definition: EndpointServiceDefinition): Promise<boolean> {
    return access(this.registrationPath(definition)).then(() => true).catch(() => false);
  }

  async restart(definition: EndpointServiceDefinition): Promise<void> {
    if (definition.role === "developer") {
      await this.runner.run("schtasks.exe", ["/End", "/TN", developerTaskName()])
        .catch(() => undefined);
      await this.runner.run("schtasks.exe", ["/Run", "/TN", developerTaskName()]);
      return;
    }
    await this.runner.run(requiredWrapper(definition), ["restart"]);
  }

  async stop(definition: EndpointServiceDefinition): Promise<void> {
    if (definition.role === "developer") {
      await this.runner.run("schtasks.exe", ["/End", "/TN", developerTaskName()]);
      return;
    }
    await this.runner.run(requiredWrapper(definition), ["stop"]);
  }

  async remove(definition: EndpointServiceDefinition): Promise<void> {
    if (definition.role === "developer") {
      await this.runner.run("schtasks.exe", ["/End", "/TN", developerTaskName()])
        .catch(() => undefined);
      await this.runner.run("schtasks.exe", ["/Delete", "/TN", developerTaskName(), "/F"])
        .catch(() => undefined);
      await Promise.all([
        unlink(this.registrationPath(definition)).catch(ignoreMissing),
        unlink(developerEnvironmentPath(definition)).catch(ignoreMissing),
        unlink(developerLauncherPath(definition)).catch(ignoreMissing),
      ]);
      return;
    }
    const wrapper = requiredWrapper(definition);
    await this.runner.run(wrapper, ["uninstall"]).catch(() => undefined);
    await unlink(this.registrationPath(definition)).catch(ignoreMissing);
  }

  private async installDeveloperTask(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    const environmentPath = developerEnvironmentPath(definition);
    const launcherPath = developerLauncherPath(definition);
    const xmlPath = this.registrationPath(definition);
    await mkdir(dirname(environmentPath), { recursive: true });
    await writeFile(environmentPath, `${JSON.stringify({
      ...environment,
      FAULTLINE_AGENT_SUPERVISOR: definition.supervisorEntrypoint,
    }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(launcherPath, developerLauncherSource(), {
      encoding: "utf8",
      mode: 0o600,
    });
    await writeFile(
      xmlPath,
      `\uFEFF${renderWindowsTaskXml(definition, nodePath, launcherPath, this.account)}`,
      { encoding: "utf16le", mode: 0o600 },
    );
    await this.runner.run("schtasks.exe", [
      "/Create",
      "/TN",
      developerTaskName(),
      "/XML",
      xmlPath,
      "/F",
    ]);
  }

  private async installIntakeService(
    definition: EndpointServiceDefinition,
    environment: ManagedServiceEnvironment,
    nodePath: string,
  ): Promise<void> {
    const wrapper = requiredWrapper(definition);
    const xmlPath = this.registrationPath(definition);
    await mkdir(dirname(xmlPath), { recursive: true });
    await writeFile(xmlPath, renderWinswXml(definition, environment, nodePath), {
      encoding: "utf8",
      mode: 0o600,
    });
    await this.runner.run(wrapper, ["install"]).catch(async () => {
      await this.runner.run(wrapper, ["refresh"]);
    });
  }

  private registrationPath(definition: EndpointServiceDefinition): string {
    if (definition.role === "developer") {
      return resolve(dirname(definition.identityPath), "FaultlineDeveloperTask.xml");
    }
    const wrapper = requiredWrapper(definition);
    return resolve(dirname(wrapper), `${basename(wrapper, extname(wrapper))}.xml`);
  }
}

export function renderWindowsTaskXml(
  definition: EndpointServiceDefinition,
  nodePath: string,
  launcherPath: string,
  account: string,
): string {
  const projectRoot = resolve(dirname(definition.identityPath));
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo><Description>Runs Faultline Developer only while its owning user is logged in.</Description></RegistrationInfo>",
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xml(account)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${xml(account)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><StartWhenAvailable>true</StartWhenAvailable><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>",
    `  <Actions Context="Author"><Exec><Command>${xml(nodePath)}</Command><Arguments>&quot;${xml(launcherPath)}&quot;</Arguments><WorkingDirectory>${xml(projectRoot)}</WorkingDirectory></Exec></Actions>`,
    "</Task>",
    "",
  ].join("\r\n");
}

export function renderWinswXml(
  definition: EndpointServiceDefinition,
  environment: ManagedServiceEnvironment,
  nodePath: string,
): string {
  const projectRoot = resolve(dirname(definition.identityPath));
  const variables = Object.entries(environment)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([name, value]) => `  <env name="${xml(name)}" value="${xml(value)}"/>`);
  return [
    "<service>",
    "  <id>FaultlineIntake</id>",
    "  <name>Faultline Intake</name>",
    "  <description>Faultline broker-controlled telemetry intake endpoint.</description>",
    `  <executable>${xml(nodePath)}</executable>`,
    `  <arguments>&quot;${xml(definition.supervisorEntrypoint)}&quot;</arguments>`,
    `  <workingdirectory>${xml(projectRoot)}</workingdirectory>`,
    ...variables,
    "  <startmode>Automatic</startmode>",
    "  <onfailure action=\"restart\" delay=\"5 sec\"/>",
    "  <stoptimeout>2 min</stoptimeout>",
    "  <log mode=\"roll-by-size\"><sizeThreshold>10240</sizeThreshold><keepFiles>8</keepFiles></log>",
    "</service>",
    "",
  ].join("\r\n");
}

function developerLauncherSource(): string {
  return [
    'import { spawn } from "node:child_process";',
    'import { readFileSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    'const root = new URL(".", import.meta.url);',
    'const environment = JSON.parse(readFileSync(new URL("developer-service-environment.json", root), "utf8"));',
    'const supervisor = environment.FAULTLINE_AGENT_SUPERVISOR;',
    'delete environment.FAULTLINE_AGENT_SUPERVISOR;',
    'const child = spawn(process.execPath, [supervisor], { env: { ...process.env, ...environment }, windowsHide: true, stdio: "ignore" });',
    'for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));',
    'child.once("exit", (code) => { process.exitCode = code ?? 1; });',
    "",
  ].join("\n");
}

function developerEnvironmentPath(definition: EndpointServiceDefinition): string {
  return resolve(dirname(definition.identityPath), "developer-service-environment.json");
}

function developerLauncherPath(definition: EndpointServiceDefinition): string {
  return resolve(dirname(definition.identityPath), "developer-user-host.mjs");
}

function requiredWrapper(definition: EndpointServiceDefinition): string {
  if (!definition.serviceWrapperPath) {
    throw new Error("Windows Intake requires the signed service-wrapper component.");
  }
  return resolve(definition.serviceWrapperPath);
}

function developerTaskName(): string {
  return "Faultline Developer";
}

function windowsAccount(): string {
  const user = process.env.USERNAME?.trim() || userInfo().username;
  const domain = process.env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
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
