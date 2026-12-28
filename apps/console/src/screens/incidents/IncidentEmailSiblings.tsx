import type { RefreshIntent } from "../../refresh-gate.js";
import type {
  IncidentDetail,
  IncidentEmailSibling,
  IncidentEmailSiblingListResponse,
} from "@faultline/contracts";
import { Layers, Mail } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { fetchIncidentEmailSiblings } from "../../api.js";
import { Tooltip } from "../../components/overlays.js";
import { StateBadge, humanize } from "../../components/ui.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { useSystem } from "../../system.js";

/** A sibling the operator picked to ride along in the primary's run. */
export interface CombinedSibling {
  incidentId: string;
  issueId: string;
  title: string;
}

type IncidentEmailSiblingsProps = {
  detail: IncidentDetail;
  /** True when the operator may promote this incident, which is the only way a combined run starts. */
  canCombine: boolean;
  onInvestigateTogether(selection: CombinedSibling[]): void;
  onOpenIncident(incidentId: string): void;
};

export function toCombinedSibling(sibling: IncidentEmailSibling): CombinedSibling {
  return {
    incidentId: sibling.id,
    issueId: sibling.email?.issueId ?? "",
    title: sibling.canonicalTitle ?? sibling.title,
  };
}

/**
 * Every incident split from the same email as the one in the drawer, with
 * checkboxes so several can be folded into one run started from here.
 * Renders nothing for incidents that did not come from an email.
 */
