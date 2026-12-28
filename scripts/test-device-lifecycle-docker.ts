import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DecommissionTestProxy } from "./lib/decommission-test-proxy.js";
import {
  deviceLifecycleTestConfiguration,
} from "./lib/device-lifecycle-test-configuration.js";
import {
  proveLinuxDeviceOfflineUpgrade,
} from "./lib/linux-device-offline-upgrade.js";

const root = resolve(".");
const brokerPort = 9685;
const proxyPort = 9686;
const origin = `http://127.0.0.1:${proxyPort}`;
const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const buildImage = `faultline-device-build:${suffix}`;
const buildContainer = `faultline-device-build-${suffix}`;
const systemdImage = `faultline-device-systemd:${suffix}`;
const deviceContainer = `faultline-device-${suffix}`;
const deviceUser = "faultline";
const deviceUserId = "1001";
const deviceUserHome = "/home/faultline";
const testConfiguration =
  await deviceLifecycleTestConfiguration(suffix);
const deviceArchitecture = testConfiguration.architecture;
const devicePlatform = testConfiguration.platform;
const externalUpgradeInstaller =
  testConfiguration.externalUpgradeInstaller;
const externalUpgradeArchitecture =
  testConfiguration.externalUpgradeArchitecture;
const initialVersion = testConfiguration.initialVersion;
const version = testConfiguration.targetVersion;
const deviceStartupTimeoutMs = 120_000;
const nativeLinuxHostNetwork =
  process.platform === "linux" && deviceArchitecture === process.arch;
const temporaryRoot = await mkdtemp(join(tmpdir(), "faultline-device-lifecycle-e2e-"));
const brokerRoot = join(temporaryRoot, "broker");
const releaseRoot = join(temporaryRoot, "release");
const proxy = new DecommissionTestProxy(proxyPort, brokerPort);
let broker: ChildProcess | undefined;
let cookie = "";

