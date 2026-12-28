import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DeviceReleaseManifestSchema,
  DeviceReleaseStateSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseComponent,
  type DeviceRole,
} from "@faultline/contracts";
import { LocalStatusRepository } from "@faultline/local-manager";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { executeDeviceUpdatePlan } from "./device-update-execution.js";
import { DeviceReleaseStateRepository } from "./device-release-state.js";
import type { DeviceUpdatePlan } from "./device-update-plan.js";
import {
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import type { EndpointServiceDefinition } from "./service-controller.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("whole-Device lifecycle update execution", () => {
  it("switches every installed component, verifies health, and commits the release record", async () => {
    const fixture = await executionFixture(false);

    await executeDeviceUpdatePlan(fixture.planPath, fixture.plan, {
      trust: { test: fixture.publicKey },
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    const record = JSON.parse(await readFile(fixture.recordPath, "utf8"));
    expect(record).toMatchObject({ releaseVersion: "0.2.0" });
    expect(record.lifecycleExecutable).toContain(join("releases", "0.2.0"));
    expect((await fixture.state.read())).toMatchObject({
      state: "healthy",
      currentVersion: "0.2.0",
      previousVersion: "0.1.0",
    });
    expect(await new LocalStatusRepository(
      JSON.parse(await readFile(fixture.recordPath, "utf8")).statusPath,
    ).read()).toMatchObject({
      managerVersion: "0.2.0",
      previousVersion: "0.1.0",
      updateHistory: [{
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        state: "healthy",
      }],
    });
    expect(fixture.services.current("developer")?.version).toBe("0.2.0");
    expect(fixture.services.startCalls).toBe(1);
    expect((await readdir(fixture.releasesRoot)).sort()).toEqual([
      "0.1.0",
      "0.2.0",
    ]);
    await expect(access(fixture.operationRoot)).rejects.toThrow();
  });

  it("preserves executor progress when a legacy coordinator restages during activation", async () => {
    const fixture = await executionFixture(false);
    const start = fixture.services.start.bind(fixture.services);
    fixture.services.start = async () => {
      await start();
      await fixture.state.replace({ ...(await fixture.state.read())!, state: "staged" });
    };

    await executeDeviceUpdatePlan(fixture.planPath, fixture.plan, {
      trust: { test: fixture.publicKey },
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    expect(await fixture.state.read()).toMatchObject({
      state: "healthy",
      currentVersion: "0.2.0",
    });
    expect(JSON.parse(await readFile(fixture.recordPath, "utf8")))
      .toMatchObject({ releaseVersion: "0.2.0" });
  });

  it("restores the exact prior service definition when new endpoint health fails", async () => {
    const fixture = await executionFixture(true);

    await expect(executeDeviceUpdatePlan(fixture.planPath, fixture.plan, {
      trust: { test: fixture.publicKey },
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    })).rejects.toThrow(/health/i);

    const record = JSON.parse(await readFile(fixture.recordPath, "utf8"));
    expect(record).toMatchObject({ releaseVersion: "0.1.0" });
    expect((await fixture.state.read())).toMatchObject({
      state: "rolled_back",
      currentVersion: "0.1.0",
    });
    expect(await new LocalStatusRepository(
      JSON.parse(await readFile(fixture.recordPath, "utf8")).statusPath,
    ).read()).toMatchObject({
      managerVersion: "0.1.0",
      previousVersion: "0.1.0",
      updateHistory: [{
        fromVersion: "0.1.0",
        toVersion: "0.1.0",
        state: "rolled_back",
      }],
    });
    expect(fixture.services.current("developer")?.version).toBe("0.1.0");
    await expect(access(fixture.operationRoot)).rejects.toThrow();
  });

  it("keeps a privileged user release traversable under a restrictive umask", async () => {
    if (process.platform === "win32") return;
    const fixture = await executionFixture(false);
    const previousUmask = process.umask(0o077);
    try {
      await executeDeviceUpdatePlan(fixture.planPath, fixture.plan, {
        trust: { test: fixture.publicKey },
        serviceFactory: (() => fixture.services) as never,
        selfCheck: async () => undefined,
      });
    } finally {
      process.umask(previousUmask);
    }

    const releaseRoot = join(fixture.releasesRoot, "0.2.0");
    for (const directory of [
      fixture.releasesRoot,
      releaseRoot,
      join(releaseRoot, "bin"),
      join(releaseRoot, "bin", "user"),
      dirname(join(releaseRoot, runtimePath())),
    ]) {
      expect((await stat(directory)).mode & 0o777).toBe(0o755);
    }
  });
});

async function executionFixture(failNewHealth: boolean): Promise<{
  root: string;
  recordPath: string;
  planPath: string;
  plan: DeviceUpdatePlan;
  publicKey: string;
  operationRoot: string;
  releasesRoot: string;
  state: DeviceReleaseStateRepository;
  services: FakeServices;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-device-update-exec-"));
  temporaryDirectories.push(root);
  const paths = testPaths(root);
  const identityPath = join(paths.user.data, "developer", "identity.json");
  await mkdir(resolve(identityPath, ".."), { recursive: true });
  await writeFile(identityPath, "{}");
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_execution",
    releaseVersion: "0.1.0",
    brokerOrigin: "http://localhost:9681",
    deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
    statusPath: join(root, "status", "device.json"),
    paths,
    lifecycleExecutable: join(paths.user.developerInstall, "releases", "0.1.0", "bin", "lifecycle.js"),
    endpoints: [{
      endpointId: "dev_execution",
      role: "developer",
      identityPath,
      platformCryptoRoot: join(paths.user.data, "developer", "platform-crypto"),
      serviceStatePath: join(paths.user.data, "developer", "service-state.json"),
      installRoot: join(paths.user.developerInstall, "releases", "0.1.0"),
    }],
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  const recordPath = join(paths.user.config, "installation.json");
  await writeInstallationRecords(paths, record, ["user"]);
  const releasesRoot = join(paths.user.developerInstall, "releases");
  for (const version of ["0.0.9", "0.1.0"]) {
    await ensureFaultlineOwnedRoot(
      join(releasesRoot, version),
      releasesRoot,
      "release",
      record.deviceId,
    );
  }
  await new LocalStatusRepository(record.statusPath).write({
    schemaVersion: 1,
    deviceId: record.deviceId,
    hostname: "update-host",
    friendlyName: "Update host",
    platform: {
      os: currentPlatform(),
      architecture: arch() as "x64" | "arm64",
      version: "test",
    },
    enrollmentState: "active",
    managerVersion: "0.1.0",
    desiredVersion: "0.2.0",
    updateState: "pending",
    endpoints: [{
      role: "developer",
      installed: true,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "0.1.0",
      connectionState: "online",
      capabilitySummary: [],
    }],
    brokerOrigin: record.brokerOrigin,
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
  });
  const operationId = "upd_execution1234";
  const operationParent = join(root, "status", "updates");
  const operationRoot = join(operationParent, operationId);
  await mkdir(operationParent, { recursive: true });
  await ensureFaultlineOwnedRoot(
    operationRoot,
    operationParent,
    "lifecycle-state",
    operationId,
  );
  const payload = join(operationRoot, "payload");
  const { manifestSha256, publicKey } = await signedPayload(payload);
  const state = new DeviceReleaseStateRepository(`${record.statusPath}.release.json`);
  await state.replace(DeviceReleaseStateSchema.parse({
    schemaVersion: 1,
    deviceId: record.deviceId,
    organizationId: "org_execution",
    desiredVersion: "0.2.0",
    currentVersion: "0.1.0",
    previousVersion: "0.1.0",
    stagedVersion: "0.2.0",
    platform: {
      os: currentPlatform(),
      architecture: arch(),
      version: "test",
    },
    manifestSha256,
    rolloutRing: "canary",
    state: "staged",
    componentHealth: {},
    requestedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
  }));
  const plan: DeviceUpdatePlan = {
    schemaVersion: 1,
    kind: "device-update",
    operationId,
    installationRecordPath: recordPath,
    stagedRoot: payload,
    statePath: state.path,
    desiredVersion: "0.2.0",
    previousVersion: "0.1.0",
    allowDowngrade: false,
    rolloutRing: "canary",
    updatePolicy: "drain",
    manifestSha256,
    createdAt: new Date().toISOString(),
  };
  const planPath = join(operationRoot, "device-update.json.running");
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const oldDefinition: EndpointServiceDefinition = {
    role: "developer",
    entrypoint: join(record.endpoints[0]!.installRoot, "bin", "developer-agent.js"),
    supervisorEntrypoint: join(record.endpoints[0]!.installRoot, "bin", "developer-supervisor.js"),
    installRoot: record.endpoints[0]!.installRoot,
    identityPath,
    platformCryptoRoot: record.endpoints[0]!.platformCryptoRoot,
    installationRecordPath: recordPath,
    brokerOrigin: record.brokerOrigin,
    version: "0.1.0",
    setupOnly: false,
  };
  return {
    root,
    recordPath,
    planPath,
    plan,
    publicKey,
    operationRoot,
    releasesRoot,
    state,
    services: new FakeServices(oldDefinition, failNewHealth),
  };
}

async function signedPayload(payload: string): Promise<{
  manifestSha256: string;
  publicKey: string;
}> {
  const definitions = [
    ["local-manager", "bin/faultline-manager.js", []],
    ["lifecycle-runner-user", "bin/user/lifecycle-runner.js", []],
    ["node-runtime-user", runtimePath(), []],
    ["developer-agent", "bin/developer-agent.js", ["developer"]],
    ["developer-supervisor", "bin/developer-supervisor.js", ["developer"]],
  ] as const;
  const components: DeviceReleaseComponent[] = [];
  for (const [name, relativePath, roles] of definitions) {
    const content = `signed ${name}`;
    const target = join(payload, ...relativePath.split("/"));
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, content);
    components.push({
      name,
      version: "0.2.0",
      relativePath,
      size: Buffer.byteLength(content),
      sha256: digest(content),
      installScope: "user",
      roles: [...roles],
      executable: true,
    });
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: 1,
    releaseId: "drel_0.2.0",
    version: "0.2.0",
    builtAt: new Date().toISOString(),
    platform: currentPlatform(),
    architecture: supportedArchitecture(),
    minimumBrokerContractVersion: CONTRACT_VERSION,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components,
    lifecycleRunnerVersion: "0.2.0",
    rollback: { compatibleFrom: ["0.1.0"], minimumRetainedVersion: "0.1.0" },
    signingKeyId: "test",
    signature: "unsigned-placeholder-value-with-sufficient-length",
  });
  const manifest = {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(deviceReleaseManifestPayload(unsigned)),
      privateKey,
    ).toString("base64url"),
  };
  const content = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(payload, "manifest.json"), content);
  return {
    manifestSha256: digest(content),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

class FakeServices {
  private readonly definitions = new Map<DeviceRole, EndpointServiceDefinition>();
  startCalls = 0;

  constructor(initial: EndpointServiceDefinition, private readonly failNewHealth: boolean) {
    this.definitions.set(initial.role, initial);
  }

  current(role: DeviceRole): EndpointServiceDefinition | undefined {
    return this.definitions.get(role);
  }

  async definition(role: DeviceRole) {
    return this.definitions.get(role);
  }

  async install(definition: EndpointServiceDefinition) {
    this.definitions.set(definition.role, definition);
  }

  async installed() { return true; }
  async start() { this.startCalls += 1; }
  async stop() {}
  async remove(role: DeviceRole) { this.definitions.delete(role); }
  async activate() {}

  async health(role: DeviceRole) {
    const version = this.definitions.get(role)?.version;
    if (this.failNewHealth && version === "0.2.0") {
      throw new Error("New endpoint health failed.");
    }
    return {
      healthy: true,
      installedVersion: version,
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION],
      detail: "healthy",
    };
  }
}

function testPaths(root: string): FaultlinePlatformPaths {
  return {
    platform: currentPlatform(),
    supervision: {
      developerRegistrationRoot: join(root, "services", "user"),
      intakeRegistrationRoot: join(root, "services", "machine"),
    },
    user: {
      root: join(root, "user"),
      config: join(root, "user", "config"),
      data: join(root, "user", "data"),
      logs: join(root, "user", "logs"),
      runtime: join(root, "user", "runtime"),
      developerInstall: join(root, "user", "app"),
      worktrees: join(root, "user", "worktrees"),
    },
    machine: {
      install: join(root, "machine", "app"),
      config: join(root, "machine", "config"),
      data: join(root, "machine", "data"),
      logs: join(root, "machine", "logs"),
      runtime: join(root, "machine", "runtime"),
    },
  };
}

function currentPlatform(): "windows" | "macos" | "linux" {
  return platform() === "win32" ? "windows" : platform() === "darwin" ? "macos" : "linux";
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") throw new Error(`Unsupported ${value}`);
  return value;
}

function runtimePath(): string {
  return currentPlatform() === "windows" ? "runtime/user/node.exe" : "runtime/user/node";
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
