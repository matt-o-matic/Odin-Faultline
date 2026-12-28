import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  DeviceReleaseStateRepository,
  DeviceRepairStateRepository,
} from "@faultline/device-lifecycle";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import { DesktopLifecycleSupportEvidence } from "./support-evidence.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("DesktopLifecycleSupportEvidence", () => {
  it("collects validated update and repair state from fixed owned roots", async () => {
    const root = await temporaryDirectory();
    const paths = testPaths(root);
    const statusPath = join(paths.user.data, "status.json");
    await new DeviceReleaseStateRepository(`${statusPath}.release.json`)
      .replace({
        schemaVersion: 1,
        deviceId: "dvc_support-evidence",
        organizationId: "org_support-evidence",
        desiredVersion: "0.2.0",
        currentVersion: "0.1.0",
        previousVersion: "0.0.9",
        platform: { os: "windows", architecture: "x64", version: "11" },
        manifestSha256: "a".repeat(64),
        rolloutRing: "stable",
        state: "rolled_back",
        componentHealth: { manager: "healthy" },
        updateAttempts: 1,
        interventionRequired: false,
        requestedAt: "2026-07-24T10:00:00.000Z",
        startedAt: "2026-07-24T10:01:00.000Z",
        completedAt: "2026-07-24T10:02:00.000Z",
        rollbackDetail: "Candidate health check failed.",
      });
    const repairPath = join(
      paths.user.data,
      "lifecycle",
      "repairs",
      "rep_support-evidence",
      "repair-state.json",
    );
    await new DeviceRepairStateRepository(repairPath).write({
      schemaVersion: 1,
      operationId: "rep_support-evidence",
      deviceId: "dvc_support-evidence",
      releaseVersion: "0.1.0",
      roles: ["developer"],
      state: "healthy",
      attempt: 1,
      startedAt: "2026-07-24T11:00:00.000Z",
      updatedAt: "2026-07-24T11:01:00.000Z",
      detail: "Signed components and live health were verified.",
    });

    await expect(new DesktopLifecycleSupportEvidence(paths, statusPath)
      .collect()).resolves.toEqual({
      update: expect.objectContaining({
        desiredVersion: "0.2.0",
        state: "rolled_back",
      }),
      repairs: [expect.objectContaining({
        operationId: "rep_support-evidence",
        state: "healthy",
      })],
      unavailableScopes: [],
    });
  });

  it("reports an inaccessible owned scope without accepting caller paths", async () => {
    const root = await temporaryDirectory();
    const paths = testPaths(root);
    const statusPath = join(paths.user.data, "status.json");
    const machineRepairRoot = join(
      paths.machine.data,
      "lifecycle",
      "repairs",
    );
    await mkdir(join(paths.machine.data, "lifecycle"), { recursive: true });
    await writeFile(machineRepairRoot, "not a directory", "utf8");
    const broken = new DesktopLifecycleSupportEvidence(paths, statusPath);

    await expect(broken.collect()).resolves.toMatchObject({
      repairs: [],
      unavailableScopes: ["machine-repair-history"],
    });
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-support-evidence-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testPaths(root: string): FaultlinePlatformPaths {
  const user = join(root, "user");
  const machine = join(root, "machine");
  return {
    platform: "macos",
    supervision: {
      developerRegistrationRoot: join(root, "launch-agents"),
      intakeRegistrationRoot: join(root, "launch-daemons"),
    },
    user: {
      root: user,
      config: join(user, "config"),
      data: join(user, "data"),
      logs: join(user, "logs"),
      runtime: join(user, "runtime"),
      developerInstall: join(user, "app"),
      worktrees: join(user, "worktrees"),
    },
    machine: {
      install: join(machine, "app"),
      config: join(machine, "config"),
      data: join(machine, "data"),
      logs: join(machine, "logs"),
      runtime: join(machine, "runtime"),
    },
  };
}