try {
  await mkdir(brokerRoot, { recursive: true });
  await mkdir(releaseRoot, { recursive: true });
  await buildBroker();
  await buildRelease();
  await buildSystemdImage();
  broker = startBroker();
  await waitForHealth(`http://127.0.0.1:${brokerPort}/health`);
  await proxy.start();
  await waitForHealth(`${origin}/health`);
  await configurePortal();
  await startSystemdDevice();
  const pairingKey = await createPairingKey(["intake"]);
  await installDevice(pairingKey);
  const device = await waitForInstalledDevice();
  await waitForConnectedEndpoint(device.endpoints[0]!.endpointId);
  await proveIdentityPreservingRepair(device.endpoints[0]!.endpointId);
  const addRoleKey = await createPairingKey(
    ["developer"],
    device.deviceId,
  );
  await installDevice(addRoleKey, true);
  const addedDeveloper = await waitForAddedDeveloper(device.deviceId);
  await waitForConnectedEndpoint(addedDeveloper.endpointId);
  await proveLinuxDeviceOfflineUpgrade({
    container: deviceContainer,
    deviceId: device.deviceId,
    user: deviceUser,
    userId: deviceUserId,
    userHome: deviceUserHome,
    initialVersion,
    version,
    installerPath: externalUpgradeInstaller ?? installerPath(version),
    run: (args, ignoreFailure) =>
      run("docker", args, ignoreFailure),
    capture: (args, ignoreFailure) =>
      capture("docker", args, ignoreFailure),
  });
  await waitForConnectedEndpoint(device.endpoints[0]!.endpointId);
  await waitForConnectedEndpoint(addedDeveloper.endpointId);
  await proveHeadlessManager(device.deviceId);
  await proveDrainCancellation(device.deviceId);
  await proveForceDecommission(device.deviceId);
  process.stdout.write([
    "",
    "Signed Linux Device lifecycle passed:",
    `- Device ${device.deviceId} enrolled through the real 24-hour pairing flow.`,
    "- systemd supervised the installed Intake endpoint and it consumed broker commands.",
    "- Signed repair restored a corrupt payload and missing service unit without replacing identity.",
    "- A Device-bound key added Developer without replacing Intake or the Device identity.",
    `- The signed ${version} installer upgraded ${initialVersion} offline without replacing Device or endpoint identity.`,
    "- Drain paused work, cancellation won before revocation, and the endpoint resumed.",
    "- Force decommission revoked the endpoint before local cleanup.",
    "",
  ].join("\n"));
} finally {
  await proxy.close().catch(() => undefined);
  broker?.kill("SIGTERM");
  await waitForExit(broker, 5_000);
  await run("docker", ["rm", "--force", deviceContainer], true);
  await run("docker", ["rm", "--force", buildContainer], true);
  await run("docker", ["image", "rm", "--force", systemdImage], true);
  await run("docker", ["image", "rm", "--force", buildImage], true);
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function buildRelease(): Promise<void> {
  await run("docker", [
    "build",
    "--platform",
    devicePlatform,
    "--file",
    "scripts/docker/linux-endpoints.Dockerfile",
    "--tag",
    buildImage,
    ".",
  ]);
  await run("docker", [
    "run",
    "--name",
    buildContainer,
    "--platform",
    devicePlatform,
    "--network",
    "none",
    buildImage,
    "sh",
    "-lc",
    [
      "set -eu",
      "mkdir -p /release",
      "node -e 'const {generateKeyPairSync}=require(\"node:crypto\"); const {privateKey}=generateKeyPairSync(\"ed25519\"); require(\"node:fs\").writeFileSync(\"/tmp/release.pem\", privateKey.export({type:\"pkcs8\",format:\"pem\"}));'",
      "export FAULTLINE_BROKER_ORIGIN=http://localhost:9680",
      "export FAULTLINE_DEVICE_RELEASE_SIGNING_KEY_ID=e2e-release-key",
      "export FAULTLINE_DEVICE_RELEASE_SIGNING_PRIVATE_KEY=\"$(cat /tmp/release.pem)\"",
      "export FAULTLINE_DEVICE_RELEASE_OUTPUT=/release",
      `export FAULTLINE_COMPATIBLE_FROM=${initialVersion}`,
      `export FAULTLINE_MINIMUM_RETAINED_VERSION=${initialVersion}`,
      `npx tsx scripts/build-device-release.ts ${initialVersion}`,
      ...(externalUpgradeInstaller
        ? []
        : [
            `export FAULTLINE_COMPATIBLE_FROM=${initialVersion},${version}`,
            `export FAULTLINE_MINIMUM_RETAINED_VERSION=${initialVersion}`,
            `npx tsx scripts/build-device-release.ts ${version}`,
          ]),
      "rm -f /tmp/release.pem",
    ].join("\n"),
  ]);
  await run("docker", ["cp", `${buildContainer}:/release/.`, releaseRoot]);
  await chmod(installerPath(initialVersion), 0o755);
  if (!externalUpgradeInstaller) {
    await chmod(installerPath(version), 0o755);
  }
}

async function buildSystemdImage(): Promise<void> {
  await run("docker", [
    "build",
    "--platform",
    devicePlatform,
    ...(externalUpgradeArchitecture === "x64"
      && deviceArchitecture === "arm64"
      ? [
          "--build-arg",
          "FAULTLINE_TEST_AMD64_RUNTIME=true",
        ]
      : []),
    "--file",
    "scripts/docker/linux-device-systemd.Dockerfile",
    "--tag",
    systemdImage,
    ".",
  ]);
}

function startBroker(): ChildProcess {
  const output: string[] = [];
  const child = spawn(process.execPath, [resolve("services/broker/dist/index.js")], {
    cwd: root,
    env: {
      ...process.env,
      FAULTLINE_BROKER_PORT: String(brokerPort),
      FAULTLINE_BROKER_HOST: "127.0.0.1",
      FAULTLINE_PROJECT_ROOT: brokerRoot,
      FAULTLINE_COMPATIBILITY_MODE: "false",
      FAULTLINE_PAIRING_DISPLAY_SECRET: `e2e-display-${suffix}-not-a-production-secret`,
      LOG_LEVEL: "warn",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const capture = (chunk: Buffer) => {
    output.push(chunk.toString());
    while (output.join("").length > 32_000) output.shift();
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  child.once("exit", (code) => {
    if (code && code !== 0) {
      process.stderr.write(`Isolated broker exited with ${code}:\n${output.join("")}\n`);
    }
  });
  return child;
}

async function configurePortal(): Promise<void> {
  const response = await fetch(`${origin}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      displayName: "Lifecycle E2E",
      password: `temporary-${suffix}-password`,
    }),
  });
  await assertResponse(response, 201, "configure isolated portal");
  const setCookie = response.headers.get("set-cookie");
  cookie = setCookie?.split(";")[0] ?? "";
  if (!cookie.startsWith("faultline_session=")) {
    throw new Error("Isolated portal did not return a session cookie.");
  }
}

async function startSystemdDevice(): Promise<void> {
  await run("docker", [
    "run",
    "--detach",
    "--name",
    deviceContainer,
    "--platform",
    devicePlatform,
    ...(nativeLinuxHostNetwork ? ["--network", "host"] : []),
    "--hostname",
    `faultline-e2e-${suffix}`,
    "--privileged",
    "--cgroupns=host",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/run/lock",
    "--tmpfs",
    "/tmp:exec",
    "--add-host",
    "host.docker.internal:host-gateway",
    systemdImage,
  ]);
  await eventually(async () => {
    const state = await capture("docker", [
      "exec",
      deviceContainer,
      "systemctl",
      "is-system-running",
      "--wait",
    ], true);
    return state.exitCode === 0;
  }, deviceStartupTimeoutMs, "Disposable Device systemd did not become ready.");
  await run("docker", [
    "exec",
    deviceContainer,
    "systemctl",
    "start",
    `user@${deviceUserId}.service`,
  ]);
  await run("docker", [
    "exec",
    deviceContainer,
    "systemd-run",
    "--unit=faultline-e2e-broker-proxy",
    "--property=Restart=always",
    "/usr/bin/socat",
    "TCP-LISTEN:9680,bind=127.0.0.1,reuseaddr,fork",
    `TCP:${nativeLinuxHostNetwork ? "127.0.0.1" : "host.docker.internal"}:${proxyPort}`,
  ]);
  await waitForContainerHealth();
  const installer = `${deviceUserHome}/faultline-installer.run`;
  await run("docker", [
    "cp",
    installerPath(initialVersion),
    `${deviceContainer}:${installer}`,
  ]);
  await run("docker", [
    "exec",
    deviceContainer,
    "chown",
    `${deviceUser}:${deviceUser}`,
    installer,
  ]);
  await run("docker", ["exec", deviceContainer, "chmod", "0700", installer]);
}

async function createPairingKey(
  roles: Array<"developer" | "intake">,
  existingDeviceId?: string,
): Promise<string> {
  const response = await portalMutation("/api/pairing-keys", {
    roles,
    ...(existingDeviceId ? { existingDeviceId } : {}),
    reason: "Disposable installed-client lifecycle verification.",
  });
  await assertResponse(response, 201, "create pairing key");
  const value = await response.json() as { secret?: unknown };
  if (typeof value.secret !== "string" || !value.secret.startsWith("flk_")) {
    throw new Error("Broker returned an invalid pairing key.");
  }
  return value.secret;
}

async function installDevice(
  pairingKey: string,
  addRole = false,
): Promise<void> {
  const child = spawn("docker", [
    "exec",
    "--interactive",
    ...userDockerOptions(),
    deviceContainer,
    "script",
    "--quiet",
    "--return",
    "--flush",
    "--command",
    `${deviceUserHome}/faultline-installer.run`,
    "/dev/null",
  ], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  const collectOutput = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-64_000);
  };
  child.stdout.on("data", collectOutput);
  child.stderr.on("data", collectOutput);
  const waitForInstallerOutput = async (expected: string) => {
    try {
      await waitForOutput(() => output, expected);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "Installer did not prompt."}\n`
        + `Installer output:\n${output.slice(-16_000)}`,
      );
    }
  };
  await waitForInstallerOutput("Pairing key: ");
  child.stdin.write(`${pairingKey}\n`);
  if (!addRole) {
    await waitForInstallerOutput("Device name [");
    child.stdin.write(`Faultline Docker E2E ${suffix}\n`);
    await waitForInstallerOutput(
      "Continue with reduced assurance? [y/N]: ",
    );
    child.stdin.write("y\n");
  }
  const exitCode = await childExit(child, 180_000);
  if (output.includes(pairingKey)) throw new Error("Installer exposed the pairing key in its output.");
  if (/ERROR:tcti:/.test(output)) {
    throw new Error(
      `Installer printed TPM transport diagnostics instead of the handled reduced-assurance path.\n${output.slice(-8_000)}`,
    );
  }
  const expected = addRole
    ? /is active with intake \+ developer/
    : /is active with intake/;
  if (exitCode !== 0 || !expected.test(output)) {
    const diagnostics = await capture("docker", [
      "exec",
      deviceContainer,
      "sh",
      "-lc",
      "systemctl status faultline-intake.service --no-pager || true; systemd-analyze verify /etc/systemd/system/faultline-intake.service || true; sed -n '1,160p' /etc/systemd/system/faultline-intake.service",
    ], true);
    throw new Error(
      `Installed-client setup failed (${exitCode}).\n${output}\nService diagnostics:\n${diagnostics.output}`,
    );
  }
}

async function proveHeadlessManager(deviceId: string): Promise<void> {
  const status = await capture("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    `${deviceUserHome}/.local/bin/faultline`,
    "status",
    "--json",
  ]);
  const statusDocument = JSON.parse(status.stdout) as {
    data?: {
      deviceId?: unknown;
      endpoints?: Array<{ role?: unknown }>;
    };
  };
  if (statusDocument.data?.deviceId !== deviceId
    || !statusDocument.data.endpoints?.some((endpoint) =>
      endpoint.role === "developer")
    || !statusDocument.data.endpoints?.some((endpoint) =>
      endpoint.role === "intake")) {
    throw new Error(
      `Installed headless status did not report the whole Device.\n${status.output}`,
    );
  }
  const diagnostics = await capture("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    `${deviceUserHome}/.local/bin/faultline`,
    "doctor",
    "--json",
  ], true);
  const diagnosticsDocument = JSON.parse(diagnostics.stdout) as {
    command?: unknown;
    data?: unknown;
  };
  if (diagnosticsDocument.command !== "doctor"
    || !Array.isArray(diagnosticsDocument.data)) {
    throw new Error(
      `Installed headless diagnostics were not valid JSON.\n${diagnostics.output}`,
    );
  }
  const support = await capture("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    `${deviceUserHome}/.local/bin/faultline`,
    "support-bundle",
    "--json",
  ]);
  const supportDocument = JSON.parse(support.stdout) as {
    data?: { path?: unknown; sha256?: unknown };
  };
  if (typeof supportDocument.data?.path !== "string"
    || !supportDocument.data.path.startsWith(`${deviceUserHome}/`)
    || typeof supportDocument.data.sha256 !== "string") {
    throw new Error(
      `Installed support-bundle result was invalid.\n${support.output}`,
    );
  }
  const tui = spawn("docker", [
    "exec",
    "--interactive",
    ...userDockerOptions(),
    deviceContainer,
    "script",
    "--quiet",
    "--return",
    "--flush",
    "--command",
    `${deviceUserHome}/.local/bin/faultline`,
    "/dev/null",
  ], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-64_000);
  };
  tui.stdout.on("data", collect);
  tui.stderr.on("data", collect);
  await waitForOutput(() => output, "Choose an action: ");
  tui.stdin.write("q\n");
  const exit = await childExit(tui, 120_000);
  if (exit !== 0) {
    throw new Error(
      `Installed headless terminal manager failed (${exit}).\n${output}`,
    );
  }
}

