import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  DEVICE_STATE_SCHEMA_VERSION,
  DeviceReleaseManifestSchema,
  DeviceReleaseStateSchema,
  deviceReleaseManifestPayload,
  type DeviceReleaseManifest,
} from "@faultline/contracts";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { DeviceReleaseStateRepository } from "./device-release-state.js";
import {
  installationRecordPath,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import { ensureFaultlineOwnedRoot } from "./owned-paths.js";
import {
  InstalledDeviceUpdateCoordinator,
  lifecycleSpawnInvocation,
} from "./device-update-stager.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("installed whole-Device update coordinator", () => {
  it("launches Linux lifecycle work outside the endpoint systemd cgroup", async () => {
    const fixture = await updateFixture();
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    const operation = join(fixture.root, "status", "updates", "upd_12345678");
    const planPath = join(operation, "device-update.json");
    const invocation = lifecycleSpawnInvocation({
      ...record,
      paths: { ...record.paths, platform: "linux" },
    }, planPath, "systemd-service-invocation");

    expect(invocation).toEqual({
      command: "systemd-run",
      arguments: [
        "--user",
        "--quiet",
        "--collect",
        "--no-block",
        "--unit=faultline-device-update-upd_12345678",
        "--service-type=exec",
        "--",
        join(record.endpoints[0]!.installRoot, "runtime", "user", "node"),
        record.lifecycleExecutable,
        planPath,
      ],
    });
    expect(lifecycleSpawnInvocation({
      ...record,
      paths: { ...record.paths, platform: "linux" },
    }, planPath, "")).toEqual({
      command: join(record.endpoints[0]!.installRoot, "runtime", "user", "node"),
      arguments: [record.lifecycleExecutable, planPath],
    });
  });

  it("downloads canary bytes through authenticated Device transport", async () => {
    const fixture = await updateFixture();
    const paths: string[] = [];
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      authenticatedFetch: async (path) => {
        paths.push(path);
        return new Response(Buffer.from(fixture.archive), { status: 200 });
      },
      fetch: async () => {
        throw new Error("Canary download escaped authenticated transport.");
      },
      spawn: (() => ({ pid: 42, unref() {} })) as never,
    });

    await expect(coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    })).resolves.toMatchObject({ state: "scheduled" });
    expect(paths).toEqual([
      `/releases/device-candidate/${currentPlatform()}/${supportedArchitecture()}/0.2.0/`
        + `faultline-update-${currentPlatform()}-${supportedArchitecture()}-0.2.0.tgz`,
    ]);
  });

  it("verifies once, drains active work, and schedules the durable lifecycle plan", async () => {
    const fixture = await updateFixture();
    let active = 1;
    let spawned = 0;
    let spawnedCommand: string | undefined;
    let spawnedArguments: string[] | undefined;
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => active),
      fetch: async () => new Response(Buffer.from(fixture.archive), {
        status: 200,
        headers: { "content-length": String(fixture.archive.byteLength) },
      }),
      spawn: ((command: string, arguments_: string[]) => {
        spawned += 1;
        spawnedCommand = command;
        spawnedArguments = arguments_;
        return { pid: 42, unref() {} };
      }) as never,
    });

    const draining = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });
    expect(draining).toMatchObject({ state: "draining" });
    expect(spawned).toBe(0);
    const drainingState = (await coordinator.releaseState())!;
    expect(drainingState.state).toBe("draining");

    active = 0;
    const scheduled = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });
    expect(scheduled).toMatchObject({
      state: "scheduled",
      release: { state: "installing", updateAttempts: 2 },
    });
    expect(spawned).toBe(1);
    const operation = join(
      fixture.root,
      "status",
      "updates",
      operationId("dvc_test", "0.2.0", drainingState.requestedAt),
    );
    const plan = JSON.parse(
      await readFile(join(operation, "device-update.json"), "utf8"),
    );
    expect(plan).toMatchObject({
      kind: "device-update",
      desiredVersion: "0.2.0",
      previousVersion: "0.1.0",
      rolloutRing: "canary",
    });
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    if (currentPlatform() === "windows") {
      expect(spawnedCommand).toBe(record.lifecycleExecutable);
      expect(spawnedArguments).toEqual([join(operation, "device-update.json")]);
    } else {
      expect(spawnedCommand).toBe(join(
        record.endpoints[0]!.installRoot,
        "runtime",
        "user",
        "node",
      ));
      expect(spawnedArguments).toEqual([
        record.lifecycleExecutable,
        join(operation, "device-update.json"),
      ]);
    }
  });

  it.runIf(platform() === "darwin")(
    "queues macOS updates for the privileged helper instead of spawning a child",
    async () => {
      const fixture = await updateFixture();
      const record = JSON.parse(
        await readFile(fixture.recordPath, "utf8"),
      ) as DeviceInstallationRecord;
      const intakeIdentityPath = join(
        record.paths.machine.data,
        "intake",
        "identity.json",
      );
      await mkdir(join(intakeIdentityPath, ".."), { recursive: true });
      await writeFile(intakeIdentityPath, JSON.stringify({
        version: 4,
        agent: { organizationId: "org_test" },
      }));
      const helperRecord: DeviceInstallationRecord = {
        ...record,
        lifecycleRequestDirectory: join(
          record.paths.machine.data,
          "lifecycle-requests",
        ),
        endpoints: [
          ...record.endpoints,
          {
            endpointId: "mon_test",
            role: "intake",
            owningUserId: process.getuid?.() ?? 501,
            identityPath: intakeIdentityPath,
            platformCryptoRoot: join(
              record.paths.machine.data,
              "intake",
              "platform-crypto",
            ),
            serviceStatePath: join(
              record.paths.machine.data,
              "intake",
              "service-state.json",
            ),
            installRoot: join(
              record.paths.machine.install,
              "releases",
              "0.1.0",
            ),
          },
        ],
      };
      await writeInstallationRecords(
        record.paths,
        helperRecord,
        ["user", "machine"],
      );
      let spawned = 0;
      const coordinator = new InstalledDeviceUpdateCoordinator({
        role: "intake",
        installationRecordPath: fixture.recordPath,
        trust: { test: fixture.publicKey },
        workload: workload(() => 0),
        fetch: async () => new Response(Buffer.from(fixture.archive), {
          status: 200,
        }),
        spawn: (() => {
          spawned += 1;
          return { pid: 42, unref() {} };
        }) as never,
      });

      await expect(coordinator.reconcile({
        desiredVersion: "0.2.0",
        rolloutRing: "stable",
        updatePolicy: "drain",
      })).resolves.toMatchObject({ state: "scheduled" });

      expect(spawned).toBe(0);
      const requests = await readdir(
        helperRecord.lifecycleRequestDirectory!,
      );
      expect(requests).toHaveLength(1);
      const request = JSON.parse(await readFile(
        join(helperRecord.lifecycleRequestDirectory!, requests[0]!),
        "utf8",
      )) as { planPath: string };
      const plan = JSON.parse(
        await readFile(request.planPath, "utf8"),
      ) as { installationRecordPath: string };
      expect(plan.installationRecordPath).toBe(
        installationRecordPath(record.paths, "machine"),
      );
    },
  );

  it("rejects a tampered manifest before spawning or changing installed files", async () => {
    const fixture = await updateFixture(true);
    let spawned = 0;
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => new Response(Buffer.from(fixture.archive), { status: 200 }),
      spawn: (() => {
        spawned += 1;
        return { pid: 42, unref() {} };
      }) as never,
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "stable",
      updatePolicy: "drain",
    });

    expect(result.state).toBe("failed");
    expect(result.detail).toMatch(/signature/i);
    expect(spawned).toBe(0);
    expect((await readFile(fixture.recordPath, "utf8"))).toContain('"releaseVersion": "0.1.0"');
  });

  it.each(["staged", "installing", "verifying", "rolling_back"] as const)(
    "resumes a %s lifecycle plan after restart without duplicating a live runner",
    async (state) => {
    const fixture = await updateFixture();
    let spawned = 0;
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => new Response(Buffer.from(fixture.archive), { status: 200 }),
      spawn: (() => {
        spawned += 1;
        return { pid: 42, unref() {} };
      }) as never,
    });
    await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });
    expect(spawned).toBe(1);
    const release = (await coordinator.releaseState())!;
    const operation = join(
      fixture.root,
      "status",
      "updates",
      operationId("dvc_test", "0.2.0", release.requestedAt),
    );
    const pending = join(operation, "device-update.json");
    const running = `${pending}.running`;
    await rename(pending, running);
    const statePath = `${join(fixture.root, "status", "device.json")}.release.json`;
    await writeFile(statePath, `${JSON.stringify({ ...release, state }, null, 2)}\n`);
    const lock = `${running}.lock`;
    await mkdir(lock);
    await writeFile(join(lock, "owner"), `${process.pid}\n`);

    await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });
    expect(spawned).toBe(1);
    expect(await coordinator.releaseState()).toEqual({ ...release, state });
    await rm(lock, { recursive: true, force: true });
    await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });
    expect(spawned).toBe(2);
  });

  it("recovers staging interrupted before its lifecycle plan was written", async () => {
    const fixture = await updateFixture();
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => new Response(Buffer.from(fixture.archive), { status: 200 }),
      spawn: (() => ({ pid: 42, unref() {} })) as never,
    });
    const input = { desiredVersion: "0.2.0", rolloutRing: "canary", updatePolicy: "drain" } as const;
    await coordinator.reconcile(input);
    const release = (await coordinator.releaseState())!;
    const operation = join(fixture.root, "status", "updates", operationId("dvc_test", "0.2.0", release.requestedAt));
    const planPath = join(operation, "device-update.json");
    await rm(planPath);
    await new DeviceReleaseStateRepository(`${join(fixture.root, "status", "device.json")}.release.json`)
      .replace({ ...release, state: "staged" });

    await expect(coordinator.reconcile(input)).resolves.toMatchObject({
      state: "scheduled", release: { state: "installing" },
    });
    expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({ desiredVersion: "0.2.0" });
  });

  it("keeps coordinator work running while the other installed peer is unavailable", async () => {
    const fixture = await updateFixture();
    let pauses = 0;
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: {
        ...workload(() => 0),
        pauseNewWork: async () => { pauses += 1; },
      },
      preparePeer: async () => false,
      fetch: async () => new Response(Buffer.from(fixture.archive), { status: 200 }),
      spawn: (() => ({ pid: 42, unref() {} })) as never,
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });

    expect(result).toMatchObject({ state: "draining" });
    expect(pauses).toBe(0);
  });

  it("reports a completed installed release as healthy instead of preserving a stale failure", async () => {
    const fixture = await updateFixture();
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    await writeInstallationRecords(
      record.paths,
      { ...record, releaseVersion: "0.2.0" },
      ["user"],
    );
    const state = new DeviceReleaseStateRepository(
      `${record.statusPath}.release.json`,
    );
    await state.replace(DeviceReleaseStateSchema.parse({
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      deviceId: record.deviceId,
      organizationId: "org_test",
      desiredVersion: "0.2.0",
      currentVersion: "0.2.0",
      previousVersion: "0.1.0",
      stagedVersion: "0.2.0",
      platform: {
        os: currentPlatform(),
        architecture: supportedArchitecture(),
        version: process.version,
      },
      manifestSha256: "a".repeat(64),
      rolloutRing: "canary",
      state: "failed",
      componentHealth: { "test-component": "healthy" },
      requestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      failureDetail: "A late staging attempt could not read an old ownership marker.",
    }));
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => {
        throw new Error("The current release must not be downloaded again.");
      },
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });

    expect(result).toMatchObject({
      state: "current",
      release: {
        state: "healthy",
        currentVersion: "0.2.0",
        stagedVersion: undefined,
        failureDetail: undefined,
      },
    });
    const persisted = (await state.read())!;
    expect(persisted).toMatchObject({
      state: "healthy",
      currentVersion: "0.2.0",
    });
    expect(persisted.stagedVersion).toBeUndefined();
    expect(persisted.failureDetail).toBeUndefined();
  });

  it("clears a failed staged release when desired state returns to the installed version", async () => {
    const fixture = await updateFixture();
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    const state = new DeviceReleaseStateRepository(
      `${record.statusPath}.release.json`,
    );
    await state.replace(DeviceReleaseStateSchema.parse({
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      deviceId: record.deviceId,
      organizationId: "org_test",
      desiredVersion: "0.2.0",
      currentVersion: "0.1.0",
      previousVersion: "0.1.0",
      stagedVersion: "0.2.0",
      platform: {
        os: currentPlatform(),
        architecture: supportedArchitecture(),
        version: process.version,
      },
      manifestSha256: "a".repeat(64),
      rolloutRing: "stable",
      state: "failed",
      componentHealth: { "test-component": "healthy" },
      requestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      failureDetail: "spawn ENOEXEC",
    }));
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => {
        throw new Error("The installed release must not be downloaded again.");
      },
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.1.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });

    expect(result).toMatchObject({
      state: "current",
      release: {
        desiredVersion: "0.1.0",
        currentVersion: "0.1.0",
        rolloutRing: "canary",
        state: "healthy",
      },
    });
    expect(await state.read()).toMatchObject({
      desiredVersion: "0.1.0",
      currentVersion: "0.1.0",
      state: "healthy",
    });
  });

  it("records an incompatible target once and removes its staged payload", async () => {
    const fixture = await updateFixture(false, ["0.0.9"]);
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    const state = new DeviceReleaseStateRepository(
      `${record.statusPath}.release.json`,
    );
    await state.replace(DeviceReleaseStateSchema.parse({
      schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
      deviceId: record.deviceId,
      organizationId: "org_test",
      desiredVersion: record.releaseVersion,
      currentVersion: record.releaseVersion,
      previousVersion: record.releaseVersion,
      platform: {
        os: currentPlatform(),
        architecture: supportedArchitecture(),
        version: process.version,
      },
      manifestSha256: "a".repeat(64),
      rolloutRing: "stable",
      state: "healthy",
      componentHealth: {},
      requestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    }));
    let downloads = 0;
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => {
        downloads += 1;
        return new Response(Buffer.from(fixture.archive), { status: 200 });
      },
    });
    const request = {
      desiredVersion: "0.2.0",
      rolloutRing: "stable" as const,
      updatePolicy: "drain" as const,
    };

    await expect(coordinator.reconcile(request)).resolves.toMatchObject({
      state: "failed",
      detail: expect.stringMatching(/not compatible/i),
    });
    await expect(coordinator.reconcile(request)).resolves.toMatchObject({
      state: "failed",
      detail: expect.stringMatching(/not compatible/i),
    });

    expect(downloads).toBe(1);
    const persisted = (await state.read())!;
    expect(persisted).toMatchObject({
      desiredVersion: "0.2.0",
      currentVersion: "0.1.0",
      state: "failed",
    });
    expect(persisted.stagedVersion).toBeUndefined();
    await expect(readdir(join(fixture.root, "status", "updates")))
      .resolves.toEqual([]);

    await state.replace({
      ...persisted,
      nextAttemptAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await expect(coordinator.reconcile(request)).resolves.toMatchObject({
      state: "failed",
      detail: expect.stringMatching(/not compatible/i),
    });
    expect(downloads).toBe(2);
    await expect(readdir(join(fixture.root, "status", "updates")))
      .resolves.toEqual([]);
  });

  it("prunes abandoned owned update operations before reconciling", async () => {
    const fixture = await updateFixture();
    const updatesRoot = join(fixture.root, "status", "updates");
    await mkdir(updatesRoot, { recursive: true });
    for (const operation of ["upd_abandoned1234", "upd_pkg_abandoned1234"]) {
      await ensureFaultlineOwnedRoot(
        join(updatesRoot, operation),
        updatesRoot,
        "lifecycle-state",
        operation,
      );
      const abandonedAt = new Date(Date.now() - 10 * 60_000);
      await utimes(join(updatesRoot, operation), abandonedAt, abandonedAt);
    }
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => {
        throw new Error("The installed release must not be downloaded.");
      },
    });

    await expect(coordinator.reconcile({
      desiredVersion: "0.1.0",
      rolloutRing: "stable",
      updatePolicy: "drain",
    })).resolves.toMatchObject({ state: "current" });

    await expect(readdir(updatesRoot)).resolves.toEqual([]);
  });

  it("does not reuse the legacy deterministic operation directory", async () => {
    const fixture = await updateFixture();
    const legacy = join(
      fixture.root,
      "status",
      "updates",
      legacyOperationId("dvc_test", "0.2.0"),
    );
    await mkdir(legacy, { recursive: true });
    await writeFile(
      join(legacy, ".faultline-owned-root.json"),
      "stale privileged marker",
    );
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => new Response(Buffer.from(fixture.archive), { status: 200 }),
      spawn: (() => ({ pid: 42, unref() {} })) as never,
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });

    expect(result.state).toBe("scheduled");
    const release = (await coordinator.releaseState())!;
    const operation = join(
      fixture.root,
      "status",
      "updates",
      operationId("dvc_test", "0.2.0", release.requestedAt),
    );
    expect(JSON.parse(
      await readFile(join(operation, "device-update.json"), "utf8"),
    )).toMatchObject({ desiredVersion: "0.2.0" });
  });

  it("does not downgrade a concurrently completed release when staging fails late", async () => {
    const fixture = await updateFixture();
    const record = JSON.parse(
      await readFile(fixture.recordPath, "utf8"),
    ) as DeviceInstallationRecord;
    const state = new DeviceReleaseStateRepository(
      `${record.statusPath}.release.json`,
    );
    const coordinator = new InstalledDeviceUpdateCoordinator({
      role: "developer",
      installationRecordPath: fixture.recordPath,
      trust: { test: fixture.publicKey },
      workload: workload(() => 0),
      fetch: async () => {
        await writeInstallationRecords(
          record.paths,
          { ...record, releaseVersion: "0.2.0" },
          ["user"],
        );
        await state.replace(DeviceReleaseStateSchema.parse({
          schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
          deviceId: record.deviceId,
          organizationId: "org_test",
          desiredVersion: "0.2.0",
          currentVersion: "0.2.0",
          previousVersion: "0.1.0",
          platform: {
            os: currentPlatform(),
            architecture: supportedArchitecture(),
            version: process.version,
          },
          manifestSha256: "a".repeat(64),
          rolloutRing: "canary",
          state: "healthy",
          componentHealth: { "test-component": "healthy" },
          requestedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        }));
        throw new Error("Late staging failure");
      },
    });

    const result = await coordinator.reconcile({
      desiredVersion: "0.2.0",
      rolloutRing: "canary",
      updatePolicy: "drain",
    });

    expect(result).toMatchObject({
      state: "current",
      release: {
        state: "healthy",
        currentVersion: "0.2.0",
      },
    });
    expect(await state.read()).toMatchObject({
      state: "healthy",
      currentVersion: "0.2.0",
    });
  });
});

