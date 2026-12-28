import type { Incident, IncidentClosureCode } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { closeIncident } from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function IncidentCloseDialog({
  incident,
  open,
  onClose,
  onComplete,
}: {
  incident: Incident;
  open: boolean;
  onClose(): void;
  onComplete(message: string): Promise<void>;
}) {
  const [code, setCode] = useState<IncidentClosureCode>("irrelevant");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setCode("irrelevant");
    setNote("");
    setBusy(false);
    setError(undefined);
  }, [incident.id, open]);

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await closeIncident(incident.id, {
        code,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      await onComplete("Incident closed");
      onClose();
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "The incident could not be closed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Close incident?"
      description="Automated work stops immediately. Evidence and history remain available."
      onClose={onClose}
    >
      <label className="dialog-field">
        Closing code
        <select value={code} onChange={(event) => setCode(event.target.value as IncidentClosureCode)}>
          <option value="irrelevant">Irrelevant</option>
          <option value="not-an-issue">Not an issue</option>
          <option value="already-addressed">Already addressed</option>
        </select>
      </label>
      <label className="dialog-field">
        Note (optional)
        <textarea
          rows={3}
          maxLength={2_000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="button secondary danger" disabled={busy} onClick={() => void submit()}>
          Close incident
        </button>
      </div>
    </Dialog>
  );
}