async function waitForAddedDeveloper(
  deviceId: string,
): Promise<InstalledDevice["endpoints"][number]> {
  const endpoint = await eventually(async () => {
    const response = await portalGet(`/api/devices/${deviceId}`);
    if (!response.ok) return undefined;
    const device = await response.json() as InstalledDevice;
    if (device.deviceId !== deviceId || device.endpoints.length !== 2) {
      return undefined;
    }
    return device.endpoints.find((candidate) =>
      candidate.role === "developer"
      && candidate.lifecycleState === "active");
  }, 60_000, "Developer add-role endpoint did not become active.");
  await run("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    "systemctl",
    "--user",
    "is-active",
    "faultline-developer.service",
  ]);
  return endpoint;
}

async function waitForInstalledDevice(): Promise<InstalledDevice> {
  const device = await eventually(async () => {
    const response = await portalGet("/api/devices");
    if (!response.ok) return undefined;
    const devices = await response.json() as InstalledDevice[];
    const candidate = devices.find((item) =>
      item.friendlyName === `Faultline Docker E2E ${suffix}`);
    return candidate?.lifecycleState === "active"
      && candidate.endpoints.some((endpoint) => endpoint.role === "intake")
      ? candidate
      : undefined;
  }, 60_000, "Device did not become active in the Hub.");
  await run("docker", [
    "exec",
    deviceContainer,
    "systemctl",
    "is-active",
    "faultline-intake.service",
  ]);
  return device;
}

