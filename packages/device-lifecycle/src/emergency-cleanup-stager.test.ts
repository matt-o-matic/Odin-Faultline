import {
  mkdtemp,
  readFile,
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
import { stageEmergencyCleanup } from "./emergency-cleanup-stager.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("stageEmergencyCleanup", () => {
  it("stages a fixed whole-Device plan and detects privileged Intake cleanup", async () => {
    const fixture = await installation(["developer", "intake"]);

    const staged = await stageEmergencyCleanup(
      fixture.path,
      { removeWorktrees: false, removeMetadata: true },
      "local_stage-test",
    );

    expect(staged).toMatchObject({
      operationId: "local_stage-test",
      lifecycleExecutable: fixture.record.lifecycleExecutable,
      runtimeExecutable: join(
        fixture.record.paths.machine.install,
        "runtime",
        "machine",
        "node",
      ),
      roles: ["developer", "intake"],
      requiresElevation: true,
    });
    const plan = JSON.parse(await readFile(staged.planPath, "utf8"));
    expect(plan).toMatchObject({
      installationRecordPath: fixture.path,
      wholeDevice: true,
      authorization: {
        source: "local-emergency",
        operationId: "local_stage-test",
        removeWorktrees: false,
        removeMetadata: true,
        endpointIds: ["dev_stage-test", "mon_stage-test"],
      },
    });
    expect(JSON.stringify(plan)).not.toMatch(
      /accessToken|pairingKey|password|privateKey/i,
    );
  });

  it("limits endpoint removal to an installed selected role", async () => {
    const fixture = await installation(["developer"]);

    await expect(stageEmergencyCleanup(
      fixture.path,
      {
        endpointRole: "developer",
        removeWorktrees: false,
        removeMetadata: false,
      },
      "local_developer-test",
    )).resolves.toMatchObject({
      roles: ["developer"],
      requiresElevation: false,
    });
    await expect(stageEmergencyCleanup(
      fixture.path,
      {
        endpointRole: "intake",
        removeWorktrees: false,
        removeMetadata: true,
      },
      "local_intake-test",
    )).rejects.toThrow(/not installed/i);
  });
});

async function installation(
  roles: Array<"developer" | "intake">,
): Promise<{
  path: string;
  record: DeviceInstallationRecord;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-emergency-stage-"));
  directories.push(root);
  const paths = isolatedPaths(root);
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_stage-test",
    organizationId: "org_stage-test",
    releaseVersion: "1.2.3",
    brokerOrigin: "https://faultline.example/",
    bindingKeyId: "binding-stage-test",
    deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
    statusPath: join(paths.user.data, "status.json"),
    paths,
    lifecycleExecutable: join(
      paths.machine.install,
      "releases",
      "1.2.3",
      "lifecycle-runner",
    ),
    endpoints: roles.map((role) => ({
      endpointId: role === "developer"
        ? "dev_stage-test"
        : "mon_stage-test",
      role,
      identityPath: join(
        role === "developer" ? paths.user.data : paths.machine.data,
        role,
        "identity.json",
      ),
      platformCryptoRoot: join(
        role === "developer" ? paths.user.data : paths.machine.data,
        role,
        "platform-crypto",
      ),
      serviceStatePath: join(
        role === "developer" ? paths.user.data : paths.machine.data,
        role,
        "service.json",
      ),
      installRoot: role === "developer"
        ? paths.user.developerInstall
        : paths.machine.install,
    })),
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  await writeInstallationRecords(paths, record, ["user"]);
  return { path: installationRecordPath(paths, "user"), record };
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
