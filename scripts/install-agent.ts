import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { arch, homedir, platform, release } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { AgentUpdater, type PendingAgentUpdate } from "../packages/agent-runtime/src/updater.js";
import type { AgentPlatform } from "@faultline/contracts";
import {
  environmentLinesForAgent,
  managedAgentEnvironment,
} from "./agent-service-environment.js";

const execute = promisify(execFile);
const agentType = choice("--type", ["monitor", "developer"] as const);
const version = required("--version");
const brokerUrl = secureUrl(required("--broker-url"), "broker");
const releaseEndpoint = secureUrl(required("--release-endpoint"), "release");
const publicKeySource = resolve(required("--public-key-file"));
const enrollmentToken = process.env.FAULTLINE_ENROLLMENT_TOKEN?.trim();
if (!enrollmentToken) throw new Error("Set the one-time FAULTLINE_ENROLLMENT_TOKEN in this process environment. It is never written to the service configuration.");
if (
  process.env.NODE_ENV === "production"
  || process.env.FAULTLINE_COMPATIBILITY_MODE !== "true"
) {
  throw new Error(
    "The one-step agent installer is available only in explicit non-production compatibility mode.",
  );
}
const roots = defaultRoots(agentType);
const installRoot = resolve(optional("--install-root") ?? roots.install);
const dataRoot = resolve(optional("--data-root") ?? roots.data);
const azureCredentialsSource = optional("--azure-credentials-file");
if (azureCredentialsSource && agentType !== "monitor") throw new Error("--azure-credentials-file is valid only for monitor installations.");
const publicKey = (await readFile(publicKeySource, "utf8")).trim();
if (!publicKey) throw new Error("The pinned update public key file is empty.");