async function waitForConnectedEndpoint(endpointId: string): Promise<void> {
  try {
    await eventually(async () => {
      const response = await portalGet("/api/agents");
      if (!response.ok) return false;
      const body = await response.json() as {
        observedStates?: Array<{ agentId?: string; observedAt?: string }>;
      };
      return body.observedStates?.some((state) =>
        state.agentId === endpointId && typeof state.observedAt === "string") ?? false;
    }, 45_000, "Installed endpoint did not report observed state.");
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "Endpoint connection failed."}\n${await endpointDiagnostics()}`);
  }
}

async function proveIdentityPreservingRepair(
  endpointId: string,
): Promise<void> {
  const identityPath = "/var/lib/faultline/intake/identity.json";
  const before = await capture("docker", [
    "exec",
    deviceContainer,
    "sha256sum",
    identityPath,
  ]);
  await run("docker", [
    "exec",
    deviceContainer,
    "sh",
    "-lc",
    [
      `printf 'corrupt payload' > /opt/faultline/releases/${initialVersion}/bin/intake-agent.js`,
      "rm -f /etc/systemd/system/faultline-intake.service",
      "systemctl daemon-reload",
    ].join(" && "),
  ]);
  const repaired = await capture("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    `${deviceUserHome}/faultline-installer.run`,
    "--repair",
  ], true);
  if (repaired.exitCode !== 0 || !/restored intake/.test(repaired.output)) {
    const record = await capture("docker", [
      "exec",
      ...userDockerOptions(),
      deviceContainer,
      "/bin/sh",
      "-c",
      `grep -E '"(lifecycleExecutable|role|installRoot)"' '${deviceUserHome}/.config/faultline/installation.json'`,
    ], true);
    throw new Error(
      `Signed Device repair did not report success.\n${repaired.output}`
      + `\nNon-secret installed-path diagnostics:\n${record.output}`,
    );
  }
  const after = await capture("docker", [
    "exec",
    deviceContainer,
    "sha256sum",
    identityPath,
  ]);
  if (before.output.split(/\s+/)[0] !== after.output.split(/\s+/)[0]) {
    throw new Error("Device repair replaced the enrolled Intake identity.");
  }
  await run("docker", [
    "exec",
    deviceContainer,
    "test",
    "-f",
    "/etc/systemd/system/faultline-intake.service",
  ]);
  await run("docker", [
    "exec",
    deviceContainer,
    "systemctl",
    "is-active",
    "faultline-intake.service",
  ]);
  await waitForConnectedEndpoint(endpointId);
}

async function proveDrainCancellation(deviceId: string): Promise<void> {
  proxy.holdReadyReports();
  const requested = await portalMutation(`/api/devices/${deviceId}/decommission`, {
    mode: "drain",
    removeWorktrees: false,
    removeMetadata: true,
  });
  await assertResponse(requested, 202, "request drain uninstall");
  const body = await requested.json() as {
    decommission?: { decommissionRequestId?: unknown };
  };
  const requestId = body.decommission?.decommissionRequestId;
  if (typeof requestId !== "string") throw new Error("Drain response omitted its request ID.");
  try {
    await proxy.waitForHeldReport(45_000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : "Drain did not begin."}\n${await endpointDiagnostics()}`);
  }
  const cancelled = await portalMutation(`/api/decommission/${requestId}/cancel`, {});
  await assertResponse(cancelled, 200, "cancel drain uninstall");
  proxy.releaseReadyReports();
  await waitForCommand("device.decommission.cancel", "succeeded");
  await eventually(async () => {
    const response = await portalGet(`/api/devices/${deviceId}`);
    if (!response.ok) return false;
    const device = await response.json() as InstalledDevice;
    return device.lifecycleState === "active";
  }, 120_000, "Cancelled Device did not return to active state.");
  await run("docker", [
    "exec",
    deviceContainer,
    "systemctl",
    "is-active",
    "faultline-intake.service",
  ]);
  await run("docker", [
    "exec",
    ...userDockerOptions(),
    deviceContainer,
    "systemctl",
    "--user",
    "is-active",
    "faultline-developer.service",
  ]);
}

