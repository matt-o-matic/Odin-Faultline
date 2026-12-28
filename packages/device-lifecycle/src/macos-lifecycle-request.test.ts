import {
  mkdtemp,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FaultlinePlatformPaths } from "@faultline/platform-paths";
import type { DeviceUpdatePlan } from "./device-update-plan.js";
import {
  installationRecordPath,
  writeInstallationRecords,
  type DeviceInstallationRecord,
} from "./installation-record.js";
import {
  enqueueMacosLifecycleRequest,
  executeMacosLifecycleRequests,
} from "./macos-lifecycle-request.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== "darwin")(
  "privileged macOS lifecycle requests",
  () => {
  it("executes one exact machine-scoped Device update request and consumes it", async () => {
    const fixture = await requestFixture();
    const executePlan = vi.fn(async () => undefined);

    await enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    );
    await enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    );
    expect(await readdir(fixture.record.lifecycleRequestDirectory!))
      .toEqual([`${fixture.plan.operationId}.json`]);
    await expect(executeMacosLifecycleRequests({
      requestDirectory: fixture.record.lifecycleRequestDirectory!,
      installationRecordPath: fixture.machineRecordPath,
      trust: {},
      executePlan,
      effectiveUserId: 0,
    })).resolves.toBe(1);

    expect(executePlan).toHaveBeenCalledWith(fixture.planPath, { trust: {} });
    expect(await readdir(fixture.record.lifecycleRequestDirectory!)).toEqual([]);
  });

  it("rejects a request that tries to execute outside the fixed machine update plan", async () => {
    const fixture = await requestFixture({
      installationRecordPath: "user",
    });
    const executePlan = vi.fn(async () => undefined);
    await enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    );

    await expect(executeMacosLifecycleRequests({
      requestDirectory: fixture.record.lifecycleRequestDirectory!,
      installationRecordPath: fixture.machineRecordPath,
      trust: {},
      executePlan,
      effectiveUserId: 0,
    })).rejects.toThrow(/does not match the installed Device/i);

    expect(executePlan).not.toHaveBeenCalled();
    expect(await readdir(fixture.record.lifecycleRequestDirectory!)).toEqual([]);
  });

  it("reclaims a request and lifecycle plan left running by a killed helper", async () => {
    const fixture = await requestFixture();
    const executePlan = vi.fn(async () => undefined);
    await enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    );
    const requestPath = join(
      fixture.record.lifecycleRequestDirectory!,
      `${fixture.plan.operationId}.json`,
    );
    await rename(requestPath, `${requestPath}.running`);
    await rename(fixture.planPath, `${fixture.planPath}.running`);

    await expect(executeMacosLifecycleRequests({
      requestDirectory: fixture.record.lifecycleRequestDirectory!,
      installationRecordPath: fixture.machineRecordPath,
      trust: {},
      executePlan,
      effectiveUserId: 0,
    })).resolves.toBe(1);

    expect(executePlan).toHaveBeenCalledWith(
      `${fixture.planPath}.running`,
      { trust: {} },
    );
    expect(await readdir(fixture.record.lifecycleRequestDirectory!)).toEqual([]);
  });

  it("treats the exact request claimed by the lifecycle helper as queued", async () => {
    const fixture = await requestFixture();
    await enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    );
    const requestPath = join(
      fixture.record.lifecycleRequestDirectory!,
      `${fixture.plan.operationId}.json`,
    );
    await rename(requestPath, `${requestPath}.running`);

    await expect(enqueueMacosLifecycleRequest(
      fixture.record,
      fixture.plan.operationId,
      fixture.planPath,
    )).resolves.toBeUndefined();

    expect(await readdir(fixture.record.lifecycleRequestDirectory!))
      .toEqual([`${fixture.plan.operationId}.json.running`]);
  });

  it("cannot run outside the root launchd service", async () => {
    const fixture = await requestFixture();
    await expect(executeMacosLifecycleRequests({
      requestDirectory: fixture.record.lifecycleRequestDirectory!,
      installationRecordPath: fixture.machineRecordPath,
      trust: {},
      effectiveUserId: 501,
    })).rejects.toThrow(/must run as root/i);
  });
  },
);

async function requestFixture(
  override?: { installationRecordPath: "user" },
): Promise<{
  record: DeviceInstallationRecord;
  plan: DeviceUpdatePlan;
  planPath: string;
  machineRecordPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-lifecycle-request-"));
  temporaryDirectories.push(root);
  const paths = testPaths(root);
  const operationId = "upd_lifecycle-helper-test";
  const operationRoot = join(
    paths.user.data,
    "updates",
    operationId,
  );
  const planPath = join(operationRoot, "device-update.json");
  const machineRecordPath = installationRecordPath(paths, "machine");
  const record: DeviceInstallationRecord = {
    schemaVersion: 1,
    deviceId: "dvc_lifecycle",
    organizationId: "org_lifecycle",
    releaseVersion: "0.1.0",
    brokerOrigin: "https://faultline.example.test",
    deviceCryptoRoot: join(paths.user.data, "device", "platform-crypto"),
    statusPath: join(paths.user.data, "status.json"),
    paths,
    lifecycleExecutable: join(
      paths.machine.install,
      "releases",
      "0.1.0",
      "bin",
      "machine",
      "lifecycle-runner.js",
    ),
    lifecycleRequestDirectory: join(
      paths.machine.data,
      "lifecycle-requests",
    ),
    endpoints: [{
      endpointId: "mon_lifecycle",
      role: "intake",
      owningUserId: process.getuid?.() ?? 501,
      identityPath: join(paths.machine.data, "intake", "identity.json"),
      platformCryptoRoot: join(
        paths.machine.data,
        "intake",
        "platform-crypto",
      ),
      serviceStatePath: join(
        paths.machine.data,
        "intake",
        "service-state.json",
      ),
      installRoot: join(paths.machine.install, "releases", "0.1.0"),
    }],
    worktrees: [],
    updatedAt: new Date().toISOString(),
  };
  await mkdir(operationRoot, { recursive: true });
  await mkdir(join(operationRoot, "payload"), { recursive: true });
  await writeInstallationRecords(paths, record, ["machine"]);
  const plan: DeviceUpdatePlan = {
    schemaVersion: 1,
    kind: "device-update",
    operationId,
    installationRecordPath: override?.installationRecordPath === "user"
      ? installationRecordPath(paths, "user")
      : machineRecordPath,
    stagedRoot: join(operationRoot, "payload"),
    statePath: `${record.statusPath}.release.json`,
    desiredVersion: "0.1.1",
    previousVersion: record.releaseVersion,
    allowDowngrade: false,
    rolloutRing: "canary",
    updatePolicy: "drain",
    manifestSha256: "a".repeat(64),
    createdAt: new Date().toISOString(),
  };
  await writeFile(planPath, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
  return { record, plan, planPath, machineRecordPath };
}

function testPaths(root: string): FaultlinePlatformPaths {
  return {
    platform: "macos",
    supervision: {
      developerRegistrationRoot: join(root, "LaunchAgents"),
      intakeRegistrationRoot: join(root, "LaunchDaemons"),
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
      install: join(root, "machine", "install"),
      config: join(root, "machine", "config"),
      data: join(root, "machine", "data"),
      logs: join(root, "machine", "logs"),
      runtime: join(root, "machine", "runtime"),
    },
  };
}
