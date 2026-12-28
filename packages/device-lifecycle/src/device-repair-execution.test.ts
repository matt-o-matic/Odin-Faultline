import {
  createHash,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseComponent,
  type DeviceRole,
} from "@faultline/contracts";
import { LocalStatusRepository } from "@faultline/local-manager";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { executeDeviceRepairPlan } from "./device-repair-execution.js";
import {
  DeviceRepairStateRepository,
  type DeviceRepairPlan,
} from "./device-repair-plan.js";
import { stageAndExecuteDeviceRepair } from "./device-repair-stager.js";
import {
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Device repair execution", () => {
  it("restores signed files and service state without replacing Device or endpoint identity", async () => {
    const fixture = await repairFixture(["developer"]);
    const identityBefore = await readFile(
      fixture.record.endpoints[0]!.identityPath,
      "utf8",
    );
    await writeFile(fixture.developerEntrypoint, "corrupt developer payload");

    await executeDeviceRepairPlan(fixture.planPath, fixture.plan, {
      trust: { test: fixture.publicKey },
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    expect(await readFile(fixture.developerEntrypoint, "utf8"))
      .toBe("signed developer-agent");
    expect(await readFile(
      fixture.record.endpoints[0]!.identityPath,
      "utf8",
    )).toBe(identityBefore);
    expect(fixture.signedKeyIds).toEqual(new Set([
      "pkey_binding-test",
      "pkey_developer-test",
    ]));
    expect(fixture.services.current("developer")).toMatchObject({
      role: "developer",
      version: "0.1.0",
    });
    expect(await new DeviceRepairStateRepository(
      fixture.plan.statePath,
    ).read()).toMatchObject({
      state: "healthy",
      attempt: 1,
      roles: ["developer"],
    });
    expect(await new LocalStatusRepository(
      fixture.record.statusPath,
    ).read()).toMatchObject({
      deviceId: "dvc_repair",
      friendlyName: "Repair station",
      brokerConnection: "online",
      endpoints: [{
        role: "developer",
        connectionState: "online",
      }],
    });
  });

  it("repairs only the selected role and leaves its sibling component and service untouched", async () => {
    const fixture = await repairFixture(["developer", "intake"], ["developer"]);
    const intakeBefore = await readFile(fixture.intakeEntrypoint!, "utf8");
    const intakeDefinition = fixture.services.current("intake");
    await writeFile(fixture.developerEntrypoint, "corrupt developer payload");

    await executeDeviceRepairPlan(fixture.planPath, fixture.plan, {
      trust: { test: fixture.publicKey },
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    expect(await readFile(fixture.intakeEntrypoint!, "utf8")).toBe(intakeBefore);
    expect(fixture.services.current("intake")).toBe(intakeDefinition);
    expect(fixture.services.touchedRoles).not.toContain("intake");
    expect(fixture.services.probedRoles).toContain("intake");
    expect(fixture.signedKeyIds).toContain("pkey_intake-test");
  });

  it("carries user-key verification across elevation for a dual-role repair", async () => {
    const fixture = await repairFixture(["developer", "intake"]);
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    fixture.record.bindingPublicJwk = pair.publicKey.export({
      format: "jwk",
    }) as NonNullable<DeviceInstallationRecord["bindingPublicJwk"]>;
    fixture.record.machineCommitment = "a".repeat(64);
    fixture.record.assuranceEvidence = {
      provider: "linux_restricted_file",
      hardwareBacked: false,
    };
    await writeInstallationRecords(
      fixture.record.paths,
      fixture.record,
      ["user", "machine"],
    );
    const developerIdentityPath = fixture.record.endpoints.find(
      (endpoint) => endpoint.role === "developer",
    )!.identityPath;
    let commandStateRevision = 0;
    const mutateDeveloperCommandState = async () => {
      const identity = JSON.parse(
        await readFile(developerIdentityPath, "utf8"),
      ) as Record<string, unknown>;
      commandStateRevision += 1;
      await writeFile(developerIdentityPath, `${JSON.stringify({
        ...identity,
        completedCommands: [{
          commandId: `cmd_${commandStateRevision}`,
          state: "succeeded",
        }],
      }, null, 2)}\n`);
    };
    const calls: string[] = [];
    let elevated = false;
    const cryptoFactory = async (
      _dataRoot: string,
      role: "device" | DeviceRole = "device",
    ): Promise<PlatformCryptoProvider> => ({
      sign: async (keyId: string, challenge: string) => {
        calls.push(`${elevated ? "elevated" : "user"}:${role}`);
        if (elevated && role !== "intake") {
          throw new Error("user key is unavailable after elevation");
        }
        return {
          keyId,
          algorithm: "ES256",
          signature: role === "device"
            ? sign(
                "sha256",
                Buffer.from(challenge, "utf8"),
                pair.privateKey,
              ).toString("base64url")
            : Buffer.from(`${role}-proof`, "utf8").toString("base64url"),
        };
      },
    } as unknown as PlatformCryptoProvider);

    const result = await stageAndExecuteDeviceRepair({
      payloadRoot: fixture.payloadRoot,
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      operationBase: join(fixture.root, "elevated-repair"),
      cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
      executeStaged: async (staged) => {
        await mutateDeveloperCommandState();
        elevated = true;
        const plan = JSON.parse(
          await readFile(staged.planPath, "utf8"),
        ) as DeviceRepairPlan;
        await executeDeviceRepairPlan(staged.planPath, plan, {
          trust: { test: fixture.publicKey },
          cryptoFactory,
          serviceFactory: (() => fixture.services) as never,
          selfCheck: mutateDeveloperCommandState,
        });
      },
    });

    expect(calls).toEqual([
      "user:developer",
      "user:device",
      "elevated:intake",
    ]);
    expect(await new DeviceRepairStateRepository(result.statePath).read())
      .toMatchObject({ state: "healthy" });
  });

  it.each([
    "pkey_binding-test",
    `faultline-device-${"1".repeat(32)}`,
    `faultline-se-device-${"2".repeat(32)}`,
  ])("fails before stopping services when preserved key %s is unusable", async (keyId) => {
    const fixture = await repairFixture(["developer"]);
    fixture.record.bindingKeyId = keyId;
    await writeInstallationRecords(fixture.record.paths, fixture.record, ["user"]);
    fixture.unusableKeys.add(keyId);

    await expect(executeDeviceRepairPlan(
      fixture.planPath,
      fixture.plan,
      {
        trust: { test: fixture.publicKey },
        cryptoFactory: fixture.cryptoFactory,
        serviceFactory: (() => fixture.services) as never,
        selfCheck: async () => undefined,
      },
    )).rejects.toThrow(/re-enrollment is required/i);

    expect(fixture.services.touchedRoles).toEqual([]);
    expect(await new DeviceRepairStateRepository(
      fixture.plan.statePath,
    ).read()).toMatchObject({ state: "failed" });
  });

  it("does not overwrite status that belongs to a different Device identity", async () => {
    const fixture = await repairFixture(["developer"]);
    await new LocalStatusRepository(fixture.record.statusPath).write({
      schemaVersion: 1,
      deviceId: "dvc_another",
      hostname: "other-host",
      friendlyName: "Another Device",
      platform: fixture.record.statusSeed!.platform,
      enrollmentState: "active",
      assuranceLevel: "reduced",
      assuranceProvider: "linux_restricted_file",
      managerVersion: "0.1.0",
      updateState: "healthy",
      endpoints: [],
      brokerOrigin: fixture.record.brokerOrigin,
      brokerConnection: "online",
      updatedAt: new Date().toISOString(),
    });

    await expect(executeDeviceRepairPlan(
      fixture.planPath,
      fixture.plan,
      {
        trust: { test: fixture.publicKey },
        cryptoFactory: fixture.cryptoFactory,
        serviceFactory: (() => fixture.services) as never,
        selfCheck: async () => undefined,
      },
    )).rejects.toThrow(/belongs to another identity/i);

    expect(fixture.services.touchedRoles).toEqual([]);
  });

  it("restores the prior service definition and fails closed when broker reconnection fails", async () => {
    const fixture = await repairFixture(["developer"]);
    const prior = fixture.services.current("developer");
    fixture.services.failBrokerHealth = true;

    await expect(executeDeviceRepairPlan(
      fixture.planPath,
      fixture.plan,
      {
        trust: { test: fixture.publicKey },
        cryptoFactory: fixture.cryptoFactory,
        serviceFactory: (() => fixture.services) as never,
        selfCheck: async () => undefined,
      },
    )).rejects.toThrow(/did not reconnect to the broker/i);

    expect(fixture.services.current("developer")).toEqual(prior);
    expect(await new DeviceRepairStateRepository(
      fixture.plan.statePath,
    ).read()).toMatchObject({ state: "failed" });
  });

  it("reports explicit re-enrollment when the broker rejects the preserved identity", async () => {
    const fixture = await repairFixture(["developer"]);
    fixture.services.rejectBrokerIdentity = true;

    await expect(executeDeviceRepairPlan(
      fixture.planPath,
      fixture.plan,
      {
        trust: { test: fixture.publicKey },
        cryptoFactory: fixture.cryptoFactory,
        serviceFactory: (() => fixture.services) as never,
        selfCheck: async () => undefined,
      },
    )).rejects.toThrow(/re-enrollment is required/i);
  });

  it("stages only a verified matching release and resumes its pending operation", async () => {
    const fixture = await repairFixture(["developer"]);
    const operationBase = join(fixture.root, "staged-repairs");
    fixture.services.failBrokerHealth = true;

    await expect(stageAndExecuteDeviceRepair({
      payloadRoot: fixture.payloadRoot,
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      operationBase,
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    })).rejects.toThrow(/did not reconnect to the broker/i);

    fixture.services.failBrokerHealth = false;
    const result = await stageAndExecuteDeviceRepair({
      payloadRoot: fixture.payloadRoot,
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      operationBase,
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    expect(result.resumed).toBe(true);
    expect(await new DeviceRepairStateRepository(result.statePath).read())
      .toMatchObject({
        state: "healthy",
        attempt: 2,
      });
    await expect(readFile(join(operationBase, "pending.json"), "utf8"))
      .rejects.toThrow();
    await expect(readFile(
      join(dirname(result.statePath), "payload", "manifest.json"),
      "utf8",
    )).rejects.toThrow();
  });

  it("retires a failed pending repair after the installed release changes", async () => {
    const fixture = await repairFixture(["developer"]);
    const operationBase = join(fixture.root, "stale-staged-repair");
    fixture.services.failBrokerHealth = true;

    await expect(stageAndExecuteDeviceRepair({
      payloadRoot: fixture.payloadRoot,
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      operationBase,
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    })).rejects.toThrow(/did not reconnect to the broker/i);

    const pending = JSON.parse(
      await readFile(join(operationBase, "pending.json"), "utf8"),
    ) as { operationId: string; planPath: string };
    const stalePlan = JSON.parse(
      await readFile(pending.planPath, "utf8"),
    ) as DeviceRepairPlan;
    const staleState = await new DeviceRepairStateRepository(
      stalePlan.statePath,
    ).read();
    await writeFile(stalePlan.statePath, `${JSON.stringify({
      ...staleState,
      releaseVersion: "0.0.9",
    }, null, 2)}\n`);
    fixture.services.failBrokerHealth = false;

    const result = await stageAndExecuteDeviceRepair({
      payloadRoot: fixture.payloadRoot,
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      operationBase,
      cryptoFactory: fixture.cryptoFactory,
      serviceFactory: (() => fixture.services) as never,
      selfCheck: async () => undefined,
    });

    expect(result.resumed).toBe(false);
    expect(result.operationId).not.toBe(pending.operationId);
    await expect(readFile(
      join(dirname(stalePlan.statePath), "payload", "manifest.json"),
      "utf8",
    )).rejects.toThrow();
  });
});

async function repairFixture(
  installedRoles: DeviceRole[],
  repairRoles = installedRoles,
): Promise<{
  root: string;
  record: DeviceInstallationRecord;
  recordPath: string;
  planPath: string;
  plan: DeviceRepairPlan;
  payloadRoot: string;
  publicKey: string;
  services: FakeRepairServices;
  developerEntrypoint: string;
  intakeEntrypoint?: string;
  signedKeyIds: Set<string>;
  unusableKeys: Set<string>;
  cryptoFactory: (dataRoot: string) => Promise<PlatformCryptoProvider>;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-device-repair-"));
  temporaryDirectories.push(root);
  const paths = testPaths(root);
  const recordPath = join(paths.user.config, "installation.json");
  const endpoints = await Promise.all(installedRoles.map(async (role) => {
    const identityPath = join(paths.user.data, role, "identity.json");
    await mkdir(resolve(identityPath, ".."), { recursive: true });
    await writeFile(identityPath, `${JSON.stringify({
      version: 4,
      agent: {
        id: role === "developer" ? "dev_repair" : "mon_repair",
        deviceId: "dvc_repair",
        status: "active",
      },
      signingKey: {
        keyId: `pkey_${role}-test`,
        algorithm: "ES256",
      },
    }, null, 2)}\n`);
    return {
      endpointId: role === "developer" ? "dev_repair" : "mon_repair",
      role,
      identityPath,
      platformCryptoRoot: join(
        paths.user.data,
        role,
        "platform-crypto",
      ),
      serviceStatePath: join(paths.user.data, role, "service-state.json"),
      installRoot: releaseRoot(paths, role),
    };
  }));
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_repair",
    releaseVersion: "0.1.0",
    brokerOrigin: "https://faultline.test",
    bindingKeyId: "pkey_binding-test",
    deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
    statusPath: join(paths.user.data, "status", "device.json"),
    statusSeed: {
      hostname: "repair-host",
      friendlyName: "Repair station",
      platform: {
        os: currentPlatform(),
        architecture: supportedArchitecture(),
        version: "test",
      },
      assuranceLevel: "reduced",
      assuranceProvider: "linux_restricted_file",
    },
    paths,
    lifecycleExecutable: join(
      paths.user.developerInstall,
      "releases",
      "0.1.0",
      "bin",
      "user",
      "lifecycle-runner.js",
    ),
    endpoints,
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  await writeInstallationRecords(
    paths,
    record,
    installedRoles.includes("intake") ? ["user", "machine"] : ["user"],
  );
  const operationId = "rep_execution1234";
  const operations = join(root, "operations");
  const operationRoot = join(operations, operationId);
  await mkdir(operations, { recursive: true });
  await ensureFaultlineOwnedRoot(
    operationRoot,
    operations,
    "lifecycle-state",
    operationId,
  );
  const payload = join(operationRoot, "payload");
  const { manifestSha256, publicKey } = await signedPayload(payload);
  for (const endpoint of endpoints) {
    const parent = resolve(endpoint.installRoot, "..");
    await ensureFaultlineOwnedRoot(
      endpoint.installRoot,
      parent,
      "release",
      "installer-operation-before-device-finalization",
    );
    const entrypoint = join(
      endpoint.installRoot,
      "bin",
      endpoint.role === "developer"
        ? "developer-agent.js"
        : "intake-agent.js",
    );
    await mkdir(resolve(entrypoint, ".."), { recursive: true });
    await writeFile(entrypoint, `signed ${endpoint.role}-agent`);
  }
  const plan: DeviceRepairPlan = {
    schemaVersion: 1,
    kind: "device-repair",
    operationId,
    installationRecordPath: recordPath,
    stagedRoot: payload,
    statePath: join(operationRoot, "repair-state.json"),
    roles: repairRoles,
    manifestSha256,
    createdAt: new Date().toISOString(),
  };
  const planPath = join(operationRoot, "device-repair.json.running");
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`);
  const definitions = installedServiceDefinitions(record);
  const services = new FakeRepairServices(definitions);
  const signedKeyIds = new Set<string>();
  const unusableKeys = new Set<string>();
  return {
    root,
    record,
    recordPath,
    planPath,
    plan,
    payloadRoot: payload,
    publicKey,
    services,
    developerEntrypoint: join(
      paths.user.developerInstall,
      "releases",
      "0.1.0",
      "bin",
      "developer-agent.js",
    ),
    intakeEntrypoint: installedRoles.includes("intake")
      ? join(
          paths.machine.install,
          "releases",
          "0.1.0",
          "bin",
          "intake-agent.js",
        )
      : undefined,
    signedKeyIds,
    unusableKeys,
    cryptoFactory: async () => ({
      sign: async (keyId: string) => {
        if (unusableKeys.has(keyId)) {
          throw new Error("key unavailable");
        }
        signedKeyIds.add(keyId);
        return {
          keyId,
          algorithm: "ES256",
          signature: "test-signature",
        };
      },
    } as unknown as PlatformCryptoProvider),
  };
}

async function signedPayload(payload: string): Promise<{
  manifestSha256: string;
  publicKey: string;
}> {
  const definitions: Array<[
    string,
    string,
    "user" | "machine",
    DeviceRole[],
    string?,
  ]> = [
    ["local-manager", "bin/faultline-manager.js", "user", []],
    ["lifecycle-runner-user", "bin/user/lifecycle-runner.js", "user", []],
    ["lifecycle-runner-machine", "bin/machine/lifecycle-runner.js", "machine", []],
    ["node-runtime-user", runtimePath("user"), "user", []],
    ["node-runtime-machine", runtimePath("machine"), "machine", []],
    ["developer-agent", "bin/developer-agent.js", "user", ["developer"]],
    ["developer-supervisor", "bin/developer-supervisor.js", "user", ["developer"]],
    ["intake-agent", "bin/intake-agent.js", "machine", ["intake"]],
    ["intake-supervisor", "bin/intake-supervisor.js", "machine", ["intake"]],
    [
      "native-platform-crypto-user",
      "native/faultline-platform-crypto.test",
      "user",
      [],
      "signed native provider",
    ],
    [
      "native-platform-crypto-machine",
      "native/faultline-platform-crypto.test",
      "machine",
      [],
      "signed native provider",
    ],
  ];
  if (currentPlatform() === "windows") {
    definitions.push([
      "intake-service-wrapper",
      "bin/machine/FaultlineIntake.exe",
      "machine",
      ["intake"],
    ]);
  }
  const components: DeviceReleaseComponent[] = [];
  for (const [
    name,
    relativePath,
    installScope,
    roles,
    sharedContent,
  ] of definitions) {
    const content = sharedContent ?? `signed ${name}`;
    const target = join(payload, ...relativePath.split("/"));
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, content);
    components.push({
      name,
      version: "0.1.0",
      relativePath,
      size: Buffer.byteLength(content),
      sha256: digest(content),
      installScope,
      roles,
      executable: true,
    });
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: 1,
    releaseId: "drel_0.1.0",
    version: "0.1.0",
    builtAt: new Date().toISOString(),
    platform: currentPlatform(),
    architecture: supportedArchitecture(),
    minimumBrokerContractVersion: CONTRACT_VERSION,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components,
    lifecycleRunnerVersion: "0.1.0",
    rollback: {
      compatibleFrom: ["0.1.0"],
      minimumRetainedVersion: "0.1.0",
    },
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
    publicKey: publicKey.export({
      type: "spki",
      format: "pem",
    }).toString(),
  };
}

class FakeRepairServices implements DeviceServiceController {
  private readonly definitions = new Map<
    DeviceRole,
    EndpointServiceDefinition
  >();

  readonly touchedRoles: DeviceRole[] = [];
  readonly probedRoles: DeviceRole[] = [];
  readonly activated = new Set<DeviceRole>();
  failBrokerHealth = false;
  rejectBrokerIdentity = false;

  constructor(definitions: EndpointServiceDefinition[]) {
    definitions.forEach((definition) => {
      this.definitions.set(definition.role, definition);
    });
  }

  current(role: DeviceRole): EndpointServiceDefinition | undefined {
    return this.definitions.get(role);
  }

  async install(definition: EndpointServiceDefinition): Promise<void> {
    this.touchedRoles.push(definition.role);
    this.definitions.set(definition.role, definition);
  }

  async installed(role: DeviceRole): Promise<boolean> {
    return this.definitions.has(role);
  }

  async start(role: DeviceRole): Promise<void> {
    this.touchedRoles.push(role);
  }

  async health(role: DeviceRole) {
    this.probedRoles.push(role);
    const definition = this.definitions.get(role);
    const active = this.activated.has(role);
    return {
      healthy: true,
      installedVersion: definition?.version ?? "missing",
      capabilities: [],
      supportedContractVersions: [CONTRACT_VERSION],
      endpointId: role === "developer" ? "dev_repair" : "mon_repair",
      brokerConnected: !active || !this.failBrokerHealth,
      brokerIdentityRejected:
        active && this.rejectBrokerIdentity,
      detail: "healthy",
    };
  }

  async activate(role: DeviceRole): Promise<void> {
    this.touchedRoles.push(role);
    this.activated.add(role);
  }

  async stop(role: DeviceRole): Promise<void> {
    this.touchedRoles.push(role);
  }

  async remove(role: DeviceRole): Promise<void> {
    this.touchedRoles.push(role);
    this.definitions.delete(role);
  }
}

function installedServiceDefinitions(
  record: DeviceInstallationRecord,
): EndpointServiceDefinition[] {
  return record.endpoints.map((endpoint) => ({
    role: endpoint.role,
    entrypoint: join(
      endpoint.installRoot,
      "bin",
      endpoint.role === "developer"
        ? "developer-agent.js"
        : "intake-agent.js",
    ),
    supervisorEntrypoint: join(
      endpoint.installRoot,
      "bin",
      endpoint.role === "developer"
        ? "developer-supervisor.js"
        : "intake-supervisor.js",
    ),
    installRoot: endpoint.installRoot,
    identityPath: endpoint.identityPath,
    platformCryptoRoot: endpoint.platformCryptoRoot,
    installationRecordPath: record.endpoints.some(
      (candidate) => candidate.role === "intake",
    )
      ? join(record.paths.machine.config, "installation.json")
      : join(record.paths.user.config, "installation.json"),
    brokerOrigin: record.brokerOrigin,
    version: record.releaseVersion,
    setupOnly: false,
  }));
}

function releaseRoot(
  paths: FaultlinePlatformPaths,
  role: DeviceRole,
): string {
  return join(
    role === "developer"
      ? paths.user.developerInstall
      : paths.machine.install,
    "releases",
    "0.1.0",
  );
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

function runtimePath(scope: "user" | "machine"): string {
  const filename = currentPlatform() === "windows" ? "node.exe" : "node";
  return `runtime/${scope}/${filename}`;
}

function currentPlatform(): "windows" | "macos" | "linux" {
  return platform() === "win32"
    ? "windows"
    : platform() === "darwin"
      ? "macos"
      : "linux";
}

function supportedArchitecture(): "x64" | "arm64" {
  const value = arch();
  if (value !== "x64" && value !== "arm64") {
    throw new Error(`Unsupported ${value}`);
  }
  return value;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
