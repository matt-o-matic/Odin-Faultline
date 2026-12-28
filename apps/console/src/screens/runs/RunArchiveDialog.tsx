import { Archive, ArchiveRestore } from "lucide-react";
import { useState } from "react";
import type { RunRecord } from "../../api.js";
import { setRunArchived } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function RunArchiveDialog({
  run,
  onClose,
  onComplete,
}: {
  run?: RunRecord;
  onClose(): void;
  onComplete(archived: boolean): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!run) return null;
  const archived = !run.archivedAt;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await setRunArchived(run.id, archived);
      await onComplete(archived);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "The run archive state could not be changed.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={archived ? "Archive this run?" : "Restore this run?"}
      description={archived
        ? "The run leaves the active list, but its transcript, changes, verification, and artifacts remain available from Archived runs."
        : "The run returns to the active list with its existing history unchanged."}
      onClose={onClose}
    >
      {error && (
        <div className="callout warning" role="alert">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep current view
        </button>
        <button
          className="button primary"
          disabled={busy}
          onClick={() => void submit()}
        >
          {archived
            ? <Archive size={16} aria-hidden="true" />
            : <ArchiveRestore size={16} aria-hidden="true" />}
          {archived ? "Archive run" : "Restore run"}
        </button>
      </div>
    </Dialog>
  );
}
