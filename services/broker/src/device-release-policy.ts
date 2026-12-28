import {
  RepositoryConfigurationSchema,
  StationPolicySchema,
  type AgentInventory,
  type AgentObservedState,
  type DeviceInstallerArtifact,
  type DeviceRecord,
  type DeviceReleaseOverride,
  type DeviceReleaseOverrideRequest,
  type RepositoryConfiguration,
} from "@faultline/contracts";

type ReleaseTarget = Pick<
  DeviceInstallerArtifact,
  "platform" | "architecture"
>;

export function applyPublishedDeviceReleasePolicy(input: {
  configuration: RepositoryConfiguration;
  agents: readonly AgentInventory[];
  devices: readonly DeviceRecord[];
  observedStates: readonly AgentObservedState[];
  releases: readonly DeviceInstallerArtifact[];
}): RepositoryConfiguration {
  const canary = input.configuration.agentRelease?.phase === "canary"
    ? input.agents.find((agent) =>
        agent.id === input.configuration.agentRelease?.canaryAgentId)
    : undefined;
  const canaryCurrentVersion = canary
    ? installedVersion(canary, input.devices, input.observedStates)
    : undefined;
  if (input.configuration.agentRelease?.phase === "canary"
    && (!canaryCurrentVersion
      || compareDeviceReleaseVersions(
        input.configuration.agentRelease.version,
        canaryCurrentVersion,
      ) > 0)) {
    return input.configuration;
  }
  const overrides = activeOverrides(
    input.releases,
    input.configuration.deviceReleaseOverrides,
  );
  const stations = [...input.configuration.stations];
  for (const agent of input.agents) {
    if (agent.status !== "active") continue;
    const currentVersion = installedVersion(agent, input.devices, input.observedStates);
    if (!currentVersion) continue;
    const selection = desiredRelease(
      input.releases,
      overrides,
      agent.platform,
      currentVersion,
    );
    if (!selection) continue;
    const existingIndex = stations.findIndex(
      (station) => station.stationId === agent.id,
    );
    const prior = existingIndex >= 0 ? stations[existingIndex] : undefined;
    if (prior?.rolloutRing === "canary"
      || (prior?.requestedVersion
        && !sameDeviceReleaseVersion(prior.requestedVersion, currentVersion))) {
      continue;
    }
    const station = StationPolicySchema.parse({
      ...prior,
      stationId: agent.id,
      displayName: prior?.displayName ?? agent.displayName,
      sourceFolders: prior?.sourceFolders ?? [],
      maxConcurrentInvestigations: prior?.maxConcurrentInvestigations ?? 1,
      requestedVersion: selection.release.version,
      allowDowngrade: selection.override
        && compareDeviceReleaseVersions(selection.release.version, currentVersion) < 0,
      updatePolicy: prior?.updatePolicy ?? "drain",
      rolloutRing: prior?.rolloutRing ?? "stable",
    });
    if (existingIndex >= 0) stations[existingIndex] = station;
    else stations.push(station);
  }
  const {
    agentRelease: _agentRelease,
    ...configurationWithoutLegacyRollout
  } = input.configuration;
  return RepositoryConfigurationSchema.parse({
    ...configurationWithoutLegacyRollout,
    stations,
    deviceReleaseOverrides: overrides,
  });
}

export function requestedDeviceReleaseOverride(
  releases: readonly DeviceInstallerArtifact[],
  request: DeviceReleaseOverrideRequest,
): DeviceReleaseOverride | undefined {
  const matching = releasesForTarget(releases, request);
  const latest = automaticReleasesForTarget(releases, request)[0];
  if (!latest) {
    throw new Error(
      `No published ${request.platform}/${request.architecture} installers are available.`,
    );
  }
  const selected = matching.find((release) =>
    sameDeviceReleaseVersion(release.version, request.version));
  if (!selected) {
    throw new Error(
      `Version ${request.version} is not a published ${request.platform}/${request.architecture} installer.`,
    );
  }
  const comparison = compareDeviceReleaseVersions(selected.version, latest.version);
  if (comparison === 0) return undefined;
  if (comparison > 0) {
    throw new Error("A Device release override may only select an older published version.");
  }
  return {
    platform: request.platform,
    architecture: request.architecture,
    version: selected.version,
    automaticVersion: latest.version,
  };
}

