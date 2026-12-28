import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStatusRepository } from "@faultline/local-manager";
import { hardwareUpgradeFixture } from "./device-hardware-upgrade.fixture.js";
import { readDeviceHardwareUpgradeStatus, upgradeDeviceHardware } from "./device-hardware-upgrade.js";
import { adoptHardwareRecord, readHardwareJournal } from "./device-hardware-upgrade-state.js";
import { readInstallationRecord } from "./installation-record.js";

const fixtures: Array<Awaited<ReturnType<typeof hardwareUpgradeFixture>>> = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function fixture(roles?: Parameters<typeof hardwareUpgradeFixture>[0]) {
  const value = await hardwareUpgradeFixture(roles);
  fixtures.push(value);
  return value;
}

describe.skipIf(process.platform !== "darwin")("Device hardware upgrade orchestration", () => {
  it("adopts both installation records and status only after confirmation while preserving endpoint identities", async () => {
    const f = await fixture();
    f.hub.endpointState = "succeeded";
    const identities = await Promise.all(f.record.endpoints.map((endpoint) => readFile(endpoint.identityPath, "utf8")));

    const progress = await upgradeDeviceHardware(f.options);

    expect(progress).toMatchObject({ phase: "complete", binding: "hardware", needsElevation: false });
    expect(f.stats).toEqual({ created: 1, deleted: [] });
    expect(f.executeStaged).toHaveBeenCalledOnce();
    for (const recordPath of [f.recordPath, f.machineRecordPath]) {
      expect(await readInstallationRecord(recordPath)).toMatchObject({
        deviceId: f.record.deviceId, installationOwnershipId: f.record.installationOwnershipId,
        endpoints: f.record.endpoints, bindingKeyId: f.hub.receipt!.newKeyId,
        assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true, attested: false },
      });
    }
    expect(await new LocalStatusRepository(f.record.statusPath).read()).toMatchObject({
      deviceId: f.record.deviceId, assuranceLevel: "hardware_bound", assuranceProvider: "macos_secure_enclave",
    });
    expect(await Promise.all(f.record.endpoints.map((endpoint) => readFile(endpoint.identityPath, "utf8")))).toEqual(identities);
    await expect(f.provider.sign(f.record.bindingKeyId!, "Old continuity key remains available")).resolves.toMatchObject({ algorithm: "ES256" });
  });

  it("resumes an accepted request whose response was lost with the same persisted key and fresh proofs", async () => {
    const f = await fixture();
    f.hub.loseNextResponse = true;
    const first = await upgradeDeviceHardware(f.options);
    expect(first).toMatchObject({ phase: "failed", binding: "pending" });
    expect(first.detail).not.toContain("Synthetic response lost");
    const persisted = await readHardwareJournal(f.record);
    expect(persisted?.receipt).toBeUndefined();
    expect(persisted?.newKeyId).toBe(f.hub.receipt!.newKeyId);
    expect((await readInstallationRecord(f.recordPath)).bindingKeyId).toBe(f.record.bindingKeyId);
    const submissions = f.hub.submissions.length;
    await expect(readDeviceHardwareUpgradeStatus(f.recordPath)).resolves.toEqual(first);
    expect(f.hub.submissions).toHaveLength(submissions);

    const resumed = await upgradeDeviceHardware({ ...f.options, trust: { ...f.trust } });

    expect(resumed).toMatchObject({ operationId: first.operationId, phase: "waiting-endpoints", binding: "hardware" });
    expect(f.stats.created).toBe(1);
    expect(f.hub.submissions).toHaveLength(2);
    expect(f.hub.submissions[1]).toMatchObject({ operationId: first.operationId, newKeyId: persisted!.newKeyId, retryFailed: true });
    expect(f.hub.submissions[1]!.nonce).not.toBe(f.hub.submissions[0]!.nonce);
    expect(f.hub.submissions[1]!.expectedBindingKey).toEqual(f.hub.submissions[0]!.expectedBindingKey);
  });

  it("refreshes endpoint completion without creating keys, resubmitting work, elevating, or changing installation records", async () => {
    const f = await fixture();
    expect(await readDeviceHardwareUpgradeStatus(f.recordPath, f.options)).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.stats.created).toBe(0);
    await upgradeDeviceHardware(f.options);
    const files = [f.recordPath, f.machineRecordPath, f.record.statusPath];
    const before = await Promise.all(files.map((path) => readFile(path, "utf8")));
    const submissions = f.hub.submissions.length;
    f.hub.endpointState = "succeeded";

    await expect(readDeviceHardwareUpgradeStatus(f.recordPath, f.options)).resolves.toMatchObject({ phase: "complete", binding: "hardware" });

    expect(f.hub.submissions).toHaveLength(submissions);
    expect(f.stats.created).toBe(1);
    expect(f.executeStaged).toHaveBeenCalledOnce();
    expect(await Promise.all(files.map((path) => readFile(path, "utf8")))).toEqual(before);
  });

  it("resumes a failure after the user record was saved without creating another key", async () => {
    const f = await fixture();
    const writeThenFail = vi.fn(async (...args: Parameters<typeof adoptHardwareRecord>) => {
      await adoptHardwareRecord(...args);
      throw new Error("Synthetic interrupted user-record write");
    });
    const first = await upgradeDeviceHardware({ ...f.options, writeRecord: writeThenFail });
    expect(first).toMatchObject({ phase: "failed", binding: "pending", needsElevation: true });
    expect((await readInstallationRecord(f.recordPath)).bindingKeyId).toBe(f.hub.receipt!.newKeyId);
    expect((await readInstallationRecord(f.machineRecordPath)).bindingKeyId).toBe(f.record.bindingKeyId);
    expect((await new LocalStatusRepository(f.record.statusPath).read())?.assuranceLevel).toBe("reduced");
    f.hub.endpointState = "succeeded";

    await expect(upgradeDeviceHardware({ ...f.options, trust: { ...f.trust } })).resolves.toMatchObject({ phase: "complete", operationId: first.operationId });
    expect(f.stats.created).toBe(1);
    expect(f.executeStaged).toHaveBeenCalledOnce();
  });

  it("serializes a delayed status refresh before resume so old progress cannot overwrite completion", async () => {
    const f = await fixture(["developer"]);
    await upgradeDeviceHardware(f.options);
    const fetchFixture = f.request.getMockImplementation()!;
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((done) => { release = done; });
    const started = new Promise<void>((done) => { entered = done; });
    f.request.mockImplementationOnce(async (...args) => {
      const response = await fetchFixture(...args);
      entered();
      await paused;
      return response;
    });
    const refresh = readDeviceHardwareUpgradeStatus(f.recordPath, f.options);
    await started;
    f.hub.endpointState = "succeeded";
    const resume = upgradeDeviceHardware(f.options);
    try {
      await new Promise((done) => setTimeout(done, 25));
      expect(f.hub.submissions).toHaveLength(1);
    } finally { release(); }
    await expect(refresh).resolves.toMatchObject({ phase: "waiting-endpoints" });
    await expect(resume).resolves.toMatchObject({ phase: "complete" });
    await expect(readDeviceHardwareUpgradeStatus(f.recordPath)).resolves.toMatchObject({ phase: "complete" });
    expect(f.stats.created).toBe(1);
  });

  it("keeps failed endpoint work visible until an explicit resume requests a retry", async () => {
    const f = await fixture();
    f.hub.endpointState = "failed";
    const first = await upgradeDeviceHardware(f.options);
    expect(first).toMatchObject({ phase: "failed", binding: "hardware" });
    expect(first.endpoints.every((endpoint) => endpoint.state === "failed")).toBe(true);
    await expect(readDeviceHardwareUpgradeStatus(f.recordPath, f.options)).resolves.toMatchObject({ phase: "failed" });
    expect(f.hub.submissions).toHaveLength(1);
    f.hub.endpointState = "pending";

    await expect(upgradeDeviceHardware(f.options)).resolves.toMatchObject({ phase: "waiting-endpoints", operationId: first.operationId });

    expect(f.hub.submissions[1]).toMatchObject({ retryFailed: true, newKeyId: f.hub.submissions[0]!.newKeyId });
    expect(f.executeStaged).toHaveBeenCalledOnce();
    expect(f.stats.created).toBe(1);
  });

  it("returns safe typed Hub failures and retains the same key for recovery", async () => {
    const f = await fixture(["developer"]);
    f.hub.rejection = "endpoints_need_update";
    const first = await upgradeDeviceHardware(f.options);
    expect(first).toMatchObject({ phase: "failed", binding: "pending" });
    expect(first.detail).toMatch(/Update all installed Device endpoints/);
    expect(first.detail).not.toContain("untrusted raw diagnostic");
    expect((await readInstallationRecord(f.recordPath)).bindingKeyId).toBe(f.record.bindingKeyId);
    f.hub.rejection = undefined;
    f.hub.endpointState = "succeeded";

    await expect(upgradeDeviceHardware(f.options)).resolves.toMatchObject({ phase: "complete", operationId: first.operationId, needsElevation: false });
    expect(f.stats.created).toBe(1);
    expect(f.executeStaged).not.toHaveBeenCalled();
  });
});
