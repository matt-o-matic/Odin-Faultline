import type {
  EventSignatureSuppression,
  EventSignatureSuppressionPreview,
  Incident,
} from "@faultline/contracts";
import { useEffect, useState } from "react";
import {
  fetchEventSignatureSuppressionPreview,
  revokeEventSignatureSuppression,
  suppressEventSignature,
} from "../../api.js";
import { Dialog } from "../../components/Dialog.js";

export function IncidentSuppressionDialog({
  incident,
  activeSuppression,
  defaultOwner,
  open,
  onClose,
  onComplete,
}: {
  incident: Incident;
  activeSuppression?: EventSignatureSuppression;
  defaultOwner: string;
  open: boolean;
  onClose(): void;
  onComplete(message: string): Promise<void>;
}) {
  const [preview, setPreview] = useState<EventSignatureSuppressionPreview>();
  const [reason, setReason] = useState("");
  const [owner, setOwner] = useState(defaultOwner);
  const [expiration, setExpiration] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setReason("");
    setOwner(defaultOwner);
    setExpiration("");
    setBusy(false);
    setError(undefined);
    if (activeSuppression) {
      setPreview(undefined);
      return;
    }
    let current = true;
    void fetchEventSignatureSuppressionPreview(incident.id)
      .then((value) => {
        if (current) setPreview(value);
      })
      .catch((caught) => {
        if (current) {
          setError(caught instanceof Error
            ? caught.message
            : "The matching scope could not be previewed.");
        }
      });
    return () => { current = false; };
  }, [activeSuppression, defaultOwner, incident.id, open]);

  const signature = activeSuppression?.signature ?? preview?.signature;
  const valid = reason.trim().length >= 3
    && (activeSuppression || owner.trim().length > 0)
    && Boolean(signature);
  const submit = async () => {
    if (!valid || !signature) return;
    setBusy(true);
    setError(undefined);
    try {
      if (activeSuppression) {
        await revokeEventSignatureSuppression(
          incident.id,
          activeSuppression.id,
          reason.trim(),
        );
        await onComplete("Event signature suppression reversed");
      } else {
        await suppressEventSignature(incident.id, {
          signature: signature.signature,
          reason: reason.trim(),
          owner: owner.trim(),
          ...(expiration
            ? { expiresAt: expirationAtEndOfDay(expiration) }
            : {}),
        });
        await onComplete("Event signature suppressed");
      }
      onClose();
    } catch (caught) {
      setError(caught instanceof Error
        ? caught.message
        : "The suppression could not be updated.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={activeSuppression
        ? "Reverse signature suppression?"
        : "Suppress this signature?"}
      description={activeSuppression
        ? "Future matching telemetry will become actionable again. Existing counts and audit history remain."
        : "Matching telemetry stays searchable and counted, but will not create, reopen, or escalate incidents."}
      onClose={onClose}
    >
      {signature ? (
        <section className="suppression-scope" aria-label="Proposed matching scope">
          <div className="suppression-scope-heading">
            <strong>Matching scope</strong>
            <code>{signature.signature}</code>
          </div>
          <dl>
            <div><dt>Source</dt><dd>{signature.source}</dd></div>
            <div><dt>Service</dt><dd>{signature.service}</dd></div>
            <div><dt>Environment</dt><dd>{signature.environment}</dd></div>
            <div><dt>Severity</dt><dd>{signature.severity}</dd></div>
            <div><dt>Repository</dt><dd>{signature.repositorySlug ?? "Unmapped"}</dd></div>
          </dl>
          <div className="suppression-normalized-value">
            <span>Normalized message</span>
            <code>{signature.normalizedMessage}</code>
          </div>
          {signature.normalizedStack && (
            <details>
              <summary>Normalized stack boundary</summary>
              <pre>{signature.normalizedStack}</pre>
            </details>
          )}
          {!activeSuppression && preview && (
            <p>
              Current evidence: {preview.matchingOccurrences} occurrence
              {preview.matchingOccurrences === 1 ? "" : "s"} across{" "}
              {preview.matchingIncidents} incident
              {preview.matchingIncidents === 1 ? "" : "s"}.
            </p>
          )}
          <p>
            Request, trace, span, correlation, invocation, and activity IDs,
            UUIDs, memory addresses, timestamps, and stack positions are
            normalized. Different source, service, environment, repository,
            severity, message, exception chain, or stable stack remains
            actionable.
          </p>
        </section>
      ) : !error ? (
        null
      ) : null}

      {!activeSuppression && (
        <label className="dialog-field suppression-field">
          Owner
          <input
            value={owner}
            maxLength={240}
            aria-invalid={!owner.trim()}
            placeholder="Team or person accountable for this suppression"
            onChange={(event) => setOwner(event.target.value)}
          />
        </label>
      )}
      {!activeSuppression && (
        <label className="dialog-field suppression-field">
          Expiration date (optional)
          <input
            type="date"
            min={today()}
            value={expiration}
            onChange={(event) => setExpiration(event.target.value)}
          />
        </label>
      )}
      <label className="dialog-field suppression-field">
        {activeSuppression ? "Reason for reversal" : "Reason"}
        <textarea
          rows={3}
          maxLength={2_000}
          value={reason}
          aria-invalid={reason.length > 0 && reason.trim().length < 3}
          placeholder={activeSuppression
            ? "Why should this signature become actionable again?"
            : "Why is this signature known and non-actionable?"}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="button secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          className={activeSuppression ? "button secondary danger" : "button primary"}
          disabled={busy || !valid}
          onClick={() => void submit()}
        >
          {activeSuppression
              ? "Reverse suppression"
              : "Suppress signature"}
        </button>
      </div>
    </Dialog>
  );
}

function today(): string {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

function expirationAtEndOfDay(value: string): string {
  return new Date(`${value}T23:59:59.999`).toISOString();
}
