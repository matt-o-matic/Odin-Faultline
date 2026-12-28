import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, lstat, mkdir, readFile, rename, symlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { hardwareUpgradeFixture } from "./device-hardware-upgrade.fixture.js";
import { executeDeviceHardwareUpgradePlan, verifiedHardwareInvocation, type DeviceHardwareRecordPlan } from "./device-hardware-upgrade-execution.js";
import { upgradeDeviceHardware } from "./device-hardware-upgrade.js";
import { adoptHardwareRecord, hardwareUpgradeAcknowledgmentPath, writeHardwareJson } from "./device-hardware-upgrade-state.js";
import { readInstallationRecord, writeInstallationRecords } from "./installation-record.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });
async function stagedFixture() {
  const fixture = await hardwareUpgradeFixture();
  cleanups.push(fixture.cleanup);
  let planPath = "";
  const result = await upgradeDeviceHardware({ ...fixture.options, executeStaged: async (staged) => {
    planPath = staged.planPath;
    throw new Error("Synthetic operator postponed elevation");
  } });
  expect(result.phase).toBe("failed");
  expect(planPath).not.toBe("");
  const plan = JSON.parse(await readFile(planPath, "utf8")) as DeviceHardwareRecordPlan;
  return { ...fixture, planPath, plan, executionOptions: {
    trust: fixture.trust, request: fixture.request, machineInstallationRecordPath: fixture.machineRecordPath,
    machineOwnerId: process.geteuid!(), effectiveUserId: 0,
  } };
}

