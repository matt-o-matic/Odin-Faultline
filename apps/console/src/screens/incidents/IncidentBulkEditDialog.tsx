import type {
  IncidentClosureCode,
  IncidentState,
  IncidentStatus,
} from "@faultline/contracts";
import { useEffect, useState } from "react";
import {
  bulkUpdateIncidents,
  incidentStates,
  incidentStatuses,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";
import { humanize } from "../../components/ui.js";

export function IncidentBulkEditDialog({
  incidentIds,
  open,
  onClose,
  onComplete,
}: {
  incidentIds: string[];
  open: boolean;
  onClose(): void;
  onComplete(message: string): Promise<void>;
}) {
  const [state, setState] = useState<IncidentState | "">("");
  const [status, setStatus] = useState<IncidentStatus | "">("");
  const [closureCode, setClosureCode] =
    useState<IncidentClosureCode>("irrelevant");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setState("");
    setStatus("");
    setClosureCode("irrelevant");
    setNote("");
    setBusy(false);
    setError(undefined);
  }, [open]);

  const submit = async () => {
    if (!state && !status) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await bulkUpdateIncidents({
        incidentIds,
        ...(state ? { state } : {}),
        ...(status ? { status } : {}),
        ...(state === "closed"
          ? {
              closure: {
                code: closureCode,
                ...(note.trim() ? { note: note.trim() } : {}),
              },
            }
          : {}),
      });
      if (!result.updated.length) {
        throw new Error(
          "The selected incidents could not be found.",
        );
      }
      await onComplete(
        `${result.updated.length} incident${result.updated.length === 1 ? "" : "s"} updated${result.missingIds.length ? `; ${result.missingIds.length} no longer available` : ""}`,
      );
      onClose();
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "The selected incidents could not be updated.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={`Edit ${incidentIds.length} incident${incidentIds.length === 1 ? "" : "s"}`}
      description="Only the fields selected below will change."
      onClose={onClose}
    >
      <div className="field-grid two-column">
        <label className="dialog-field">
          State
          <select
            value={state}
            onChange={(event) => setState(event.target.value as IncidentState | "")}
          >
            <option value="">No change</option>
            {incidentStates.map((value) => (
              <option key={value} value={value}>{humanize(value)}</option>
            ))}
          </select>
        </label>
        <label className="dialog-field">
          Status
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value as IncidentStatus | "")}
          >
            <option value="">No change</option>
            {incidentStatuses.map((value) => (
              <option key={value} value={value}>{humanize(value)}</option>
            ))}
          </select>
        </label>
      </div>
      {state === "closed" && <>
        <label className="dialog-field">
          Closing code
          <select
            value={closureCode}
            onChange={(event) => setClosureCode(event.target.value as IncidentClosureCode)}
          >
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
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={busy || (!state && !status)}
          onClick={() => void submit()}
        >
          Apply changes
        </button>
      </div>
    </Dialog>
  );
}