export function agentsWithoutEligibleDeviceRelease(input: {
  agents: readonly AgentInventory[];
  devices: readonly DeviceRecord[];
  observedStates: readonly AgentObservedState[];
  releases: readonly DeviceInstallerArtifact[];
  overrides: readonly DeviceReleaseOverride[];
}): AgentInventory[] {
  const overrides = activeOverrides(input.releases, input.overrides);
  return input.agents.filter((agent) => {
    if (agent.status !== "active") return false;
    const currentVersion = installedVersion(
      agent,
      input.devices,
      input.observedStates,
    );
    return Boolean(currentVersion)
      && !desiredRelease(
        input.releases,
        overrides,
        agent.platform,
        currentVersion!,
      );
  });
}

export function releasesForTarget(
  releases: readonly DeviceInstallerArtifact[],
  target: ReleaseTarget,
): DeviceInstallerArtifact[] {
  return releases
    .filter((release) =>
      release.platform === target.platform
      && release.architecture === target.architecture)
    .sort((left, right) =>
      compareDeviceReleaseVersions(right.version, left.version)
      || Date.parse(right.builtAt) - Date.parse(left.builtAt));
}

function automaticReleasesForTarget(
  releases: readonly DeviceInstallerArtifact[],
  target: ReleaseTarget,
): DeviceInstallerArtifact[] {
  return releasesForTarget(releases, target).filter((release) =>
    parseVersion(release.version)?.prerelease.length === 0);
}

export function compareDeviceReleaseVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) {
    return left.localeCompare(right, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  }
  for (let index = 0; index < Math.max(a.numbers.length, b.numbers.length); index += 1) {
    const difference = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0);
    if (difference) return difference < 0 ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x.localeCompare(y);
  }
  return 0;
}

function activeOverrides(
  releases: readonly DeviceInstallerArtifact[],
  overrides: readonly DeviceReleaseOverride[],
): DeviceReleaseOverride[] {
  return overrides.filter((override) => {
    const matching = releasesForTarget(releases, override);
    const automatic = automaticReleasesForTarget(releases, override);
    const latest = automatic[0];
    const selected = matching.find((release) =>
      sameDeviceReleaseVersion(release.version, override.version));
    return Boolean(
      latest
      && selected
      && sameDeviceReleaseVersion(latest.version, override.automaticVersion)
      && compareDeviceReleaseVersions(selected.version, latest.version) < 0,
    );
  });
}

function desiredRelease(
  releases: readonly DeviceInstallerArtifact[],
  overrides: readonly DeviceReleaseOverride[],
  target: AgentInventory["platform"],
  currentVersion: string,
): { release: DeviceInstallerArtifact; override: boolean } | undefined {
  const matching = releasesForTarget(releases, {
    platform: target.os,
    architecture: target.architecture as "x64" | "arm64",
  });
  const automatic = automaticReleasesForTarget(releases, {
    platform: target.os,
    architecture: target.architecture as "x64" | "arm64",
  }).find((release) => compatibleWith(release, currentVersion));
  const override = overrides.find((candidate) =>
    candidate.platform === target.os
    && candidate.architecture === target.architecture);
  if (!override) return automatic
    ? { release: automatic, override: false }
    : undefined;
  const selected = matching.find((release) =>
    sameDeviceReleaseVersion(release.version, override.version));
  return selected
    ? { release: selected, override: true }
    : automatic
      ? { release: automatic, override: false }
      : undefined;
}

function compatibleWith(
  release: DeviceInstallerArtifact,
  currentVersion: string,
): boolean {
  return release.compatibleFrom.some((version) =>
    sameDeviceReleaseVersion(version, currentVersion));
}

function sameDeviceReleaseVersion(left: string, right: string): boolean {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return left.trim() === right.trim();
  return compareDeviceReleaseVersions(left, right) === 0;
}

function installedVersion(
  agent: AgentInventory,
  devices: readonly DeviceRecord[],
  observedStates: readonly AgentObservedState[],
): string | undefined {
  const device = agent.deviceId
    ? devices.find((candidate) =>
        candidate.deviceId === agent.deviceId
        && candidate.organizationId === agent.organizationId)
    : undefined;
  const observed = observedStates.find((candidate) =>
    candidate.agentId === agent.id
    && candidate.organizationId === agent.organizationId);
  return device?.currentReleaseVersion
    ?? observed?.deviceUpdate?.currentVersion
    ?? observed?.update?.currentVersion
    ?? agent.installedVersion;
}

function parseVersion(value: string): {
  numbers: number[];
  prerelease: string[];
} | undefined {
  const normalized = value.trim().replace(/^v/i, "").split("+", 1)[0]!;
  const [core, prerelease] = normalized.split("-", 2);
  const numbers = core!
    .split(".")
    .map((part) => /^\d+$/.test(part) ? Number(part) : undefined);
  if (numbers.some((part) => part === undefined)) return undefined;
  return {
    numbers: numbers as number[],
    prerelease: prerelease?.split(".") ?? [],
  };
}
