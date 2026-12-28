import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DEVICE_STATE_SCHEMA_VERSION,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseComponent,
  type DeviceReleaseManifest,
  type DeviceRole,
} from "@faultline/contracts";
import type {
  InstallerJournal,
  InstallerRoleHealth,
} from "@faultline/installer-core";
import { LocalStatusRepository } from "@faultline/local-manager";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { FilesystemInstallerComponents } from "./filesystem-components.js";
import { DeviceReleaseVerifier } from "./release-verifier.js";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Device release lifecycle", () => {
  it("verifies the signed manifest, target, size, hash, and regular-file payload", async () => {
    const fixture = await releaseFixture();
    const verified = await fixture.verifier.verify(fixture.manifestPath, fixture.payloadRoot);

    expect(verified.manifest.version).toBe("1.2.3");
    expect([...verified.componentPaths.keys()]).toEqual([
      "local-manager",
      "lifecycle-runner-user",
      "native-platform-crypto-user",
      "node-runtime-user",
      "developer-agent",
      "developer-supervisor",
    ]);

    await writeFile(
      join(fixture.payloadRoot, fixture.components[2]!.relativePath),
      "tampered",
      "utf8",
    );
    await expect(fixture.verifier.verify(fixture.manifestPath, fixture.payloadRoot))
      .rejects.toThrow(/size|hash/i);
  });

  it("installs exact signed files, configures setup-only supervision, and activates a safe endpoint identity", async () => {
    const fixture = await releaseFixture();
    const paths = testPaths(fixture.directory);
    const statusRepository = new LocalStatusRepository(join(paths.user.data, "status.json"));
    const services = new TestServiceController();
    const components = new FilesystemInstallerComponents({
      manifestPath: fixture.manifestPath,
      payloadRoot: fixture.payloadRoot,
      paths,
      verifier: fixture.verifier,
      services,
      statusRepository,
    });
    const journal = testJournal();

    await components.verifyPackage(journal);
    await components.installManager(journal);
    await components.installRole("developer", journal);
    await components.configureSupervision(journal);
    await components.startSetupRole("developer", journal);
    expect(await components.roleHealth("developer", journal)).toMatchObject({ healthy: true });
    await components.activateRole("developer", journal);

    expect(await components.packageVerified(journal)).toBe(true);
    expect(await components.managerInstalled(journal)).toBe(true);
    expect(await components.roleInstalled("developer", journal)).toBe(true);
    expect(await components.supervisionConfigured(journal)).toBe(true);
    expect(services.definitions[0]).toMatchObject({
      role: "developer",
      setupOnly: true,
      brokerOrigin: "https://faultline.test/",
    });
    expect(services.started).toEqual([["developer", true]]);
    expect(services.activated).toEqual(["developer"]);

    const identity = await readFile(
      join(paths.user.data, "developer", "identity.json"),
      "utf8",
    );
    expect(identity).toContain('"version": 4');
    expect(identity).toContain("pkey_endpoint-test");
    expect(identity).not.toContain("privateKey");
    await expect(statusRepository.read()).resolves.toMatchObject({
      deviceId: "dvc_lifecycle-test",
      enrollmentState: "active",
      endpoints: [{ role: "developer", lifecycleState: "active" }],
    });
  });

  it("rolls back only files recorded as created by the current installation", async () => {
    const fixture = await releaseFixture();
    const paths = testPaths(fixture.directory);
    const components = new FilesystemInstallerComponents({
      manifestPath: fixture.manifestPath,
      payloadRoot: fixture.payloadRoot,
      paths,
      verifier: fixture.verifier,
      services: new TestServiceController(),
      statusRepository: new LocalStatusRepository(join(paths.user.data, "status.json")),
    });
    const journal = testJournal();
    await components.verifyPackage(journal);
    await components.installRole("developer", journal);
    expect(await components.roleInstalled("developer", journal)).toBe(true);

    await components.rollbackStep("developer_installed", journal);
    expect(await components.roleInstalled("developer", journal)).toBe(false);
    expect(await readFile(join(fixture.payloadRoot, "bin", "developer.js"), "utf8"))
      .toBe("developer");
  });
});

class TestServiceController implements DeviceServiceController {
  readonly definitions: EndpointServiceDefinition[] = [];
  readonly started: Array<[DeviceRole, boolean]> = [];
  readonly activated: DeviceRole[] = [];
  readonly installedRoles = new Set<DeviceRole>();

  async install(definition: EndpointServiceDefinition): Promise<void> {
    this.definitions.push(definition);
    this.installedRoles.add(definition.role);
  }

  async installed(role: DeviceRole): Promise<boolean> {
    return this.installedRoles.has(role);
  }

  async start(role: DeviceRole, setupOnly: boolean): Promise<void> {
    this.started.push([role, setupOnly]);
  }

  async health(role: DeviceRole): Promise<InstallerRoleHealth> {
    return {
      healthy: this.installedRoles.has(role),
      installedVersion: "1.2.3",
      capabilities: [{ id: "developer.status", version: 1 }],
      supportedContractVersions: [CONTRACT_VERSION],
    };
  }

