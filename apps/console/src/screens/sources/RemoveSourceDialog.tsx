import type {
  MonitorSourceDefinition,
  RepositoryDesiredState,
} from "@faultline/contracts";
import { useState } from "react";
import { removeMonitorSource } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function RemoveSourceDialog({
  source,
  expectedRevisionId,
  onClose,
  onRemoved,
}: {
  source?: MonitorSourceDefinition;
  expectedRevisionId?: string;
  onClose(): void;
  onRemoved(state: RepositoryDesiredState): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!source) return null;
  const remove = async () => {
    if (!expectedRevisionId) return;
    setBusy(true);
    setError(undefined);
    try {
      onRemoved(await removeMonitorSource(source.id, expectedRevisionId));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Source could not be removed",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      title="Remove telemetry source?"
      description={`${source.label} will stop on its target Intake agents when the next desired-state revision is applied.`}
      onClose={onClose}
    >
      <div className="callout warning">
        <p>
          Historical incidents and events remain available according to tenant
          retention policy.
        </p>
      </div>
      {error && (
        <div className="callout warning">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Keep source
        </button>
        <button
          className="button danger"
          disabled={busy || !expectedRevisionId}
          onClick={() => void remove()}
        >
          Remove source
        </button>
      </div>
    </Dialog>
  );
}
