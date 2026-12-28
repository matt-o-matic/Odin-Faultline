import type {
  DeviceLifecycleDetail,
} from "@faultline/contracts";
import {
  Ban,
  Pencil,
  Plus,
  Trash2,
  Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  cancelDeviceDecommission,
  fetchDeviceLifecycle,
  renameDevice,
  type DeviceWithEndpoints,
} from "../../api.js";
import {
  formatDate,
  HealthIndicator,
  StateBadge,
} from "../../components/ui.js";
import { AssuranceMark } from "./AssuranceMark.js";
import { DecommissionDialog, ForceRemoveDialog } from "./DecommissionDialogs.js";
import { DeviceLifecycleSections } from "./DeviceLifecycleSections.js";

export function DeviceOverviewPanel({ device, onChange, onAddRole, onFlash }: {
  device: DeviceWithEndpoints;
  onChange(): Promise<void>;
  onAddRole(device: DeviceWithEndpoints): void;
  onFlash(message: string): void;
}) {
  const [editingName, setEditingName] = useState(false);
  const [friendlyName, setFriendlyName] = useState(device.friendlyName);
  const [decommissionOpen, setDecommissionOpen] = useState(false);
  const [forceRemoveOpen, setForceRemoveOpen] = useState(false);
  const [lifecycle, setLifecycle] = useState<DeviceLifecycleDetail>();
  const [lifecycleLoading, setLifecycleLoading] = useState(false);
  const [lifecycleError, setLifecycleError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    setFriendlyName(device.friendlyName);
    setEditingName(false);
    setError(undefined);
  }, [device.deviceId, device.friendlyName]);

  const refreshLifecycle = async () => {
    setLifecycleLoading(true);
    setLifecycleError(undefined);
    try {
      setLifecycle(await fetchDeviceLifecycle(device.deviceId));
    } catch (caught) {
      setLifecycleError(caught instanceof Error
        ? caught.message
        : "Device lifecycle could not be loaded");
    } finally {
      setLifecycleLoading(false);
    }
  };

  useEffect(() => {
    setLifecycle(undefined);
    void refreshLifecycle();
  }, [device.deviceId]);

  const stale = device.healthState === "stale" || device.healthState === "offline";
  const missingRole = (["developer", "intake"] as const).find((role) =>
    !device.endpoints.some((endpoint) => endpoint.role === role));
  const saveName = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await renameDevice(device.deviceId, friendlyName.trim());
      setEditingName(false);
      onFlash("Device name updated");
      await onChange();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Device name could not be updated");
    } finally {
      setBusy(false);
    }
  };
  const cancelRemoval = async () => {
    if (!device.decommissionRequestId) return;
    setBusy(true);
    setError(undefined);
    try {
      await cancelDeviceDecommission(device.decommissionRequestId);
      onFlash("Queued uninstall cancelled");
      await onChange();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Queued uninstall could not be cancelled");
    } finally {
      setBusy(false);
    }
  };
  const finishMutation = async (message: string) => {
    setDecommissionOpen(false);
    setForceRemoveOpen(false);
    onFlash(message);
    await onChange();
  };

  return (
    <>
      <div className="device-overview-layout">
        <section className="device-summary-panel">
          <div className="drawer-status">
          <StateBadge state={device.lifecycleState} />
          <HealthIndicator state={device.healthState} label="Device health" />
          <AssuranceMark device={device} showLabel />
          </div>
        {device.assuranceLevel === "reduced" && (
          <div className="callout warning assurance-warning">
            <AssuranceMark device={device} />
            <p>This Device works, but its identity is not hardware-bound. Someone who obtains its protected software key could impersonate it. Upgrade to hardware with a supported TPM or equivalent secure key provider.</p>
          </div>
        )}
        {device.identityState === "legacy_unbound" && (
          <div className="callout warning">
            <p>This migrated endpoint predates Device binding. Re-enroll it with the current installer to establish machine-bound identity.</p>
          </div>
        )}
          <div className="drawer-actions">
          {device.lifecycleState === "active"
            && device.identityState === "bound"
            && missingRole && (
            <button className="button primary" onClick={() => onAddRole(device)}>
              <Plus size={16} aria-hidden="true" />
              Add {missingRole === "developer" ? "Developer" : "Intake"}
            </button>
          )}
          {device.lifecycleState === "active" && (
            <button className="button danger" onClick={() => setDecommissionOpen(true)}>
              <Trash2 size={16} aria-hidden="true" />Uninstall
            </button>
          )}
          {device.lifecycleState === "decommission_pending" && device.decommissionRequestId && (
            <button className="button secondary" disabled={busy} onClick={() => void cancelRemoval()}>
              <Undo2 size={16} aria-hidden="true" />Cancel uninstall
            </button>
          )}
          {stale && device.lifecycleState !== "revoked" && (
            <button className="button danger" onClick={() => setForceRemoveOpen(true)}>
              <Ban size={16} aria-hidden="true" />Force remove
            </button>
          )}
          </div>
        </section>

        <section className="detail-section device-detail-section">
          <h3>Identity</h3>
          {editingName ? (
            <div className="inline-edit">
              <label>
                <span className="sr-only">Friendly name</span>
                <input value={friendlyName} maxLength={255} onChange={(event) => setFriendlyName(event.target.value)} />
              </label>
              <button className="button primary" disabled={busy || !friendlyName.trim()} onClick={() => void saveName()}>Save</button>
              <button className="button secondary" disabled={busy} onClick={() => { setFriendlyName(device.friendlyName); setEditingName(false); }}>Cancel</button>
            </div>
          ) : (
            <button className="identity-name-button" onClick={() => setEditingName(true)}>
              <span><strong>{device.friendlyName}</strong><small>Friendly name</small></span>
              <Pencil size={15} aria-hidden="true" />
            </button>
          )}
          <dl className="metadata">
            <div><dt>Hostname</dt><dd>{device.hostname}</dd></div>
            <div><dt>Platform</dt><dd>{device.platform.os} · {device.platform.architecture}</dd></div>
            <div><dt>OS version</dt><dd>{device.platform.version}</dd></div>
            <div><dt>Assurance provider</dt><dd>{humanizeProvider(device.assuranceProvider)}</dd></div>
            <div><dt>Enrolled</dt><dd>{formatDate(device.enrolledAt)}</dd></div>
            <div><dt>Last seen</dt><dd>{formatDate(device.lastSeenAt)}</dd></div>
          </dl>
        </section>

        <DeviceLifecycleSections
          device={device}
          detail={lifecycle}
          loading={lifecycleLoading}
          error={lifecycleError}
          onRefresh={() => void refreshLifecycle()}
        />
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <DecommissionDialog device={device} open={decommissionOpen} onClose={() => setDecommissionOpen(false)} onComplete={(message) => void finishMutation(message)} />
      <ForceRemoveDialog device={device} open={forceRemoveOpen} onClose={() => setForceRemoveOpen(false)} onComplete={(message) => void finishMutation(message)} />
    </>
  );
}

function humanizeProvider(provider: DeviceWithEndpoints["assuranceProvider"]): string {
  return provider.split("_").map((part) => part[0]?.toUpperCase() + part.slice(1)).join(" ");
}
