import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DeviceReleaseManifestSchema,
  deviceReleaseManifestPayload,
  type DeviceRole,
} from "@faultline/contracts";
import type { PlatformCryptoProvider } from "@faultline/platform-crypto";
import { LocalStatusRepository } from "@faultline/local-manager";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import {
  DeviceCleanupRunner,
  LifecycleProcessScheduler,
  type DeviceCleanupPlan,
} from "./cleanup-runner.js";
import {
  ensureFaultlineOwnedRoot,
  verifyFaultlineOwnedRoot,
} from "./owned-paths.js";
import { DeviceReleaseVerifier } from "./release-verifier.js";
import type {
  DeviceServiceController,
  EndpointServiceDefinition,
} from "./service-controller.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("DeviceCleanupRunner", () => {
  it("removes only marked Faultline software, identities, metadata, and opted-in worktrees after broker authorization", async () => {
    const fixture = await cleanupFixture();
    await fixture.runner.execute(fixture.plan);

    await expect(access(fixture.releaseRoot)).rejects.toThrow();
    await expect(access(fixture.roleDataRoot)).rejects.toThrow();
    for (const metadataRoot of fixture.metadataRoots) {
      await expect(access(metadataRoot)).rejects.toThrow();
    }
    await expect(access(fixture.worktree)).rejects.toThrow();
    await expect(access(fixture.unrelated)).resolves.toBeUndefined();
    expect(fixture.services.stopped).toEqual(["developer"]);
    expect(fixture.services.removed).toEqual(["developer"]);
    expect(fixture.deletedKeys).toEqual(["pkey_cleanup-endpoint"]);
    await expect(fixture.status.read()).resolves.toBeUndefined();
  });

  it("retains revoked local identity and terminal status when metadata removal is off", async () => {
    const fixture = await cleanupFixture();
    fixture.plan.authorization.removeMetadata = false;
    await fixture.runner.execute(fixture.plan);

    await expect(access(fixture.roleDataRoot)).resolves.toBeUndefined();
    for (const metadataRoot of fixture.metadataRoots) {
      await expect(access(metadataRoot)).resolves.toBeUndefined();
    }
    expect(fixture.deletedKeys).toEqual([]);
    await expect(fixture.status.read()).resolves.toMatchObject({
      enrollmentState: "decommissioned",
      endpoints: [],
      brokerConnection: "offline",
    });
  });

  it("labels retained status as locally removed when the Hub was unreachable", async () => {
    const fixture = await cleanupFixture();
    fixture.plan.authorization = {
      source: "local-emergency",
      operationId: "local_cleanup-test",
      removeWorktrees: false,
      removeMetadata: false,
      endpointIds: ["dev_cleanup-test"],
    };
    await fixture.runner.execute(fixture.plan);

    await expect(fixture.status.read()).resolves.toMatchObject({
      enrollmentState: "decommissioned",
      endpoints: [],
      brokerConnection: "offline",
      safeDetail: expect.stringMatching(/force-remove the stale Device/i),
    });
    await expect(access(fixture.unrelated)).resolves.toBeUndefined();
  });

  it("refuses to delete a locally modified signed component", async () => {
    const fixture = await cleanupFixture();
    await writeFile(join(fixture.releaseRoot, "bin", "developer.js"), "locally modified", "utf8");

    await expect(fixture.runner.execute(fixture.plan)).rejects.toThrow(/modified release component/i);
    expect(await verifyFaultlineOwnedRoot(
      fixture.releaseRoot,
      join(fixture.paths.user.developerInstall, "releases"),
      "release",
    )).toBe(true);
    await expect(access(fixture.unrelated)).resolves.toBeUndefined();
  });

  it("writes a non-secret cleanup plan and launches a detached lifecycle process", async () => {
    const root = await temporaryRoot();
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const plan = testPlan(root);
    const fakeSpawn = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      return {
        once: () => undefined,
        unref: () => undefined,
      };
    }) as unknown as typeof import("node:child_process").spawn;
    const scheduler = new LifecycleProcessScheduler({
      stateRoot: join(root, "lifecycle", "pending"),
      stateParent: join(root, "lifecycle"),
      executable: join(root, "release", "lifecycle-runner.exe"),
      buildPlan: async () => plan,
      spawn: fakeSpawn,
    });

    await scheduler.schedule(plan.authorization, {
      decommissionRequestId: "dcm_cleanup-test",
      mode: "force",
      removeWorktrees: true,
      removeMetadata: true,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: join(root, "release", "lifecycle-runner.exe"),
      options: { detached: true, windowsHide: true, stdio: "ignore" },
    });
    const persisted = await readFile(calls[0]!.args[0]!, "utf8");
    expect(persisted).toContain("dcm_cleanup-test");
    expect(persisted).not.toMatch(/accessToken|authorization.*Bearer|password/i);
  });

  it("submits Linux cleanup to a separate transient systemd service", async () => {
    const root = await temporaryRoot();
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const plan = testPlan(root);
    const fakeSpawn = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      const child = new EventEmitter() as EventEmitter & { unref(): void };
      child.unref = () => undefined;
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    const scheduler = new LifecycleProcessScheduler({
      stateRoot: join(root, "lifecycle", "pending"),
      stateParent: join(root, "lifecycle"),
      executable: join(root, "release", "lifecycle-runner.js"),
      runtimeExecutable: join(root, "runtime", "node"),
      platform: "linux",
      role: "intake",
      resolveExecution: async () => ({
        executable: join(root, "release-2", "lifecycle-runner.js"),
        runtimeExecutable: join(root, "runtime-2", "node"),
      }),
      buildPlan: async () => plan,
      spawn: fakeSpawn,
    });

    await scheduler.schedule(plan.authorization, {
      decommissionRequestId: "dcm_cleanup-test",
      mode: "force",
      removeWorktrees: true,
      removeMetadata: true,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      command: "systemd-run",
      options: { detached: false, windowsHide: true, stdio: "ignore" },
    });
    expect(calls[0]!.args).toEqual(expect.arrayContaining([
      "--unit=faultline-lifecycle-dcm_cleanup-test",
      "--property=Type=exec",
      join(root, "runtime-2", "node"),
      join(root, "release-2", "lifecycle-runner.js"),
    ]));
    expect(calls[0]!.args).not.toContain("--collect");
  });
});

