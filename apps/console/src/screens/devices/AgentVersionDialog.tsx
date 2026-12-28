import type {
  AgentInventory,
  DeviceInstallerArtifact,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  saveDeviceReleaseOverride,
  type DeviceWithEndpoints,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

interface ReleaseTarget {
  key: string;
  platform: DeviceInstallerArtifact["platform"];
  architecture: DeviceInstallerArtifact["architecture"];
  releases: DeviceInstallerArtifact[];
}

export function AgentVersionDialog({
  open,
  agents,
  devices,
  releases,
  configuration,
  onClose,
  onSaved,
}: {
  open: boolean;
  agents: AgentInventory[];
  devices: DeviceWithEndpoints[];
  releases: DeviceInstallerArtifact[];
  configuration?: RepositoryDesiredState;
  onClose(): void;
  onSaved(state: RepositoryDesiredState, message: string): void;
}) {
  const targets = useMemo(() => releaseTargets(releases), [releases]);
  const initialTarget = configuredTarget(configuration, targets) ?? targets[0];
  const [targetKey, setTargetKey] = useState(initialTarget?.key ?? "");
  const target = targets.find((candidate) => candidate.key === targetKey)
    ?? targets[0];
  const override = target
    ? configuration?.configuration.deviceReleaseOverrides.find((candidate) =>
        candidate.platform === target.platform
        && candidate.architecture === target.architecture)
    : undefined;
  const latest = target?.releases[0];
  const [version, setVersion] = useState(override?.version ?? latest?.version ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open && !wasOpen.current) {
      const nextTarget = configuredTarget(configuration, targets) ?? targets[0];
      setTargetKey(nextTarget?.key ?? "");
      const nextOverride = nextTarget
        ? configuration?.configuration.deviceReleaseOverrides.find((candidate) =>
            candidate.platform === nextTarget.platform
            && candidate.architecture === nextTarget.architecture)
        : undefined;
      setVersion(nextOverride?.version ?? nextTarget?.releases[0]?.version ?? "");
      setError(undefined);
    }
    wasOpen.current = open;
  }, [configuration, open, targets]);

  const chooseTarget = (key: string) => {
    setTargetKey(key);
    const next = targets.find((candidate) => candidate.key === key);
    const nextOverride = next
      ? configuration?.configuration.deviceReleaseOverrides.find((candidate) =>
          candidate.platform === next.platform
          && candidate.architecture === next.architecture)
      : undefined;
    setVersion(nextOverride?.version ?? next?.releases[0]?.version ?? "");
    setError(undefined);
  };
  const selected = target?.releases.find((release) => release.version === version);
  const support = selected
    ? supportedEndpointCount(agents, devices, selected)
    : { supported: 0, total: 0 };
  const automatic = Boolean(latest && version === latest.version);
  const unchanged = automatic ? !override : override?.version === version;
  const save = async () => {
    if (!configuration || !target || !version) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await saveDeviceReleaseOverride({
        platform: target.platform,
        architecture: target.architecture,
        version,
      }, configuration.revisionId);
      onSaved(
        next,
        automatic
          ? `${targetLabel(target)} now follows the latest published installer`
          : `${targetLabel(target)} is pinned to ${version} until another version is published`,
      );
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "The Device version policy could not be saved");
    } finally {
      setBusy(false);
    }
  };

  return <Dialog
    open={open}
    title="Agent versions"
    description="The newest compatible published installer is automatic. Select an older published installer only when you need a temporary downgrade."
    onClose={onClose}
  >
    {target && latest ? <>
      <section className="detail-section">
        <h3>Published installer policy</h3>
        <div className="field-grid">
          <label>
            Platform and architecture
            <select
              value={target.key}
              onChange={(event) => chooseTarget(event.target.value)}
            >
              {targets.map((candidate) => <option
                key={candidate.key}
                value={candidate.key}
              >{targetLabel(candidate)}</option>)}
            </select>
          </label>
          <label>
            Desired version
            <select
              value={version}
              disabled={target.releases.length === 1}
              onChange={(event) => setVersion(event.target.value)}
            >
              {target.releases.map((release, index) => <option
                key={release.releaseId}
                value={release.version}
              >
                {release.version}{index === 0
                  ? " · automatic latest"
                  : " · downgrade override"}
              </option>)}
            </select>
          </label>
        </div>
        <dl className="metadata">
          <div><dt>Latest published</dt><dd>{latest.version}</dd></div>
          <div><dt>Current mode</dt><dd>{override ? `Downgrade to ${override.version}` : "Automatic latest"}</dd></div>
          <div><dt>Compatible endpoints</dt><dd>{support.supported} of {support.total} active</dd></div>
        </dl>
        {target.releases.length === 1 && <p className="prose">
          This is the only published installer for {targetLabel(target)}, so it remains the automatic desired version.
        </p>}
        {support.supported < support.total && <div className="callout warning"><p>
          {support.total - support.supported} active endpoint{support.total - support.supported === 1 ? "" : "s"} cannot move from their reported installed version to {version}. Their compatible automatic version will remain unchanged.
        </p></div>}
        <button
          className="button primary"
          disabled={busy || !configuration || unchanged || target.releases.length === 1}
          onClick={() => void save()}
        >
          {automatic
              ? "Use automatic latest"
              : "Save downgrade override"}
        </button>
        {override && <p className="prose">
          A newly published {targetLabel(target)} version clears this override and becomes desired automatically.
        </p>}
      </section>
    </> : <div className="callout warning"><p>
      No published Device installers are available.
    </p></div>}
    {error && <div className="callout warning"><p>{error}</p></div>}
    <div className="dialog-actions">
      <button className="button secondary" onClick={onClose}>Close</button>
    </div>
  </Dialog>;
}

