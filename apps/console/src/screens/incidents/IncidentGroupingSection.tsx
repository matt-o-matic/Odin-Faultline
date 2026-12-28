import type { IncidentDetail, IncidentListItem } from "@faultline/contracts";
import { Layers, Search } from "lucide-react";
import { useState } from "react";
import {
  dismissIncidentSuggestion,
  fetchIncidents,
  markIncidentDuplicate,
  mergeIncident,
  separateIncident,
} from "../../api.js";
import { Popover } from "../../components/overlays.js";

type IncidentGroupingSectionProps = {
  detail: IncidentDetail;
  busy: boolean;
  perform(action: () => Promise<unknown>, successMessage: string): Promise<void>;
  onOpenIncident(incidentId: string): void;
};

/**
 * The clustering surface of the incident drawer: the collapsed-under
 * banner, the possible-duplicate suggestion chip, the "why these are
 * grouped" rationale with grouped variants, and the mark-as-duplicate
 * picker. Every verb renders only when the server's incident action
 * projection allows it.
 */
export function IncidentGroupingSection({
  detail,
  busy,
  perform,
  onOpenIncident,
}: IncidentGroupingSectionProps) {
  const incident = detail.incident;
  const actions = detail.actions;
  const suggestion = incident.duplicateSuggestion
    && !incident.duplicateSuggestion.dismissedAt
    ? incident.duplicateSuggestion
    : undefined;
  const assessment = incident.clusterAssessment;
  const variants = incident.variants ?? [];
  const showSection = Boolean(
    incident.duplicateOfIncidentId
    || suggestion
    || assessment
    || variants.length
    || actions?.markDuplicate.allowed,
  );
  if (!showSection) return null;

  return (
    <section className="detail-section" aria-label="Incident grouping">
      <h3>Grouping</h3>
      {incident.duplicateOfIncidentId && (
        <div className="callout">
          <Layers size={17} aria-hidden="true" />
          <div>
            <p>
              This incident is collapsed under a primary incident as a
              duplicate. New occurrences accrue on the primary.
            </p>
            <div className="callout-actions">
              <button
                className="button secondary"
                onClick={() => onOpenIncident(incident.duplicateOfIncidentId!)}
              >
                Open primary
              </button>
              {actions?.separate.allowed && (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void perform(
                    () => separateIncident(incident.id),
                    "Incident restored as its own top-level incident",
                  )}
                >
                  Separate
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {suggestion && (
        <div className="callout" role="status">
          <Layers size={17} aria-hidden="true" />
          <div>
            <p>
              Possibly the same failure as another incident.
              {" "}
              <button
                className="text-button"
                onClick={() => onOpenIncident(suggestion.incidentId)}
              >
                Review the suggested incident
              </button>
            </p>
            <p className="prose">{suggestion.rationale}</p>
            <div className="callout-actions">
              {actions?.merge.allowed && (
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() => void perform(
                    () => mergeIncident(incident.id, suggestion.incidentId),
                    "Merged under the suggested incident",
                  )}
                >
                  Merge
                </button>
              )}
              {actions?.dismissSuggestion.allowed && (
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void perform(
                    () => dismissIncidentSuggestion(incident.id),
                    "Suggestion dismissed; the incidents stay separate",
                  )}
                >
                  Dismiss
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {(assessment || variants.length > 0) && (
        <details className="grouping-rationale">
          <summary>Why these are grouped</summary>
          {assessment && <p className="prose">{assessment.rationale}</p>}
          {assessment?.causalEvidence && (
            <p className="prose">{assessment.causalEvidence}</p>
          )}
          {variants.length > 0 && (
            <ul className="reference-list">
              {variants.map((variant) => (
                <li key={variant.fingerprint}>
                  <span>
                    <code>{variant.fingerprint.slice(0, 12)}</code>
                    {" "}· {variant.occurrences} occurrence{variant.occurrences === 1 ? "" : "s"}
                  </span>
                  {actions?.separate.allowed && (
                    <button
                      className="text-button"
                      disabled={busy}
                      onClick={() => void perform(
                        () => separateIncident(incident.id, variant.fingerprint),
                        "Variant detached; its next occurrence opens a new incident",
                      )}
                    >
                      Separate
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </details>
      )}
      {actions?.markDuplicate.allowed && (
        <MarkDuplicatePicker
          incidentId={incident.id}
          busy={busy}
          perform={perform}
        />
      )}
    </section>
  );
}

function MarkDuplicatePicker({
  incidentId,
  busy,
  perform,
}: {
  incidentId: string;
  busy: boolean;
  perform(action: () => Promise<unknown>, successMessage: string): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<IncidentListItem[]>([]);
  const [searching, setSearching] = useState(false);

  const search = async (value: string) => {
    setQuery(value);
    if (!value.trim()) {
      setResults([]);
      return;
    }
    setSearching(true);
    try {
      const page = await fetchIncidents({
        query: value,
        states: [],
        statuses: [],
        sort: "newest",
        page: 1,
        from: "",
        to: "",
      });
      setResults(page.items.filter((item) => item.id !== incidentId).slice(0, 6));
    } catch {
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setResults([]);
        }
      }}
      label="Mark as duplicate of…"
      className="mark-duplicate-popover"
      alignment="start"
      trigger={(
        <button className="button secondary" disabled={busy}>
          Mark as duplicate of…
        </button>
      )}
    >
      <label className="search-control">
        <Search size={14} aria-hidden="true" />
        <span className="sr-only">Search for the primary incident</span>
        <input
          value={query}
          placeholder="Search incidents…"
          onChange={(event) => void search(event.target.value)}
        />
      </label>
      {searching ? (
        <p className="prose">Searching…</p>
      ) : results.length === 0 ? (
        <p className="prose">
          {query.trim()
            ? "No other incidents match."
            : "Search for the primary incident this one duplicates."}
        </p>
      ) : (
        <ul className="picker-list">
          {results.map((candidate) => (
            <li key={candidate.id}>
              <button
                className="text-button"
                disabled={busy}
                onClick={() => {
                  setOpen(false);
                  void perform(
                    () => markIncidentDuplicate(incidentId, candidate.id),
                    "Marked as a duplicate and collapsed under the primary",
                  );
                }}
              >
                <strong>{candidate.canonicalTitle ?? candidate.title}</strong>
                <small>
                  {candidate.error.service} · {candidate.occurrences} occurrence{candidate.occurrences === 1 ? "" : "s"}
                </small>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Popover>
  );
}