export function IncidentEmailSiblings({
  detail,
  canCombine,
  onInvestigateTogether,
  onOpenIncident,
}: IncidentEmailSiblingsProps) {
  const { incident, investigation } = detail;
  const { revisions } = useSystem();
  const incidentId = incident.id;
  const hasEmail = Boolean(incident.email);
  const [response, setResponse] = useState<IncidentEmailSiblingListResponse>();
  const [error, setError] = useState<string>();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Refresh on incident revisions, throttled, and swap the list in place.
  // The drawer re-renders on every live event in the tenant, so keying a
  // reload on its detail object would repaint this panel constantly.
  const load = useCallback(async (intent: RefreshIntent = "manual") => {
    if (!hasEmail) return;
    try {
      const next = await fetchIncidentEmailSiblings(incidentId, { workingMode: intent === "automatic" ? "passive" : "default" });
      setResponse((current) =>
        current && JSON.stringify(current) === JSON.stringify(next) ? current : next);
      setError(undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to load related email incidents");
    }
  }, [hasEmail, incidentId]);
  useRevisionRefresh(revisions.incidents, load, {
    debounceMilliseconds: 750,
    minimumIntervalMilliseconds: 5_000,
  });

  useEffect(() => {
    setResponse(undefined);
    setSelectedIds(new Set());
  }, [incidentId]);

  useEffect(() => {
    if (!response) return;
    const combinable = new Set(
      response.items.filter((item) => item.combinable).map((item) => item.id),
    );
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => combinable.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [response]);

  if (!incident.email) return null;

  const items = response?.items ?? [];
  const combinedIntoThisRun = new Set(investigation?.combinedIncidentIds ?? []);
  const combinableItems = items.filter((item) => item.combinable);
  const selected = items.filter((item) => selectedIds.has(item.id));
  const allSelected = combinableItems.length > 0
    && combinableItems.every((item) => selectedIds.has(item.id));
  const combinedElsewhere = incident.combinedInvestigation;

  const toggle = (id: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  return (
    <section
      className="detail-section incident-panel incident-email-siblings"
      aria-labelledby="incident-email-siblings-title"
    >
      <div className="section-heading">
        <div>
          <h3 id="incident-email-siblings-title">From the same email</h3>
          {response?.subject && <p className="prose">Subject: {response.subject}</p>}
        </div>
      </div>
      {combinedElsewhere && (
        <div className="callout" role="status">
          <Layers size={17} aria-hidden="true" />
          <div>
            <p>
              This incident is combined into investigation{" "}
              {combinedElsewhere.jobId} on a sibling incident. It mirrors that
              run's progress.
            </p>
            <div className="callout-actions">
              <button
                className="button secondary"
                onClick={() => onOpenIncident(combinedElsewhere.primaryIncidentId)}
              >
                Open primary incident
              </button>
            </div>
          </div>
        </div>
      )}
      {!response && !error ? (
        null
      ) : error && !response ? (
        <div className="callout warning" role="alert">
          <p>{error}</p>
          <button className="button secondary" onClick={() => void load()}>Retry</button>
        </div>
      ) : items.length === 0 ? (
        <p className="prose">This email produced only this incident.</p>
      ) : (
        <>
          <p className="prose">
            {canCombine
              ? "Tick the incidents you want handled in the same run as this one, then start it. Each ticked incident follows that run's outcome."
              : "These incidents were split from the same email as this one."}
          </p>
          {canCombine && combinableItems.length > 0 && (
            <div className="bulk-action-bar incident-sibling-bar">
              <label className="row-selection heading-selection">
                <input
                  type="checkbox"
                  aria-label="Select every combinable incident"
                  checked={allSelected}
                  onChange={(event) =>
                    setSelectedIds(event.target.checked
                      ? new Set(combinableItems.map((item) => item.id))
                      : new Set())}
                />
              </label>
              <strong>{selected.length} selected</strong>
              <span className="bulk-action-spacer" />
              {selected.length > 0 && (
                <button
                  className="button secondary"
                  onClick={() => setSelectedIds(new Set())}
                >
                  Clear
                </button>
              )}
              <button
                className="button primary"
                disabled={selected.length === 0}
                onClick={() => onInvestigateTogether(selected.map(toCombinedSibling))}
              >
                Investigate {selected.length + 1} together
              </button>
            </div>
          )}
          <ul className="incident-sibling-list">
            <li className="is-current" aria-current="true">
              <span className="incident-related-icon"><Mail size={17} aria-hidden="true" /></span>
              <span className="incident-sibling-copy">
                <strong>{incident.canonicalTitle ?? incident.title}</strong>
                <small>This incident · {incident.email.category}</small>
              </span>
              <span className="incident-sibling-status">
                <StateBadge state={incident.status} />
              </span>
            </li>
            {items.map((item) => {
              const inThisRun = combinedIntoThisRun.has(item.id);
              const isSelected = selectedIds.has(item.id);
              const control = canCombine
                ? <label className="row-selection">
                    <input
                      type="checkbox"
                      aria-label={`Select ${item.canonicalTitle ?? item.title}`}
                      checked={isSelected}
                      disabled={!item.combinable}
                      onChange={(event) => toggle(item.id, event.target.checked)}
                    />
                  </label>
                : <span className="incident-related-icon"><Mail size={17} aria-hidden="true" /></span>;
              return (
                <li key={item.id} className={isSelected ? "is-selected" : ""}>
                  {canCombine && !item.combinable
                    ? <Tooltip content={item.combinableReason} placement="bottom">{control}</Tooltip>
                    : control}
                  <span className="incident-sibling-copy">
                    <button
                      className="text-button"
                      onClick={() => onOpenIncident(item.id)}
                    >
                      <strong>{item.canonicalTitle ?? item.title}</strong>
                    </button>
                    <small>
                      {item.email?.category ?? "email"}
                      {inThisRun
                        ? ` · in this run${investigation ? ` (${investigation.id})` : ""}`
                        : item.investigationId
                          ? ` · ${humanize(item.investigationState ?? "investigation")} · ${item.investigationId}`
                          : ""}
                      {canCombine && !item.combinable && !inThisRun
                        ? ` · ${item.combinableReason}`
                        : ""}
                    </small>
                  </span>
                  <span className="incident-sibling-status">
                    <StateBadge state={item.status} />
                    <StateBadge state={item.state} />
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
