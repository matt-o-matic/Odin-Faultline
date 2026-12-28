import { incidentRepositorySlug, type Incident } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { setIncidentRepositoryOverride } from "../../incident-repository-api.js";
import { Dialog } from "../../components/Dialog.js";

export function IncidentRepositoryDialog({
  incident,
  repositories,
  open,
  onClose,
  onComplete,
}: {
  incident: Incident;
  repositories: string[];
  open: boolean;
  onClose(): void;
  onComplete(message: string): Promise<void>;
}) {
  const detectedRepository = incident.error.repository?.slug;
  const effectiveRepository = incidentRepositorySlug(incident) ?? "";
  const initialRepository = repositories.includes(effectiveRepository)
    ? effectiveRepository
    : repositories[0] ?? "";
  const [repositorySlug, setRepositorySlug] = useState(initialRepository);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setRepositorySlug(initialRepository);
    setBusy(false);
    setError(undefined);
  }, [initialRepository, open]);

  const save = async (nextRepository: string | null) => {
    setBusy(true);
    setError(undefined);
    try {
      await setIncidentRepositoryOverride(incident.id, nextRepository);
      await onComplete(nextRepository
        ? `Repository changed to ${nextRepository}`
        : "Repository returned to the detected value");
      onClose();
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "The repository could not be changed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Change incident repository"
      description="Select the repository used for developer investigation work."
      onClose={onClose}
    >
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (repositorySlug) void save(repositorySlug);
        }}
      >
        <label className="dialog-field">
          Repository
          <select
            value={repositorySlug}
            disabled={busy || repositories.length === 0}
            onChange={(event) => setRepositorySlug(event.target.value)}
          >
            {repositories.length === 0 && <option value="">No configured repositories</option>}
            {repositories.map((repository) => (
              <option key={repository} value={repository}>{repository}</option>
            ))}
          </select>
        </label>
        {incident.repositoryOverride && detectedRepository && (
          <div className="repository-override-source">
            <span>Detected repository</span>
            <strong>{detectedRepository}</strong>
          </div>
        )}
        {error && <div className="callout warning" role="alert"><p>{error}</p></div>}
        {incident.repositoryOverride && (
          <button
            className="text-button repository-override-reset"
            type="button"
            disabled={busy}
            onClick={() => void save(null)}
          >
            Use detected repository
          </button>
        )}
        <footer className="dialog-actions">
          <button className="button secondary" type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="button primary" type="submit" disabled={busy || !repositorySlug}>
            Save repository
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