async function updateFixture(
  tamper = false,
  compatibleFrom: string[] = ["0.1.0"],
): Promise<{
  root: string;
  recordPath: string;
  archive: Uint8Array;
  publicKey: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-device-update-stage-"));
  temporaryDirectories.push(root);
  const paths = testPaths(root);
  const identityPath = join(root, "identity.json");
  const installRoot = join(
    paths.user.developerInstall,
    "releases",
    "0.1.0",
  );
  await writeFile(identityPath, JSON.stringify({
    version: 4,
    agent: { organizationId: "org_test" },
  }));
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_test",
    releaseVersion: "0.1.0",
    brokerOrigin: "http://localhost:9681",
    deviceCryptoRoot: join(root, "device-crypto"),
    statusPath: join(root, "status", "device.json"),
    paths,
    lifecycleExecutable: join(installRoot, "bin", "user", "lifecycle-runner.js"),
    endpoints: [{
      endpointId: "dev_test",
      role: "developer",
      identityPath,
      platformCryptoRoot: join(root, "endpoint-crypto"),
      serviceStatePath: join(root, "service-state.json"),
      installRoot,
    }],
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  const recordPath = join(paths.user.config, "installation.json");
  await writeInstallationRecords(paths, record, ["user"]);
  const payload = join(root, "payload-source");
  await mkdir(join(payload, "bin"), { recursive: true });
  await writeFile(join(payload, "bin", "component"), "verified component");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const unsigned = DeviceReleaseManifestSchema.parse({
    schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
    releaseId: "drel_0.2.0",
    version: "0.2.0",
    builtAt: new Date().toISOString(),
    platform: currentPlatform(),
    architecture: supportedArchitecture(),
    minimumBrokerContractVersion: CONTRACT_VERSION,
    maximumBrokerContractVersion: CONTRACT_VERSION,
    components: [{
      name: "test-component",
      version: "0.2.0",
      relativePath: "bin/component",
      size: Buffer.byteLength("verified component"),
      sha256: digest("verified component"),
      installScope: "user",
      roles: [],
      executable: false,
    }],
    lifecycleRunnerVersion: "0.2.0",
    rollback: {
      compatibleFrom,
      minimumRetainedVersion: compatibleFrom[0]!,
    },
    signingKeyId: "test",
    signature: "unsigned-placeholder-value-with-sufficient-length",
  });
  const manifest: DeviceReleaseManifest = {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(deviceReleaseManifestPayload(unsigned)),
      privateKey,
    ).toString("base64url"),
  };
  if (tamper) manifest.signature = `${manifest.signature.slice(0, -2)}xx`;
  await writeFile(join(payload, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const archivePath = join(root, "update.tgz");
  await tar.c({ cwd: payload, file: archivePath, gzip: true }, ["manifest.json", "bin"]);
  return {
    root,
    recordPath,
    archive: await readFile(archivePath),
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function workload(active: () => number) {
  return {
    pauseNewWork: async () => undefined,
    resumeWork: async () => undefined,
    activeOperations: async () => active(),
    flush: async () => undefined,
    abortActiveOperations: async () => undefined,
  };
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

function operationId(deviceId: string, version: string, requestedAt: string): string {
  return `upd_${createDigest(`${deviceId}\0${version}\0${requestedAt}`).slice(0, 24)}`;
}

function legacyOperationId(deviceId: string, version: string): string {
  return `upd_${createDigest(`${deviceId}\0${version}`).slice(0, 24)}`;
}

function digest(value: string): string {
  return createDigest(value);
}

function createDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
