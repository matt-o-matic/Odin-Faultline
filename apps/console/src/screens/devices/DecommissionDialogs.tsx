import type { DecommissionCreateRequest } from "@faultline/contracts";
import { AlertTriangle } from "lucide-react";
import { useEffect, useState } from "react";
import {
  decommissionDevice,
  forceRemoveDevice,
  type DeviceWithEndpoints,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function DecommissionDialog({ device, open, onClose, onComplete }: {
  device: DeviceWithEndpoints;
  open: boolean;
  onClose(): void;
  onComplete(message: string): void;
}) {
  const [endpointId, setEndpointId] = useState("");
  const [mode, setMode] = useState<DecommissionCreateRequest["mode"]>("drain");
  const [removeWorktrees, setRemoveWorktrees] = useState(false);
  const [removeMetadata, setRemoveMetadata] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setEndpointId("");
    setMode("drain");
    setRemoveWorktrees(false);
    setRemoveMetadata(true);
    setError(undefined);
  }, [open]);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await decommissionDevice(device.deviceId, {
        ...(endpointId ? { endpointId } : {}),
        mode,
        removeWorktrees,
        removeMetadata,
      });
      onComplete(mode === "drain" ? "Removal queued after active operations finish" : "Immediate removal queued");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Removal could not be queued");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={`Uninstall ${device.friendlyName}`}
      description="The broker will stop this Device from accepting new work, revoke its credentials, and ask the installed manager to remove the selected components."
      onClose={onClose}
    >
      <section className="detail-section">
        <h3>Removal scope</h3>
        <div className="field-grid single">
          <label>
            Component
            <select value={endpointId} onChange={(event) => setEndpointId(event.target.value)}>
              <option value="">Entire Device</option>
              {device.endpoints.map((endpoint) => (
                <option key={endpoint.endpointId} value={endpoint.endpointId}>
                  {endpoint.role === "developer" ? "Developer" : "Intake"} service
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>
      <section className="detail-section">
        <h3>Timing</h3>
        <div className="choice-stack">
          <label className="binding-choice">
            <input type="radio" name="removal-mode" checked={mode === "drain"} onChange={() => setMode("drain")} />
            <span><strong>Finish active operations</strong><small>Queue removal, reject new jobs, and uninstall when the Device becomes idle. This can be cancelled while draining.</small></span>
          </label>
          <label className="binding-choice">
            <input type="radio" name="removal-mode" checked={mode === "force"} onChange={() => setMode("force")} />
            <span><strong>Force uninstall now</strong><small>Interrupt active operations and begin cleanup immediately.</small></span>
          </label>
        </div>
      </section>
      <section className="detail-section">
        <h3>Local data</h3>
        <div className="choice-stack">
          <label className="binding-choice">
            <input type="checkbox" checked={removeWorktrees} onChange={(event) => setRemoveWorktrees(event.target.checked)} />
            <span><strong>Remove Faultline worktrees</strong><small>Off by default. Main repositories and paths Faultline does not own are never removed.</small></span>
          </label>
          <label className="binding-choice">
            <input type="checkbox" checked={removeMetadata} onChange={(event) => setRemoveMetadata(event.target.checked)} />
            <span><strong>Remove Faultline metadata</strong><small>On by default. Removes local journals, status, logs, and role data owned by this installation.</small></span>
          </label>
        </div>
      </section>
      {mode === "force" && (
        <div className="callout warning">
          <AlertTriangle size={17} aria-hidden="true" />
          <p>Immediate removal can terminate an investigation before its worktree or result has been published.</p>
        </div>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button danger" disabled={busy} onClick={() => void submit()}>
          {mode === "force" ? "Force uninstall" : "Queue uninstall"}
        </button>
      </div>
    </Dialog>
  );
}

export function ForceRemoveDialog({ device, open, onClose, onComplete }: {
  device: DeviceWithEndpoints;
  open: boolean;
  onClose(): void;
  onComplete(message: string): void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setConfirmation("");
    setError(undefined);
  }, [open]);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await forceRemoveDevice(device.deviceId);
      onComplete("Device access revoked and the stale broker record removed");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Device could not be force removed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={`Force remove ${device.friendlyName}?`}
      description="Use this only when the installed Device cannot confirm an uninstall, such as after an operating-system reinstall."
      onClose={onClose}
    >
      <div className="callout warning">
        <AlertTriangle size={17} aria-hidden="true" />
        <p>This immediately revokes every endpoint. It cannot remove binaries or data from an offline machine.</p>
      </div>
      <label className="dialog-field">
        Type <strong>{device.friendlyName}</strong> to confirm
        <input value={confirmation} autoComplete="off" onChange={(event) => setConfirmation(event.target.value)} />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button danger" disabled={busy || confirmation !== device.friendlyName} onClick={() => void submit()}>
          Force remove
        </button>
      </div>
    </Dialog>
  );
}