await mkdir(installRoot, { recursive: true });
await mkdir(dataRoot, { recursive: true });
const localControlDirectory = resolve(dataRoot, "data");
await mkdir(localControlDirectory, { recursive: true });
const localControlToken = resolve(localControlDirectory, "internal-token");
try {
  const existing = (await readFile(localControlToken, "utf8")).trim();
  if (!existing) throw new Error("empty token");
} catch {
  await writeFile(localControlToken, `${randomBytes(32).toString("base64url")}\n`, { encoding: "utf8", mode: 0o600 });
}
const updater = new AgentUpdater({
  agentType,
  platform: currentPlatform(),
  currentVersion: "0.0.0",
  releaseEndpoint,
  pinnedPublicKey: publicKey.startsWith("{") ? JSON.parse(publicKey) as JsonWebKey : publicKey,
  installRoot,
  stagingDirectory: resolve(installRoot, "staging"),
});
const result = await updater.apply(version, 0);
if (result.state !== "staged") throw new Error("Signed release installation failed: " + result.detail);
const pending = JSON.parse(await readFile(resolve(installRoot, "pending-update.json"), "utf8")) as PendingAgentUpdate;
if (pending.agentType !== agentType || pending.requestedVersion !== version) throw new Error("Staged release metadata does not match the requested agent.");
const entrypoint = resolve(pending.candidateDirectory, "agent.js");
const hostTarget = resolve(installRoot, "agent-host.js");
const publicKeyTarget = resolve(installRoot, "update-public-key.pem");
await Promise.all([
  copyFile(resolve(pending.candidateDirectory, "agent-host.js"), hostTarget),
  copyFile(publicKeySource, publicKeyTarget),
]);
await writeFile(resolve(installRoot, "current.json"), JSON.stringify({
  schemaVersion: 1,
  version,
  directory: pending.candidateDirectory,
  promotedAt: new Date().toISOString(),
}, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
await rm(resolve(installRoot, "pending-update.json"), { force: true });

const identityPath = resolve(dataRoot, agentType + "-identity.json");
const azureCredentialsTarget = azureCredentialsSource ? resolve(dataRoot, "azure-credentials.json") : undefined;
if (azureCredentialsTarget) {
  const source = resolve(azureCredentialsSource!);
  if (source !== azureCredentialsTarget) await copyFile(source, azureCredentialsTarget);
  await chmod(azureCredentialsTarget, 0o600).catch(() => undefined);
}
const serviceEnvironment: NodeJS.ProcessEnv = {
  ...process.env,
  FAULTLINE_AGENT_TYPE: agentType,
  FAULTLINE_AGENT_TRANSPORT: "fabric",
  FAULTLINE_BROKER_URL: brokerUrl,
  FAULTLINE_RELEASE_ENDPOINT: releaseEndpoint,
  FAULTLINE_UPDATE_PUBLIC_KEY_FILE: publicKeyTarget,
  FAULTLINE_AGENT_INSTALL_ROOT: installRoot,
  FAULTLINE_AGENT_IDENTITY_FILE: identityPath,
  FAULTLINE_PROJECT_ROOT: dataRoot,
  FAULTLINE_ENROLLMENT_TOKEN: enrollmentToken,
  ...(azureCredentialsTarget ? { FAULTLINE_AZURE_CREDENTIALS_FILE: azureCredentialsTarget } : {}),
  ...(process.platform === "win32" ? { FAULTLINE_WINDOWS_DPAPI_SCOPE: agentType === "monitor" ? "LocalMachine" : "CurrentUser" } : {}),
};
await execute(process.execPath, [entrypoint, "--enroll-only"], {
  cwd: dataRoot,
  env: serviceEnvironment,
  timeout: 60_000,
  windowsHide: true,
  maxBuffer: 1024 * 1024,
});
delete serviceEnvironment.FAULTLINE_ENROLLMENT_TOKEN;

if (process.argv.includes("--install-service")) await installService(serviceEnvironment, pending.candidateDirectory);
process.stdout.write(
  "Installed and enrolled Faultline " + agentType + " " + version + " at " + installRoot
  + (process.argv.includes("--install-service")
    ? ". Its service is installed and started."
    : ". Activate the pending agent in the tenant hub, then start agent-host.js with the documented service definition.")
  + "\n",
);

async function installService(environment: NodeJS.ProcessEnv, candidateDirectory: string): Promise<void> {
  const nodeTarget = resolve(installRoot, process.platform === "win32" ? "node.exe" : "node");
  await copyFile(process.execPath, nodeTarget);
  if (process.platform !== "win32") await chmod(nodeTarget, 0o755);
  if (process.platform === "win32") {
    if (agentType === "developer") return installWindowsUserTask(environment, nodeTarget);
    return installWindowsSystemService(environment, candidateDirectory, nodeTarget);
  }
  if (process.platform === "linux") return installSystemdService(environment, nodeTarget, agentType === "developer");
  return installLaunchdService(environment, nodeTarget, agentType === "developer");
}

async function installWindowsSystemService(environment: NodeJS.ProcessEnv, candidateDirectory: string, nodePath: string): Promise<void> {
  const serviceBase = "Faultline" + (agentType === "monitor" ? "Monitor" : "Developer");
  const wrapper = resolve(installRoot, serviceBase + ".exe");
  await copyFile(resolve(candidateDirectory, "service-wrapper.exe"), wrapper);
  const xml = [
    "<service>",
    "  <id>" + serviceBase + "</id>",
    "  <name>Faultline " + (agentType === "monitor" ? "Monitor Agent" : "Developer Station") + "</name>",
    "  <description>Faultline broker-controlled " + agentType + " agent.</description>",
    "  <executable>" + xmlEscape(nodePath) + "</executable>",
    "  <arguments>&quot;" + xmlEscape(resolve(installRoot, "agent-host.js")) + "&quot;</arguments>",
    "  <workingdirectory>" + xmlEscape(dataRoot) + "</workingdirectory>",
    environmentLines(environment, "xml"),
    "  <startmode>Automatic</startmode>",
    "  <onfailure action=\"restart\" delay=\"5 sec\"/>",
    "  <stoptimeout>2 min</stoptimeout>",
    "  <log mode=\"roll-by-size\"><sizeThreshold>10240</sizeThreshold><keepFiles>8</keepFiles></log>",
    "</service>",
    "",
  ].join("\n");
  await writeFile(resolve(installRoot, serviceBase + ".xml"), xml, "utf8");
  await restrictWindowsSystemServicePath(installRoot);
  await restrictWindowsSystemServicePath(dataRoot);
  await execute(wrapper, ["install"], { windowsHide: true, timeout: 60_000 });
  await execute(wrapper, ["start"], { windowsHide: true, timeout: 60_000 });
}

async function installWindowsUserTask(environment: NodeJS.ProcessEnv, nodePath: string): Promise<void> {
  const environmentPath = resolve(installRoot, "service-environment.json");
  const launcherPath = resolve(installRoot, "developer-user-host.mjs");
  const logDirectory = resolve(dataRoot, "logs");
  await mkdir(logDirectory, { recursive: true });
  await writeFile(environmentPath, JSON.stringify(Object.fromEntries(managedEnvironment(environment)), null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await writeFile(launcherPath, [
    'import { spawn } from "node:child_process";',
    'import { createWriteStream, readFileSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    'const root = new URL(".", import.meta.url);',
    'const environment = JSON.parse(readFileSync(new URL("service-environment.json", root), "utf8"));',
    `const log = createWriteStream(${JSON.stringify(resolve(logDirectory, "developer.log"))}, { flags: "a" });`,
    'const child = spawn(process.execPath, [fileURLToPath(new URL("agent-host.js", root))], { env: { ...process.env, ...environment }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });',
    'child.stdout.pipe(log); child.stderr.pipe(log);',
    'for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));',
    'child.once("exit", (code) => { log.end(); process.exitCode = code ?? 1; });',
    "",
  ].join("\n"), { encoding: "utf8", mode: 0o600 });
  const user = (await execute("whoami", [], { windowsHide: true, timeout: 10_000 })).stdout.trim();
  if (!user) throw new Error("Could not determine the current Windows account for the developer-station task.");
  const taskName = "Faultline Developer Station";
  const taskXmlPath = resolve(installRoot, "FaultlineDeveloperTask.xml");
  const taskXml = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo><Description>Runs the Faultline developer station in its owner's interactive account so local engine and SCM logins remain available.</Description></RegistrationInfo>",
    `  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${xmlEscape(user)}</UserId></LogonTrigger></Triggers>`,
    `  <Principals><Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>`,
    "  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><Hidden>true</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure></Settings>",
    `  <Actions Context="Author"><Exec><Command>${xmlEscape(nodePath)}</Command><Arguments>&quot;${xmlEscape(launcherPath)}&quot;</Arguments><WorkingDirectory>${xmlEscape(dataRoot)}</WorkingDirectory></Exec></Actions>`,
    "</Task>",
    "",
  ].join("\r\n");
  await writeFile(taskXmlPath, taskXml, { encoding: "utf16le", mode: 0o600 });
  await execute("schtasks.exe", ["/End", "/TN", taskName], { windowsHide: true }).catch(() => undefined);
  await execute("schtasks.exe", ["/Create", "/TN", taskName, "/XML", taskXmlPath, "/F"], { windowsHide: true, timeout: 60_000 });
  await execute("schtasks.exe", ["/Run", "/TN", taskName], { windowsHide: true });
}

async function restrictWindowsSystemServicePath(path: string): Promise<void> {
  await execute("icacls.exe", [path, "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"], { windowsHide: true });
}

async function installSystemdService(environment: NodeJS.ProcessEnv, nodePath: string, userScoped: boolean): Promise<void> {
  const name = "faultline-" + agentType;
  const envPath = userScoped ? resolve(dataRoot, "service.env") : "/etc/faultline/" + agentType + ".env";
  await mkdir(userScoped ? dataRoot : "/etc/faultline", { recursive: true });
  await writeFile(envPath, environmentLines(environment, "env"), { encoding: "utf8", mode: 0o600 });
  const unit = [
    "[Unit]",
    "Description=Faultline " + agentType + " agent",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "WorkingDirectory=" + systemdQuote(dataRoot),
    "EnvironmentFile=" + systemdQuote(envPath),
    "ExecStart=" + systemdQuote(nodePath) + " " + systemdQuote(resolve(installRoot, "agent-host.js")),
    "Restart=always",
    "RestartSec=3",
    "NoNewPrivileges=true",
    // User-scope units must not request mount-namespace hardening: it forces
    // an implicit PrivateUsers mapping that breaks OpenSSH's /etc/ssh
    // ownership checks for git operations inside the service.
    ...(userScoped
      ? []
      : [
          "PrivateTmp=true",
          "ProtectSystem=strict",
          "ReadWritePaths=" + systemdQuote(dataRoot) + " " + systemdQuote(installRoot),
        ]),
    "",
    "[Install]",
    "WantedBy=" + (userScoped ? "default.target" : "multi-user.target"),
    "",
  ].join("\n");
  const unitDirectory = userScoped ? resolve(homedir(), ".config", "systemd", "user") : "/etc/systemd/system";
  await mkdir(unitDirectory, { recursive: true });
  await writeFile(resolve(unitDirectory, name + ".service"), unit, "utf8");
  const scopeArgs = userScoped ? ["--user"] : [];
  await execute("systemctl", [...scopeArgs, "daemon-reload"], { timeout: 60_000 });
  await execute("systemctl", [...scopeArgs, "enable", "--now", name + ".service"], { timeout: 60_000 });
}

async function installLaunchdService(environment: NodeJS.ProcessEnv, nodePath: string, userScoped: boolean): Promise<void> {
  const label = "app.faultline." + agentType;
  const plistDirectory = userScoped ? resolve(homedir(), "Library", "LaunchAgents") : "/Library/LaunchDaemons";
  const plistPath = resolve(plistDirectory, label + ".plist");
  const logDirectory = resolve(dataRoot, "logs");
  await mkdir(plistDirectory, { recursive: true });
  await mkdir(logDirectory, { recursive: true });
  const plist = [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
    "<plist version=\"1.0\"><dict>",
    "<key>Label</key><string>" + label + "</string>",
    "<key>ProgramArguments</key><array><string>" + xmlEscape(nodePath) + "</string><string>" + xmlEscape(resolve(installRoot, "agent-host.js")) + "</string></array>",
    "<key>WorkingDirectory</key><string>" + xmlEscape(dataRoot) + "</string>",
    "<key>EnvironmentVariables</key><dict>" + environmentLines(environment, "plist") + "</dict>",
    "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>",
    "<key>ProcessType</key><string>Background</string>",
    "<key>StandardOutPath</key><string>" + xmlEscape(resolve(logDirectory, agentType + ".log")) + "</string>",
    "<key>StandardErrorPath</key><string>" + xmlEscape(resolve(logDirectory, agentType + "-error.log")) + "</string>",
    "</dict></plist>",
    "",
  ].join("\n");
  await writeFile(plistPath, plist, "utf8");
  const domain = userScoped ? `gui/${process.getuid?.() ?? 0}` : "system";
  await execute("launchctl", ["bootout", domain + "/" + label]).catch(() => undefined);
  await execute("launchctl", ["bootstrap", domain, plistPath], { timeout: 60_000 });
  await execute("launchctl", ["enable", domain + "/" + label], { timeout: 60_000 });
  await execute("launchctl", ["kickstart", "-k", domain + "/" + label], { timeout: 60_000 });
}

function managedEnvironment(environment: NodeJS.ProcessEnv): Array<[string, string]> {
  return managedAgentEnvironment(agentType, environment);
}

function environmentLines(environment: NodeJS.ProcessEnv, format: "xml" | "env" | "plist"): string {
  return environmentLinesForAgent(agentType, environment, format);
}

function defaultRoots(type: "monitor" | "developer"): { install: string; data: string } {
  if (process.platform === "win32") {
    const base = type === "developer"
      ? process.env.LOCALAPPDATA ?? resolve(homedir(), "AppData", "Local")
      : process.env.PROGRAMDATA ?? "C:\\ProgramData";
    return { install: resolve(base, "Faultline", type), data: resolve(base, "Faultline", type + "-data") };
  }
  if (process.platform === "darwin") {
    const base = type === "developer" ? resolve(homedir(), "Library", "Application Support", "Faultline") : "/Library/Application Support/Faultline";
    return {
      install: resolve(base, type),
      data: resolve(base, type + "-data"),
    };
  }
  if (type === "developer") {
    const dataBase = process.env.XDG_DATA_HOME ?? resolve(homedir(), ".local", "share");
    const stateBase = process.env.XDG_STATE_HOME ?? resolve(homedir(), ".local", "state");
    return { install: resolve(dataBase, "faultline", type), data: resolve(stateBase, "faultline", type) };
  }
  return { install: resolve("/opt/faultline", type), data: resolve("/var/lib/faultline", type) };
}

function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function currentPlatform(): AgentPlatform {
  const os = platform();
  return { os: os === "win32" ? "windows" : os === "darwin" ? "macos" : "linux", architecture: arch(), version: release() };
}

function secureUrl(value: string, label: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error(label + " URL must use HTTPS outside localhost.");
  return url.toString().replace(/\/$/, "");
}
function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&apos;");
}
function optional(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function required(name: string): string {
  const value = optional(name);
  if (!value) throw new Error(name + " is required.");
  return value;
}
function choice<const T extends readonly string[]>(name: string, values: T): T[number] {
  const value = required(name);
  if (!values.includes(value)) throw new Error(name + " must be " + values.join(" or ") + ".");
  return value as T[number];
}