async function proveForceDecommission(deviceId: string): Promise<void> {
  const requested = await portalMutation(`/api/devices/${deviceId}/decommission`, {
    mode: "force",
    removeWorktrees: false,
    removeMetadata: true,
  });
  await assertResponse(requested, 202, "request force uninstall");
  try {
    await eventually(async () => {
      const response = await portalGet(`/api/devices/${deviceId}`);
      if (!response.ok) return false;
      const device = await response.json() as InstalledDevice;
      return device.lifecycleState === "decommissioned"
        && device.endpoints.every((endpoint) => endpoint.lifecycleState === "decommissioned");
    }, 45_000, "Broker did not record the Device decommission tombstone.");
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : "Broker decommission failed."}\n`
      + await endpointDiagnostics(),
    );
  }
  try {
    await eventually(async () => {
      const result = await capture("docker", [
        "exec",
        deviceContainer,
        "systemctl",
        "is-enabled",
        "faultline-intake.service",
      ], true);
      return result.exitCode !== 0;
    }, 45_000, "Installed Intake service was not removed.");
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : "Installed service cleanup failed."}\n`
      + await decommissionDiagnostics(),
    );
  }
  try {
    await eventually(async () => {
      const cleanupCheck = await capture("docker", [
        "exec",
        deviceContainer,
        "sh",
        "-lc",
        [
          `test ! -e /opt/faultline/releases/${version}`,
          "test ! -e /var/lib/faultline/intake",
          `test ! -e ${deviceUserHome}/.local/share/faultline/developer`,
          "test ! -e /etc/faultline/installation.json",
          `test ! -e ${deviceUserHome}/.config/faultline/installation.json`,
          `test ! -e ${deviceUserHome}/.local/share/faultline/data/status.json`,
        ].join(" && "),
      ], true);
      return cleanupCheck.exitCode === 0;
    }, 45_000, "Detached cleanup did not remove the signed release and selected metadata.");
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : "Detached cleanup failed."}\n`
      + await decommissionDiagnostics(),
    );
  }
}

async function waitForCommand(type: string, state: string): Promise<void> {
  await eventually(async () => {
    const response = await portalGet("/api/commands");
    if (!response.ok) return false;
    const commands = await response.json() as Array<{
      envelope?: { type?: string };
      state?: string;
    }>;
    return commands.some((command) =>
      command.envelope?.type === type && command.state === state);
  }, 120_000, `${type} did not reach ${state}.`);
}

async function endpointDiagnostics(): Promise<string> {
  const local = await capture("docker", [
    "exec",
    deviceContainer,
    "sh",
    "-lc",
    [
      "systemctl status faultline-intake.service --no-pager || true",
      `runuser --user ${deviceUser} -- env XDG_RUNTIME_DIR=/run/user/${deviceUserId} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${deviceUserId}/bus systemctl --user status faultline-developer.service --no-pager || true`,
      "journalctl -u faultline-intake.service --no-pager -n 80 || true",
      "nodebin=$(find /opt/faultline/releases -path '*/runtime/machine/node' -print -quit)",
      "\"$nodebin\" -e 'const fs=require(\"node:fs\"); const token=fs.readFileSync(\"/var/lib/faultline/intake/data/internal-token\",\"utf8\").trim(); fetch(\"http://127.0.0.1:9682/health\",{headers:{authorization:`Bearer ${token}`}}).then(async response=>console.log(await response.text())).catch(error=>console.error(error.message));' || true",
    ].join("\n"),
  ], true);
  const agents = await portalGet("/api/agents")
    .then((response) => response.text())
    .catch((error) => error instanceof Error ? error.message : "Agent inventory unavailable.");
  const commands = await portalGet("/api/commands")
    .then((response) => response.text())
    .catch((error) => error instanceof Error ? error.message : "Command inventory unavailable.");
  return [
    "Endpoint diagnostics:",
    local.output.slice(-16_000),
    `Agent inventory: ${agents.slice(0, 8_000)}`,
    `Commands: ${commands.slice(0, 8_000)}`,
  ].join("\n");
}

async function decommissionDiagnostics(): Promise<string> {
  const result = await capture("docker", [
    "exec",
    deviceContainer,
    "sh",
    "-lc",
    [
      "echo '--- intake service'",
      "systemctl is-enabled faultline-intake.service || true",
      "systemctl --no-pager --full status faultline-intake.service || true",
      "ls -la /etc/systemd/system/faultline-intake.service /var/lib/faultline/intake/service.env 2>&1 || true",
      "echo '--- developer service'",
      `runuser --user ${deviceUser} -- env XDG_RUNTIME_DIR=/run/user/${deviceUserId} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${deviceUserId}/bus systemctl --user is-enabled faultline-developer.service || true`,
      `runuser --user ${deviceUser} -- env XDG_RUNTIME_DIR=/run/user/${deviceUserId} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${deviceUserId}/bus systemctl --user --no-pager --full status faultline-developer.service || true`,
      `ls -la ${deviceUserHome}/.config/systemd/user/faultline-developer.service ${deviceUserHome}/.local/share/faultline/data/developer/service.env 2>&1 || true`,
      "for request in /var/lib/faultline/intake/lifecycle/pending/*; do",
      "  test -d \"$request\" || continue",
      "  id=$(basename \"$request\")",
      "  echo \"--- request $id\"",
      "  find \"$request\" -maxdepth 2 -type f -print -exec cat {} \\;",
      "  systemctl --no-pager --full status \"faultline-lifecycle-$id.service\" || true",
      "  journalctl --no-pager -n 120 -u \"faultline-lifecycle-$id.service\" || true",
      "done",
    ].join("\n"),
  ], true);
  return result.output.slice(-24_000);
}

async function portalMutation(path: string, body: unknown): Promise<Response> {
  return fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin,
      "idempotency-key": `e2e-${randomUUID()}`,
    },
    body: JSON.stringify(body),
  });
}

function portalGet(path: string): Promise<Response> {
  return fetch(`${origin}${path}`, { headers: { cookie } });
}

async function waitForHealth(url: string): Promise<void> {
  await eventually(async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      return response.ok;
    } catch {
      return false;
    }
  }, 120_000, `${url} did not become healthy.`);
}

async function waitForContainerHealth(): Promise<void> {
  await eventually(async () => {
    const result = await capture("docker", [
      "exec",
      deviceContainer,
      "curl",
      "--fail",
      "--silent",
      "http://localhost:9680/health",
    ], true);
    return result.exitCode === 0;
  }, 120_000, "Container-to-broker proxy did not become healthy.");
}

async function eventually<T>(
  operation: () => Promise<T | false | undefined>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await operation();
    if (value !== false && value !== undefined) return value;
    await delay(250);
  }
  throw new Error(message);
}

async function assertResponse(response: Response, expected: number, operation: string): Promise<void> {
  if (response.status === expected) return;
  const detail = (await response.text()).slice(0, 2_000);
  throw new Error(`Unable to ${operation}: HTTP ${response.status} ${detail}`);
}

async function run(
  command: string,
  args: string[],
  ignoreFailure = false,
): Promise<void> {
  const result = await capture(command, args, ignoreFailure, !ignoreFailure);
  if (result.exitCode !== 0 && !ignoreFailure) {
    throw new Error(`${command} ${args[0] ?? ""} exited with ${result.exitCode}.`);
  }
}

async function capture(
  command: string,
  args: string[],
  ignoreFailure = false,
  inherit = false,
): Promise<{
  exitCode: number;
  output: string;
  stdout: string;
  stderr: string;
}> {
  let output = "";
  let stdout = "";
  let stderr = "";
  const child = spawn(command, args, {
    cwd: root,
    stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (!inherit) {
    child.stdout?.on("data", (chunk: Buffer) => {
      const value = chunk.toString();
      stdout += value;
      output += value;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const value = chunk.toString();
      stderr += value;
      output += value;
    });
  }
  const exitCode = await childExit(child, 240_000);
  if (exitCode !== 0 && !ignoreFailure) {
    if (output) process.stderr.write(output);
    throw new Error(`${command} ${args[0] ?? ""} exited with ${exitCode}.`);
  }
  return { exitCode, output, stdout, stderr };
}

async function childExit(child: ChildProcess, timeoutMs: number): Promise<number> {
  return new Promise<number>((resolveExit, rejectExit) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectExit(new Error(`Child process exceeded ${timeoutMs} ms.`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectExit(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolveExit(code ?? 1);
    });
  });
}

async function waitForExit(child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
  if (!child || child.exitCode !== null) return;
  await Promise.race([
    new Promise<void>((resolveExit) => child.once("exit", () => resolveExit())),
    delay(timeoutMs),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function waitForOutput(
  output: () => string,
  expected: string,
  timeoutMs = 120_000,
): Promise<void> {
  await eventually(
    async () => output().includes(expected),
    timeoutMs,
    `Installer did not prompt for ${expected.trim()}.`,
  );
}

function userDockerOptions(): string[] {
  return [
    "--user",
    deviceUser,
    "--env",
    `HOME=${deviceUserHome}`,
    "--env",
    `XDG_RUNTIME_DIR=/run/user/${deviceUserId}`,
    "--env",
    `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${deviceUserId}/bus`,
  ];
}

function installerPath(releaseVersion: string): string {
  return join(
    releaseRoot,
    "linux",
    deviceArchitecture,
    releaseVersion,
    `faultline-linux-${deviceArchitecture}-${releaseVersion}.run`,
  );
}

async function buildBroker(): Promise<void> {
  if (process.platform === "win32") {
    await run(process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", [
      "/d",
      "/s",
      "/c",
      "npm.cmd run build -w @faultline/broker",
    ]);
    return;
  }
  await run("npm", ["run", "build", "-w", "@faultline/broker"]);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

interface InstalledDevice {
  deviceId: string;
  friendlyName: string;
  lifecycleState: string;
  endpoints: Array<{ endpointId: string; role: string; lifecycleState: string }>;
}
