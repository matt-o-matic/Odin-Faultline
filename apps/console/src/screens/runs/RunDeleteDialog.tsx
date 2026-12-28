import { Trash2 } from "lucide-react";
import { useState } from "react";
import type { RunRecord } from "../../api.js";
import { deleteRun } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function RunDeleteDialog({
  run,
  onClose,
  onComplete,
}: {
  run?: RunRecord;
  onClose(): void;
  onComplete(artifactsQueued: number): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  if (!run) return null;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await deleteRun(run.id);
      await onComplete(result.artifactsQueued);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "The archived run could not be deleted.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title="Permanently delete this run?"
      description="This removes the archived run and its approval records. Stored run artifacts are queued for permanent deletion. The incident and audit history remain."
      onClose={onClose}
    >
      {error && (
        <div className="callout warning" role="alert">
          <p>{error}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" onClick={onClose}>
          Keep archived run
        </button>
        <button
          className="button danger"
          disabled={busy}
          onClick={() => void submit()}
        >
          <Trash2 size={16} aria-hidden="true" />
          Delete permanently
        </button>
      </div>
    </Dialog>
  );
}
