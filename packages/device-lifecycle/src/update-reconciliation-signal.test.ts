import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import {
  installationRecordPath,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import {
  requestDeviceUpdateReconciliation,
  UpdateReconciliationSignal,
} from "./update-reconciliation-signal.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("UpdateReconciliationSignal", () => {
  it("requests only a fresh check with no caller-selected release or artifact", async () => {
    const fixture = await installation();
    const signal = new UpdateReconciliationSignal(fixture.record.statusPath);

    await expect(signal.consumeIfNew()).resolves.toBe(false);
    await expect(requestDeviceUpdateReconciliation(fixture.path)).resolves
      .toMatch(/^reconcile_[a-f0-9]{32}$/);
    await expect(signal.consumeIfNew()).resolves.toBe(true);
    await expect(signal.consumeIfNew()).resolves.toBe(false);
    await requestDeviceUpdateReconciliation(fixture.path);
    await expect(signal.consumeIfNew()).resolves.toBe(true);
  });

  it("notifies the installed agent without a filesystem polling loop", async () => {
    const fixture = await installation();
    const signal = new UpdateReconciliationSignal(fixture.record.statusPath);
    let notify!: () => void;
    const notified = new Promise<void>((resolve) => { notify = resolve; });
    const stop = signal.watch(notify);
    try {
      await requestDeviceUpdateReconciliation(fixture.path);
      await Promise.race([
        notified,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Filesystem notification timed out.")), 2_000)),
      ]);
      await expect(signal.consumeIfNew()).resolves.toBe(true);
    } finally {
      stop();
    }
  });
});

async function installation(): Promise<{
  path: string;
  record: DeviceInstallationRecord;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-update-signal-"));
  directories.push(root);
  const paths = isolatedPaths(root);
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_update-signal",
    organizationId: "org_update-signal",
    releaseVersion: "1.2.3",
    brokerOrigin: "https://faultline.example/",
    deviceCryptoRoot: join(paths.user.data, "device", "crypto"),
    statusPath: join(paths.user.data, "status.json"),
    paths,
    lifecycleExecutable: join(root, "lifecycle"),
    endpoints: [{
      endpointId: "dev_update-signal",
      role: "developer",
      identityPath: join(paths.user.data, "developer", "identity.json"),
      platformCryptoRoot: join(paths.user.data, "developer", "crypto"),
      serviceStatePath: join(paths.user.data, "developer", "service.json"),
      installRoot: paths.user.developerInstall,
    }],
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  await writeInstallationRecords(paths, record, ["user"]);
  return {
    path: installationRecordPath(paths, "user"),
    record,
  };
}

function isolatedPaths(root: string): FaultlinePlatformPaths {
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
