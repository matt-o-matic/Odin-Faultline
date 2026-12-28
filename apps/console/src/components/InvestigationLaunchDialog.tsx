import { useEffect, useState } from "react";
import { incidentRepositorySlug, type IncidentListItem, type InvestigationLaunchRequest } from "@faultline/contracts";
import { Dialog } from "./Dialog.js";
import {
  InvestigationLaunchFields,
  useInvestigationLaunchFields,
} from "./InvestigationLaunchFields.js";

export function InvestigationLaunchDialog({
  open,
  incidentId,
  jobId,
  mode,
  onClose,
  onSubmit,
  incidents,
}: {
  open: boolean;
  incidentId: string;
  jobId?: string;
  mode: "start" | "restart";
  onClose(): void;
  onSubmit(input: InvestigationLaunchRequest): Promise<void>;
  incidents?: IncidentListItem[];
}) {
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const fields = useInvestigationLaunchFields(open, incidentId, jobId);

  useEffect(() => {
    if (!open) return;
    setInstructions("");
    setBusy(false);
    setError(undefined);
  }, [mode, open]);

  const restart = mode === "restart";
  const ineligible = incidents?.find((incident, index) =>
    (incident.manualStart && !incident.manualStart.allowed && incident.manualStart.code !== "repository-unmapped")
    || (index > 0 && (incident.combinedIncidentCount
      || (fields.selection.repositorySlug && incidentRepositorySlug(incident) && incidentRepositorySlug(incident) !== fields.selection.repositorySlug))));
  const selectionError = incidents && incidents.length > 10
    ? "Select at most 10 incidents for one investigation."
    : ineligible ? `${ineligible.title}: ${ineligible.manualStart && !ineligible.manualStart.allowed && ineligible.manualStart.code !== "repository-unmapped"
      ? ineligible.manualStart?.reason : ineligible.combinedIncidentCount
      ? "Already owns a combined investigation; select it first to make it primary."
      : "Mapped to a different repository."}` : undefined;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit({
        ...fields.selection,
        ...(incidents && incidents.length > 1 ? { combinedIncidentIds: incidents.slice(1).map((incident) => incident.id) } : {}),
        ...(instructions.trim()
          ? { preSteeringInstructions: instructions.trim() }
          : {}),
      });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "The investigation could not be queued.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={restart ? "Restart investigation?" : "Start investigation?"}
      description={
        restart
          ? "Review the final routing and context before restarting."
          : "Review the final routing and context before queueing."
      }
      onClose={onClose}
    >
      {incidents && <ol className="combined-incident-selection">
        {incidents.map((incident, index) => <li key={incident.id}>
          <strong>{index === 0 ? "Primary: " : ""}{incident.canonicalTitle ?? incident.title}</strong>
          <small>{incident.email ? `Email · ${incident.email.sender}` : incident.error.service}</small>
        </li>)}
      </ol>}
      <fieldset className="launch-options">
        <legend>Additional information</legend>
        <label className="dialog-field launch-instructions">
          Instructions (optional)
          <textarea
            rows={4}
            maxLength={4_000}
            value={instructions}
            onChange={(event) => setInstructions(event.target.value)}
          />
        </label>
        <InvestigationLaunchFields fields={fields} disabled={busy} />
      </fieldset>
      {(error || fields.error || selectionError) && (
        <div className="callout warning" role="alert">
          <p>{error ?? fields.error ?? selectionError}</p>
        </div>
      )}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={busy || !fields.ready || Boolean(selectionError)}
          onClick={() => void submit()}
        >
          {restart
              ? "Restart investigation"
              : "Start investigation"}
        </button>
      </div>
    </Dialog>
  );
}
