import {
  RepositoryConfigurationSchema,
  type AgentInventory,
  type DeviceInstallerArtifact,
  type DeviceRecord,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import {
  applyPublishedDeviceReleasePolicy,
  releasesForTarget,
  requestedDeviceReleaseOverride,
} from "./device-release-policy.js";

describe("published Device release policy", () => {
  it("automatically selects the newest compatible installer for every matching active endpoint", () => {
    const releases = [
      release("0.1.33", ["0.1.0", "0.1.32", "0.1.33"]),
      release("0.1.32", ["0.1.0", "0.1.32"]),
    ];
    const configuration = applyPublishedDeviceReleasePolicy({
      configuration: RepositoryConfigurationSchema.parse({}),
      agents: [
        agent("dev_one", "dvc_one"),
        agent("mon_one", "dvc_one", "monitor"),
        agent("dev_windows", "dvc_windows", "developer", "windows"),
      ],
      devices: [
        device("dvc_one", "0.1.0"),
        device("dvc_windows", "0.1.0", "windows"),
      ],
      observedStates: [],
      releases,
    });

    expect(configuration.stations.map((station) => ({
      id: station.stationId,
      version: station.requestedVersion,
    }))).toEqual([
      { id: "dev_one", version: "0.1.33" },
      { id: "mon_one", version: "0.1.33" },
    ]);
    expect(configuration.agentRelease).toBeUndefined();
  });

  it("is unchanged after the policy is persisted as JSON", () => {
    const input = {
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.0")],
      observedStates: [],
      releases: [release("0.1.33", ["0.1.0", "0.1.33"])],
    };
    const first = applyPublishedDeviceReleasePolicy({
      configuration: RepositoryConfigurationSchema.parse({}),
      ...input,
    });
    const persisted = RepositoryConfigurationSchema.parse(
      JSON.parse(JSON.stringify(first)),
    );
    const second = applyPublishedDeviceReleasePolicy({
      configuration: persisted,
      ...input,
    });

    expect(second).toStrictEqual(persisted);
  });

  it("retires legacy rollout metadata without overwriting an operator canary", () => {
    const configured = RepositoryConfigurationSchema.parse({
      stations: [{
        stationId: "dev_one",
        displayName: "Canary",
        sourceFolders: [],
        maxConcurrentInvestigations: 1,
        requestedVersion: "0.1.61",
        minimumVersion: "0.1.27",
        updatePolicy: "drain",
        rolloutRing: "canary",
      }],
      agentRelease: {
        version: "0.1.61",
        minimumVersion: "0.1.27",
        updatePolicy: "drain",
        canaryAgentId: "dev_one",
        phase: "canary",
        startedAt: new Date().toISOString(),
      },
    });

    const reconciled = applyPublishedDeviceReleasePolicy({
      configuration: configured,
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.69")],
      observedStates: [],
      releases: [release("0.1.70", ["0.1.69", "0.1.70"])],
    });

    expect(reconciled.agentRelease).toBeUndefined();
    expect(reconciled.stations[0]).toMatchObject({
      requestedVersion: "0.1.61",
      minimumVersion: "0.1.27",
      updatePolicy: "drain",
      rolloutRing: "canary",
    });
  });

  it("preserves a private canary that is newer than the selected Device", () => {
    const configured = RepositoryConfigurationSchema.parse({
      stations: [{
        stationId: "dev_one",
        displayName: "Canary",
        sourceFolders: [],
        maxConcurrentInvestigations: 1,
        requestedVersion: "0.1.70",
        minimumVersion: "0.1.69",
        updatePolicy: "drain",
        rolloutRing: "canary",
      }],
      agentRelease: {
        version: "0.1.70",
        minimumVersion: "0.1.69",
        updatePolicy: "drain",
        canaryAgentId: "dev_one",
        phase: "canary",
        startedAt: new Date().toISOString(),
      },
    });

    const reconciled = applyPublishedDeviceReleasePolicy({
      configuration: configured,
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.69")],
      observedStates: [],
      releases: [release("0.1.69", ["0.1.68", "0.1.69"])],
    });

    expect(reconciled).toStrictEqual(configured);
  });

  it("uses a compatible downgrade override and expires it when a newer installer is published", () => {
    const original = [
      release("0.1.33", ["0.1.0", "0.1.33"]),
      release("0.1.32", ["0.1.0", "0.1.32"]),
    ];
    const configured = RepositoryConfigurationSchema.parse({
      deviceReleaseOverrides: [{
        platform: "macos",
        architecture: "arm64",
        version: "0.1.32",
        automaticVersion: "0.1.33",
      }],
    });
    const downgraded = applyPublishedDeviceReleasePolicy({
      configuration: configured,
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.0")],
      observedStates: [],
      releases: original,
    });
    expect(downgraded.stations[0]?.requestedVersion).toBe("0.1.32");
    expect(downgraded.deviceReleaseOverrides).toHaveLength(1);

    const published = applyPublishedDeviceReleasePolicy({
      configuration: downgraded,
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.32")],
      observedStates: [],
      releases: [
        release("0.1.34", ["0.1.0", "0.1.32", "0.1.33", "0.1.34"]),
        ...original,
      ],
    });
    expect(published.stations[0]?.requestedVersion).toBe("0.1.34");
    expect(published.deviceReleaseOverrides).toEqual([]);
  });

  it("allows an explicit published downgrade without forward compatibleFrom", () => {
    const configuration = applyPublishedDeviceReleasePolicy({
      configuration: RepositoryConfigurationSchema.parse({
        deviceReleaseOverrides: [{
          platform: "macos",
          architecture: "arm64",
          version: "0.1.32",
          automaticVersion: "0.1.33",
        }],
      }),
      agents: [agent("dev_one", "dvc_one")],
      devices: [device("dvc_one", "0.1.33")],
      observedStates: [],
      releases: [
        release("0.1.33", ["0.1.33"]),
        release("0.1.32", ["0.1.0", "0.1.32"]),
      ],
    });

    expect(configuration.stations[0]).toMatchObject({
      requestedVersion: "0.1.32",
      allowDowngrade: true,
    });
  });

  it("accepts only published older versions as overrides", () => {
    const releases = [
      release("0.1.33", ["0.1.0", "0.1.33"]),
      release("0.1.9", ["0.1.0", "0.1.9"]),
    ];
    expect(releasesForTarget(releases, {
      platform: "macos",
      architecture: "arm64",
    }).map((item) => item.version)).toEqual(["0.1.33", "0.1.9"]);
    expect(requestedDeviceReleaseOverride(releases, {
      platform: "macos",
      architecture: "arm64",
      version: "0.1.9",
    })).toEqual({
      platform: "macos",
      architecture: "arm64",
      version: "0.1.9",
      automaticVersion: "0.1.33",
    });
    expect(requestedDeviceReleaseOverride(releases, {
      platform: "macos",
      architecture: "arm64",
      version: "0.1.33",
    })).toBeUndefined();
    expect(() => requestedDeviceReleaseOverride(releases, {
      platform: "macos",
      architecture: "arm64",
      version: "0.1.31",
    })).toThrow(/not a published/i);
  });
});

function release(
  version: string,
  compatibleFrom: string[],
): DeviceInstallerArtifact {
  return {
    schemaVersion: 1,
    releaseId: `drel_${version}`,
    version,
    platform: "macos",
    architecture: "arm64",
    manifestSha256: "a".repeat(64),
    compatibleFrom,
    filename: `faultline-macos-arm64-${version}.pkg`,
    size: 1,
    sha256: "b".repeat(64),
    signingKeyId: "test",
    downloadPath: `/releases/device/macos/arm64/${version}/faultline.pkg`,
    updateFilename: `faultline-update-macos-arm64-${version}.tgz`,
    updateSize: 1,
    updateSha256: "c".repeat(64),
    updateSigningKeyId: "test",
    updateDownloadPath: `/releases/device-update/macos/arm64/${version}/faultline.tgz`,
    builtAt: "2026-07-28T12:00:00.000Z",
  };
}

function agent(
  id: string,
  deviceId: string,
  type: "developer" | "monitor" = "developer",
  os: "windows" | "linux" | "macos" = "macos",
): AgentInventory {
  return {
    id,
    deviceId,
    organizationId: "org_test",
    type,
    displayName: id,
    platform: { os, architecture: os === "macos" ? "arm64" : "x64", version: "test" },
    capabilities: [],
    supportedContractVersions: [1],
    status: "active",
    enrolledAt: "2026-07-28T12:00:00.000Z",
  };
}

function device(
  deviceId: string,
  currentReleaseVersion: string,
  os: "windows" | "linux" | "macos" = "macos",
): DeviceRecord {
  return {
    deviceId,
    organizationId: "org_test",
    platform: {
      os,
      architecture: os === "macos" ? "arm64" : "x64",
      version: "test",
    },
    currentReleaseVersion,
  } as DeviceRecord;
}
