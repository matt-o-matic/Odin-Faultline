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
  vi,
} from "vitest";
import type { DecommissionRequest } from "@faultline/contracts";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import {
  executeEmergencyRemoval,
} from "./emergency-removal.js";
import type { StagedEmergencyCleanup } from "./emergency-cleanup-stager.js";
import {
  installationRecordPath,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("executeEmergencyRemoval", () => {
  it("lets the Hub-authorized command perform normal cleanup", async () => {
    const fixture = await installation();
    const launch = vi.fn();
    const request = decommission();

    await expect(executeEmergencyRemoval(
      fixture.path,
      {
        removeWorktrees: false,
        removeMetadata: true,
        allowOffline: false,
      },
      {
        notify: async () => request,
        launch,
      },
    )).resolves.toEqual({
      brokerNotified: true,
      localCleanupStarted: false,
      detail: expect.stringContaining(request.decommissionRequestId),
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before cleanup without Hub revocation", async () => {
    const fixture = await installation();
    const launch = vi.fn();

    await expect(executeEmergencyRemoval(
      fixture.path,
      {
        removeWorktrees: false,
        removeMetadata: true,
        allowOffline: false,
      },
      {
        notify: async () => {
          throw new Error("Hub connection failed.");
        },
        launch,
      },
    )).rejects.toThrow(/Nothing was removed locally.*Confirm offline removal/i);
    expect(launch).not.toHaveBeenCalled();
  });

  it("launches only the internally staged plan after offline confirmation", async () => {
    const fixture = await installation();
    const staged: StagedEmergencyCleanup = {
      operationId: "local_fixed",
      planPath: join(fixture.root, "owned", "plan.json"),
      lifecycleExecutable: join(fixture.root, "release", "lifecycle"),
      runtimeExecutable: join(fixture.root, "release", "node"),
      roles: ["developer", "intake"],
      requiresElevation: true,
    };
    const stage = vi.fn(async () => staged);
    const launch = vi.fn(async () => undefined);

    await expect(executeEmergencyRemoval(
      fixture.path,
      {
        endpointRole: "intake",
        removeWorktrees: true,
        removeMetadata: false,
        allowOffline: true,
      },
      {
        notify: async () => {
          throw new Error("Hub connection failed.");
        },
        stage,
        launch,
      },
    )).resolves.toMatchObject({
      brokerNotified: false,
      localCleanupStarted: true,
      detail: expect.stringMatching(/force-remove the stale Hub entry/i),
    });
    expect(stage).toHaveBeenCalledWith(fixture.path, {
      endpointRole: "intake",
      removeWorktrees: true,
      removeMetadata: false,
    });
    expect(launch).toHaveBeenCalledWith(staged);
  });
});

async function installation(): Promise<{
  root: string;
  path: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-emergency-remove-"));
  directories.push(root);
  const paths = isolatedPaths(root);
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_remove-test",
    organizationId: "org_remove-test",
    releaseVersion: "1.2.3",
    brokerOrigin: "https://faultline.example/",
    bindingKeyId: "binding-remove-test",
    deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
    statusPath: join(paths.user.data, "status.json"),
    paths,
    lifecycleExecutable: join(root, "release", "lifecycle"),
    endpoints: [{
      endpointId: "dev_remove-test",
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
  return { root, path: installationRecordPath(paths, "user") };
}

function decommission(): DecommissionRequest {
  return {
    schemaVersion: 1,
    decommissionRequestId: "dcm_remove-test",
    organizationId: "org_remove-test",
    deviceId: "dvc_remove-test",
    mode: "force",
    removeWorktrees: false,
    removeMetadata: true,
    state: "requested",
    requestedBy: "device:dvc_remove-test",
    requestedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
