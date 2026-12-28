import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { applyStationExecutionLimit, planStationExecutionLimit } from "./station-limits.js";
import { BrokerStore } from "./store.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("station execution limits", () => {
  it("raises each station's limit through revisioned station policy and tells only those stations", async () => {
    const store = await temporaryStore();
    const mac = await activeStation(store, "MacBook Developer");
    const vm = await activeStation(store, "build-vm1 Developer");
    const other = await activeStation(store, "WSL Developer");
    for (const station of [mac, vm, other]) {
      await store.saveStationPolicy({
        stationId: station.id,
        displayName: station.displayName,
        maxConcurrentInvestigations: 5,
        resourceLimits: { maxExecutionMinutes: 120 },
      }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    }
    const before = await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID);

    expect(planStationExecutionLimit(before, [mac.id, vm.id], 360)).toEqual([
      { stationId: mac.id, displayName: "MacBook Developer", fromMinutes: 120, toMinutes: 360 },
      { stationId: vm.id, displayName: "build-vm1 Developer", fromMinutes: 120, toMinutes: 360 },
    ]);
    const result = await applyStationExecutionLimit(store, {
      organizationId: DEFAULT_ORGANIZATION_ID,
      stationIds: [mac.id, vm.id],
      maxExecutionMinutes: 360,
      actor: "operator:test",
      confirmRevision: before.revisionId,
    });

    const after = await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID);
    expect(result.revisionId).toBe(after.revisionId);
    const limits = Object.fromEntries(after.configuration.stations.map((station) =>
      [station.stationId, station.resourceLimits.maxExecutionMinutes]));
    expect(limits).toEqual({ [mac.id]: 360, [vm.id]: 360, [other.id]: 120 });
    expect(after.configuration.stations.find((station) => station.stationId === vm.id))
      .toMatchObject({ displayName: "build-vm1 Developer", maxConcurrentInvestigations: 5 });
    expect(result.targetAgentIds).toEqual([mac.id, vm.id].sort());
    expect(result.commandIds).toHaveLength(2);
    expect((await store.listAudits(DEFAULT_ORGANIZATION_ID))
      .filter((event) => event.action === "station-policy.save" && event.actor === "operator:test")
      .map((event) => event.targetId).sort()).toEqual([mac.id, vm.id].sort());
  });

  it("refuses a stale revision and skips stations already at the limit", async () => {
    const store = await temporaryStore();
    const station = await activeStation(store, "MacBook Developer");
    await store.saveStationPolicy({
      stationId: station.id,
      displayName: station.displayName,
      resourceLimits: { maxExecutionMinutes: 360 },
    }, "oidc:test:admin", DEFAULT_ORGANIZATION_ID);
    const current = await store.getRepositoryDesiredState(DEFAULT_ORGANIZATION_ID);
    const input = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      stationIds: [station.id],
      maxExecutionMinutes: 360,
      actor: "operator:test",
    };

    await expect(applyStationExecutionLimit(store, { ...input, confirmRevision: "rev_stale" }))
      .rejects.toThrow(/confirmation revision/);
    await expect(applyStationExecutionLimit(store, { ...input, confirmRevision: current.revisionId }))
      .resolves.toMatchObject({ revisionId: current.revisionId, changes: [], commandIds: [] });
    expect(() => planStationExecutionLimit(current, ["dev_missing"], 360))
      .toThrow(/No station policy exists for dev_missing/);
  });
});

async function temporaryStore(): Promise<BrokerStore> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-station-limits-"));
  temporaryDirectories.push(directory);
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  return store;
}

async function activeStation(store: BrokerStore, displayName: string) {
  const enrollment = await store.createEnrollmentToken({
    organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer",
    actor: "oidc:test:admin",
  });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({
    enrollmentToken: enrollment.token,
    displayName,
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [{ id: "developer.status", version: 1 }],
    supportedContractVersions: [CONTRACT_VERSION],
  });
  return (await store.setAgentStatus(
    DEFAULT_ORGANIZATION_ID,
    enrolled.id,
    "active",
    "oidc:test:admin",
  ))!;
}