describe.skipIf(process.platform !== "darwin")("privileged hardware installation record synchronization", () => {
  it("updates only the trusted machine record after a signed read-only Hub confirmation", async () => {
    const fixture = await stagedFixture();
    const beforeUser = await readFile(fixture.recordPath, "utf8");
    const beforeIdentity = await Promise.all(fixture.record.endpoints.map((endpoint) => readFile(endpoint.identityPath, "utf8")));
    const submissions = fixture.hub.submissions.length;
    await executeDeviceHardwareUpgradePlan(fixture.planPath, fixture.executionOptions);
    const machine = await readInstallationRecord(fixture.machineRecordPath);
    expect(machine.deviceId).toBe(fixture.record.deviceId);
    expect(machine.endpoints).toEqual(fixture.record.endpoints);
    expect(machine.bindingKeyId).toBe(fixture.plan.upgradeRequest.newKeyId);
    expect(machine.assuranceEvidence?.provider).toBe("macos_secure_enclave");
    expect(await readFile(fixture.recordPath, "utf8")).toBe(beforeUser);
    expect(await Promise.all(fixture.record.endpoints.map((endpoint) => readFile(endpoint.identityPath, "utf8")))).toEqual(beforeIdentity);
    expect(fixture.hub.submissions).toHaveLength(submissions);
    expect(fixture.hub.statuses).toHaveLength(1);
    const acknowledgement = hardwareUpgradeAcknowledgmentPath(fixture.record, fixture.plan.operationId);
    expect(acknowledgement.startsWith(fixture.record.paths.machine.config)).toBe(true);
    expect((await lstat(acknowledgement)).mode & 0o777).toBe(0o644);
    expect((await lstat(dirname(acknowledgement))).mode & 0o777).toBe(0o755);
  });

  it.each(["privilege", "owner", "digest", "signature"] as const)("rejects an invalid %s before writing the machine record", async (failure) => {
    const fixture = await stagedFixture();
    const before = await readFile(fixture.machineRecordPath, "utf8");
    const options = { ...fixture.executionOptions };
    if (failure === "privilege") options.effectiveUserId = process.geteuid!();
    if (failure === "owner") options.machineOwnerId = 0;
    if (failure === "digest") {
      fixture.plan.installationSha256 = "0".repeat(64);
      await writeHardwareJson(fixture.planPath, fixture.plan);
    }
    if (failure === "signature") {
      fixture.plan.upgradeRequest.newBindingKey.publicJwk.x = "A".repeat(43);
      await writeHardwareJson(fixture.planPath, fixture.plan);
    }
    await expect(executeDeviceHardwareUpgradePlan(fixture.planPath, options)).rejects.toThrow();
    expect(await readFile(fixture.machineRecordPath, "utf8")).toBe(before);
    expect(fixture.hub.statuses).toHaveLength(0);
  });

  it("rejects a mutable installed helper path before requesting elevation", async () => {
    const fixture = await hardwareUpgradeFixture();
    cleanups.push(fixture.cleanup);
    await chmod(dirname(fixture.record.lifecycleExecutable), 0o777);
    const execute = vi.fn();
    const result = await upgradeDeviceHardware({ ...fixture.options, executeStaged: execute });
    expect(result.phase).toBe("failed");
    expect(execute).not.toHaveBeenCalled();
    await expect(verifiedHardwareInvocation(fixture.record, fixture.manifest, process.geteuid!())).rejects.toThrow("administrator ownership");
  });

  it("never writes a privileged acknowledgment through an attacker-controlled symlink", async () => {
    const fixture = await stagedFixture();
    const target = resolve(fixture.root, "redirected-acknowledgment");
    await mkdir(target);
    await symlink(target, resolve(fixture.record.paths.machine.config, "hardware-upgrades"));
    await expect(executeDeviceHardwareUpgradePlan(fixture.planPath, fixture.executionOptions)).rejects.toThrow("symbolic links");
    await expect(lstat(resolve(target, `${fixture.plan.operationId}.json`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not write back into the user operation directory after reading its signed plan", async () => {
    const fixture = await stagedFixture();
    const root = dirname(fixture.planPath);
    const moved = `${root}.moved`;
    const target = resolve(fixture.root, "attacker-target");
    await mkdir(target);
    const request: typeof fetch = async (url, init) => {
      await rename(root, moved);
      await symlink(target, root);
      return fixture.request(url, init);
    };
    await executeDeviceHardwareUpgradePlan(fixture.planPath, { ...fixture.executionOptions, request });
    await expect(lstat(resolve(target, "machine-record-updated.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readInstallationRecord(fixture.machineRecordPath)).bindingKeyId).toBe(fixture.plan.upgradeRequest.newKeyId);
  });

  it("preserves a package update that completes during Hub confirmation", async () => {
    const fixture = await stagedFixture();
    const next = { ...fixture.record, releaseVersion: "0.3.0", lifecycleExecutable: fixture.record.lifecycleExecutable.replace("0.2.0", "0.3.0"),
      endpoints: fixture.record.endpoints.map((endpoint) => ({ ...endpoint, installRoot: endpoint.installRoot.replace("0.2.0", "0.3.0") })) };
    const request: typeof fetch = async (url, init) => {
      await writeInstallationRecords(next.paths, next, ["machine"]);
      return fixture.request(url, init);
    };
    await executeDeviceHardwareUpgradePlan(fixture.planPath, { ...fixture.executionOptions, request });
    const current = await readInstallationRecord(fixture.machineRecordPath);
    expect(current.releaseVersion).toBe("0.3.0");
    expect(current.endpoints).toEqual(next.endpoints);
    expect(current.bindingKeyId).toBe(fixture.plan.upgradeRequest.newKeyId);
  });

  it("resumes after a machine record write succeeds but its acknowledgment was interrupted", async () => {
    const fixture = await stagedFixture();
    await expect(executeDeviceHardwareUpgradePlan(fixture.planPath, { ...fixture.executionOptions, writeRecord: async (...args) => {
      await adoptHardwareRecord(...args);
      throw new Error("Synthetic interruption after machine record commit");
    } })).rejects.toThrow("Synthetic interruption");
    const first = await readInstallationRecord(fixture.machineRecordPath);
    await expect(lstat(hardwareUpgradeAcknowledgmentPath(fixture.record, fixture.plan.operationId))).rejects.toMatchObject({ code: "ENOENT" });
    await executeDeviceHardwareUpgradePlan(fixture.planPath, fixture.executionOptions);
    const second = await readInstallationRecord(fixture.machineRecordPath);
    expect(second.bindingKeyId).toBe(first.bindingKeyId);
    expect(second.endpoints).toEqual(first.endpoints);
    expect(fixture.stats.created).toBe(1);
  });
});