  async activate(role: DeviceRole): Promise<void> {
    this.activated.push(role);
  }

  async stop(): Promise<void> {}
  async remove(role: DeviceRole): Promise<void> { this.installedRoles.delete(role); }
}

async function releaseFixture() {
  const directory = await mkdtemp(join(tmpdir(), "faultline-device-release-"));
  temporaryDirectories.push(directory);
  const payloadRoot = join(directory, "payload");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(payloadRoot, "bin"), { recursive: true });
    const definitions = [
      ["local-manager", "bin/manager.js", "manager", []],
      ["lifecycle-runner-user", "bin/lifecycle.js", "lifecycle", []],
      ["native-platform-crypto-user", "native/faultline-platform-crypto.linux-x64.node", "native", []],
      ["node-runtime-user", "runtime/node", "node", []],
      ["developer-agent", "bin/developer.js", "developer", ["developer"]],
      ["developer-supervisor", "bin/developer-host.js", "developer-host", ["developer"]],
    ] as const;
  const components: DeviceReleaseComponent[] = [];
  for (const [name, relativePath, content, roles] of definitions) {
    const bytes = Buffer.from(content);
    await mkdir(dirname(join(payloadRoot, relativePath)), { recursive: true });
    await writeFile(join(payloadRoot, relativePath), bytes);
    components.push({
      name,
      version: "1.2.3",
      relativePath,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      installScope: "user",
      roles: [...roles],
      executable: true,
    });
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    builtAt: "2026-07-23T17:00:00.000Z",
    platform: "linux",
    architecture: "x64",
    minimumBrokerContractVersion: CONTRACT_VERSION,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components,
    lifecycleRunnerVersion: "1.2.3",
    rollback: { compatibleFrom: ["1.2.2"], minimumRetainedVersion: "1.2.2" },
    signingKeyId: "test-release-key",
    signature: "placeholder-signature-value-that-is-long-enough",
  });
  const manifest: DeviceReleaseManifest = {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(deviceReleaseManifestPayload(unsigned)),
      privateKey,
    ).toString("base64url"),
  };
  const manifestPath = join(payloadRoot, "manifest.json");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return {
    directory,
    payloadRoot,
    manifestPath,
    components,
    verifier: new DeviceReleaseVerifier(
      { "test-release-key": publicKey },
      { platform: "linux", architecture: "x64" },
    ),
  };
}

function testPaths(root: string): FaultlinePlatformPaths {
  return {
    platform: "linux",
    supervision: {
      developerRegistrationRoot: join(root, "user", "systemd"),
      intakeRegistrationRoot: join(root, "machine", "systemd"),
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

function testJournal(): InstallerJournal {
  return {
    schemaVersion: 1,
    operationId: "install_lifecycle-test",
    phase: "activating",
    brokerUrl: "https://faultline.test/",
    installerVersion: "1.2.3",
    platform: { os: "linux", architecture: "x64", version: "test" },
    hostname: "devbox",
    friendlyName: "Developer workstation",
    bindingKeyId: "pkey_binding-test",
    bindingPublicJwk: {
      kty: "EC",
      crv: "P-256",
      x: "A".repeat(43),
      y: "B".repeat(43),
    },
    machineCommitment: "c".repeat(64),
    assuranceLevel: "reduced",
    assuranceProvider: "linux_restricted_file",
    assuranceEvidence: {
      provider: "linux_restricted_file",
      hardwareBacked: false,
    },
    reducedAssuranceAcknowledged: true,
    authorizedRoles: ["developer"],
    endpoints: {
      developer: {
        keyId: "pkey_endpoint-test",
        publicJwk: {
          kty: "EC",
          crv: "P-256",
          x: "A".repeat(43),
          y: "B".repeat(43),
        },
        assuranceLevel: "reduced",
        assuranceEvidence: {
          provider: "linux_restricted_file",
          hardwareBacked: false,
        },
        keyCreatedAt: "2026-07-23T17:00:00.000Z",
        capabilities: [{ id: "developer.status", version: 1 }],
        installedVersion: "1.2.3",
        healthy: true,
        agent: {
          id: "dev_lifecycle-test",
          deviceId: "dvc_lifecycle-test",
          organizationId: "org_local",
          type: "developer",
          role: "developer",
          displayName: "Developer workstation Developer",
          platform: { os: "linux", architecture: "x64", version: "test" },
          capabilities: [{ id: "developer.status", version: 1 }],
          supportedContractVersions: [CONTRACT_VERSION],
          negotiatedContractVersion: CONTRACT_VERSION,
          status: "active",
          lifecycleState: "active",
          healthState: "healthy",
          readinessState: "ready",
          installedVersion: "1.2.3",
          enrolledAt: "2026-07-23T17:00:00.000Z",
        },
      },
    },
    steps: {},
    deviceId: "dvc_lifecycle-test",
    endpointIds: ["dev_lifecycle-test"],
    createdAt: "2026-07-23T17:00:00.000Z",
    updatedAt: "2026-07-23T17:00:00.000Z",
  };
}