function releaseTargets(
  releases: readonly DeviceInstallerArtifact[],
): ReleaseTarget[] {
  const targets = new Map<string, ReleaseTarget>();
  for (const release of releases) {
    const key = `${release.platform}/${release.architecture}`;
    const target = targets.get(key) ?? {
      key,
      platform: release.platform,
      architecture: release.architecture,
      releases: [],
    };
    target.releases.push(release);
    targets.set(key, target);
  }
  return [...targets.values()]
    .map((target) => ({
      ...target,
      releases: target.releases.sort((left, right) =>
        compareVersions(right.version, left.version)
        || Date.parse(right.builtAt) - Date.parse(left.builtAt)),
    }))
    .sort((left, right) => targetLabel(left).localeCompare(targetLabel(right)));
}

function configuredTarget(
  configuration: RepositoryDesiredState | undefined,
  targets: readonly ReleaseTarget[],
): ReleaseTarget | undefined {
  const override = configuration?.configuration.deviceReleaseOverrides[0];
  return override
    ? targets.find((target) =>
        target.platform === override.platform
        && target.architecture === override.architecture)
    : undefined;
}

function supportedEndpointCount(
  agents: readonly AgentInventory[],
  devices: readonly DeviceWithEndpoints[],
  release: DeviceInstallerArtifact,
): { supported: number; total: number } {
  const matching = agents.filter((agent) =>
    agent.status === "active"
    && agent.platform.os === release.platform
    && agent.platform.architecture === release.architecture);
  return {
    total: matching.length,
    supported: matching.filter((agent) => {
      const version = agent.deviceId
        ? devices.find((device) => device.deviceId === agent.deviceId)
          ?.currentReleaseVersion
        : agent.installedVersion;
      return Boolean(version && release.compatibleFrom.includes(version));
    }).length,
  };
}

function targetLabel(target: ReleaseTarget): string {
  const platform = target.platform === "macos"
    ? "macOS"
    : target.platform === "windows"
      ? "Windows"
      : "Linux";
  const architecture = target.architecture === "arm64" ? "ARM64" : "x64";
  return `${platform} · ${architecture}`;
}

function compareVersions(left: string, right: string): number {
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: "base",
  });
}