async function cleanupFixture() {
  const root = await temporaryRoot();
  const paths = testPaths(root);
  const versions = join(paths.user.developerInstall, "releases");
  const releaseRoot = join(versions, "1.2.3");
  await ensureFaultlineOwnedRoot(releaseRoot, versions, "release", "dvc_cleanup-test");
  const componentPath = join(releaseRoot, "bin", "developer.js");
  await mkdir(join(releaseRoot, "bin"), { recursive: true });
  const component = Buffer.from("signed developer");
  await writeFile(componentPath, component);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: 1,
    releaseId: "drel_1.2.3",
    version: "1.2.3",
    builtAt: "2026-07-23T17:00:00.000Z",
    platform: "linux",
    architecture: "x64",
    minimumBrokerContractVersion: CONTRACT_VERSION,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components: [{
      name: "developer-agent",
      version: "1.2.3",
      relativePath: "bin/developer.js",
      size: component.length,
      sha256: createHash("sha256").update(component).digest("hex"),
      installScope: "user",
      roles: ["developer"],
      executable: true,
    }],
    lifecycleRunnerVersion: "1.2.3",
    rollback: { compatibleFrom: ["1.2.2"], minimumRetainedVersion: "1.2.2" },
    signingKeyId: "cleanup-key",
    signature: "placeholder-signature-value-that-is-long-enough",
  });
  const manifest = {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(deviceReleaseManifestPayload(unsigned)),
      privateKey,
    ).toString("base64url"),
  };
  await writeFile(join(releaseRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  const roleDataRoot = join(paths.user.data, "developer");
  await ensureFaultlineOwnedRoot(
    roleDataRoot,
    paths.user.data,
    "developer-data",
    "dvc_cleanup-test",
  );
  await writeFile(join(roleDataRoot, "identity.json"), JSON.stringify({
    version: 4,
    signingKey: { keyId: "pkey_cleanup-endpoint" },
  }));
  const metadataRoots = [
    await ensureFaultlineOwnedRoot(
      join(paths.user.data, "device"),
      paths.user.data,
      "device-data",
      "faultline-installation",
    ),
    await ensureFaultlineOwnedRoot(
      join(paths.user.data, "installer"),
      paths.user.data,
      "installer-data",
      "faultline-installation",
    ),
    await ensureFaultlineOwnedRoot(
      join(paths.user.data, "installer-ownership"),
      paths.user.data,
      "installer-ownership",
      "faultline-installation",
    ),
  ];
  await Promise.all(metadataRoots.map((metadataRoot, index) =>
    writeFile(join(metadataRoot, `metadata-${index}.json`), "{}\n")));
  const worktree = join(paths.user.worktrees, "run_cleanup-test");
  await ensureFaultlineOwnedRoot(worktree, paths.user.worktrees, "worktree", "run_cleanup-test");
  await writeFile(join(worktree, "change.txt"), "temporary worktree", "utf8");
  const unrelated = join(root, "other-project", "source.ts");
  await mkdir(join(root, "other-project"), { recursive: true });
  await writeFile(unrelated, "must remain", "utf8");

  const status = new LocalStatusRepository(join(paths.user.data, "status.json"));
  await status.write({
    schemaVersion: 1,
    deviceId: "dvc_cleanup-test",
    hostname: "devbox",
    friendlyName: "Devbox",
    platform: { os: "linux", architecture: "x64", version: "test" },
    enrollmentState: "active",
    assuranceLevel: "reduced",
    assuranceProvider: "linux_restricted_file",
    managerVersion: "1.2.3",
    updateState: "idle",
    endpoints: [{
      role: "developer",
      installed: true,
      lifecycleState: "active",
      healthState: "healthy",
      readinessState: "ready",
      installedVersion: "1.2.3",
      connectionState: "online",
      capabilitySummary: [],
    }],
    brokerOrigin: "https://faultline.test/",
    brokerConnection: "online",
    updatedAt: new Date().toISOString(),
  });
  const deletedKeys: string[] = [];
  const crypto = deletionOnlyCrypto(deletedKeys);
  const services = new RecordingServices();
  const plan = testPlan(root);
  return {
    paths,
    releaseRoot,
    roleDataRoot,
    metadataRoots,
    worktree,
    unrelated,
    services,
    status,
    deletedKeys,
    plan,
    runner: new DeviceCleanupRunner({
      paths,
      services,
      endpointCrypto: () => crypto,
      verifier: new DeviceReleaseVerifier(
        { "cleanup-key": publicKey },
        { platform: "linux", architecture: "x64" },
      ),
      statusRepository: status,
    }),
  };
}

class RecordingServices implements DeviceServiceController {
  readonly stopped: DeviceRole[] = [];
  readonly removed: DeviceRole[] = [];
  async install(_definition: EndpointServiceDefinition): Promise<void> {}
  async installed(): Promise<boolean> { return true; }
  async start(): Promise<void> {}
  async health(): Promise<never> { throw new Error("not used"); }
  async activate(): Promise<void> {}
  async stop(role: DeviceRole): Promise<void> { this.stopped.push(role); }
  async remove(role: DeviceRole): Promise<void> { this.removed.push(role); }
}

function deletionOnlyCrypto(deleted: string[]): PlatformCryptoProvider {
  return {
    probe: async () => { throw new Error("not used"); },
    createKey: async () => { throw new Error("not used"); },
    sign: async () => { throw new Error("not used"); },
    deleteKey: async (keyId) => { deleted.push(keyId); },
    bindingCommitment: async () => { throw new Error("not used"); },
  };
}

function testPlan(root: string): DeviceCleanupPlan {
  return {
    schemaVersion: 1,
    installationRecordPath: join(root, "user", "config", "installation.json"),
    authorization: {
      decommissionRequestId: "dcm_cleanup-test",
      authorized: true,
      removeWorktrees: true,
      removeMetadata: true,
      revokedEndpointIds: ["dev_cleanup-test"],
    },
    deviceId: "dvc_cleanup-test",
    roles: ["developer"],
    releaseVersion: "1.2.3",
    wholeDevice: true,
    worktrees: [{ path: join(root, "user", "worktrees", "run_cleanup-test"), ownerId: "run_cleanup-test" }],
    createdAt: new Date().toISOString(),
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

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "faultline-cleanup-runner-"));
  directories.push(root);
  return root;
}
