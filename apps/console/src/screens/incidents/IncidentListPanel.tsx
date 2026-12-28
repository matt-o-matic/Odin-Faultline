import {
  incidentRepositorySlug,
  activeEventSignatureSuppression,
  type Incident,
  type IncidentLinkedDuplicateListResponse,
  type IncidentListItem,
  type InvestigationAgentSummary,
} from "@faultline/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { PrBabysittingControl } from "../../components/PrBabysittingControl.js";
import { CostCell } from "../../components/CostEstimate.js";
import { ExternalLink } from "lucide-react";
import { humanize, relativeTime, StateBadge } from "../../components/ui.js";

type LinkedDuplicateLoader = (
  incidentId: string,
  page: number,
) => Promise<IncidentLinkedDuplicateListResponse>;

/** The station running the incident's investigation, or the last to run it. */
function InvestigationAgentCell({ agent }: { agent?: InvestigationAgentSummary }) {
  if (!agent) return <span className="incident-agent-cell empty">—</span>;
  const route = [agent.modelId, agent.reasoningEffort].filter(Boolean).join(" · ");
  return <span className={`incident-agent-cell ${agent.activity}`}>
    <strong>{agent.label}</strong>
    <small>{{ running: "Running", queued: "Queued", ran: "Ran" }[agent.activity]}{route ? ` · ${route}` : ""}</small>
  </span>;
}

/** The bounded incident queue and its lazy linked-duplicate groups. */
export function IncidentListPanel({
  items,
  loadLinkedDuplicates,
  loadCombinedChildren,
  onOpen,
  revisionToken,
  selectedIds,
  onSelect,
  selectable = true,
  onPrBabysitting,
}: {
  items: IncidentListItem[];
  loadLinkedDuplicates: LinkedDuplicateLoader;
  loadCombinedChildren?: LinkedDuplicateLoader;
  onOpen(incident: Incident): void;
  revisionToken: number;
  selectedIds: ReadonlySet<string>;
  onSelect(incidentId: string, selected: boolean): void;
  selectable?: boolean;
  onPrBabysitting?(jobId: string, enabled: boolean): Promise<void>;
}) {
  return (
    <div className="data-list">
      {items.map((incident) => (
        <IncidentListRow
          incident={incident}
          key={incident.id}
          loadLinkedDuplicates={loadLinkedDuplicates}
          loadCombinedChildren={loadCombinedChildren}
          onOpen={onOpen}
          revisionToken={revisionToken}
          onSelect={onSelect}
          selectable={selectable}
          selected={selectedIds.has(incident.id)}
          onPrBabysitting={onPrBabysitting}
        />
      ))}
    </div>
  );
}

function IncidentListRow({
  incident,
  loadLinkedDuplicates,
  loadCombinedChildren,
  onOpen,
  revisionToken,
  onSelect,
  selectable,
  selected,
  onPrBabysitting,
}: {
  incident: IncidentListItem;
  loadLinkedDuplicates: LinkedDuplicateLoader;
  loadCombinedChildren?: LinkedDuplicateLoader;
  onOpen(incident: Incident): void;
  revisionToken: number;
  onSelect(incidentId: string, selected: boolean): void;
  selectable: boolean;
  selected: boolean;
  onPrBabysitting?(jobId: string, enabled: boolean): Promise<void>;
}) {
  const occurrences = incident.aggregateOccurrences ?? incident.occurrences;
  const linkedCount = incident.linkedDuplicateCount ?? 0;
  const suppressed = Boolean(activeEventSignatureSuppression(incident));
  const pullRequestNumber = incident.pullRequestUrl?.match(/\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/)?.[1];
  return (
    <div className={`incident-selection-row${selectable ? "" : " no-selection"}`}>
      {selectable && <label className="row-selection">
        <input
          type="checkbox"
          checked={selected}
          aria-label={`Select ${incident.canonicalTitle ?? incident.title}`}
          onChange={(event) => onSelect(incident.id, event.target.checked)}
        />
      </label>}
      <div className={`incident-row-group${selected ? " is-selected" : ""}`}>
        <div className="data-row incident-grid incident-linked-row">
          <span className="signal-cell"><i className={`severity-mark ${incident.severity}`} /><span>
            <strong><button className="incident-open-button" onClick={() => onOpen(incident)}>{incident.canonicalTitle ?? incident.title}</button></strong>
            <small><code>{incident.fingerprint.slice(0, 8)}</code> · {occurrences} occurrence{occurrences === 1 ? "" : "s"}{linkedCount ? ` across ${linkedCount + 1} incidents` : ""}{incident.priority ? ` · priority ${incident.priority.manual ?? incident.priority.computed}${incident.priority.manual ? " manual" : ""}` : ""}{suppressed ? " · signature suppressed" : ""}{incident.closure ? ` · ${humanize(incident.closure.code)}` : ""}</small>
          </span></span>
          <span className="service-cell"><strong>{incident.error.service}</strong><small>{incident.email ? `${incident.email.category} · ${incident.email.sender}` : incidentRepositorySlug(incident) ?? "Repository unmapped"}</small></span>
          <InvestigationAgentCell agent={incident.investigationAgent} />
          <CostCell usd={incident.estimatedCostUsd} className="incident-cost-cell" />
          <span className="incident-status-cell">
            <StateBadge state={incident.status} />
            {incident.pullRequestUrl && <small className="incident-attention-reason incident-list-pr">
                <a href={incident.pullRequestUrl} target="_blank" rel="noreferrer">
                  PR{pullRequestNumber ? ` #${pullRequestNumber}` : ""} <ExternalLink size={12} aria-hidden="true" />
                </a>
                <PrBabysittingControl summary={incident.prBabysitting} compact
                  onChange={onPrBabysitting && incident.prBabysitting
                    ? enabled => onPrBabysitting(incident.prBabysitting!.jobId, enabled) : undefined} />
              </small>}
            {incident.attention?.filter(item => item.reason !== "pull-request" || !incident.pullRequestUrl)
              .map(item => <small className="incident-attention-reason" key={item.reason}>{item.label === "PR awaiting merge" ? "PR opened" : item.label}</small>)}
          </span>
          <StateBadge state={incident.state} />
          <time dateTime={incident.lastSeenAt}>{relativeTime(incident.lastSeenAt)}</time>
        </div>
        {linkedCount > 0 && (
          <LinkedDuplicateGroup
            incident={incident}
            linkedCount={linkedCount}
            loadLinkedDuplicates={loadLinkedDuplicates}
            onOpen={onOpen}
            revisionToken={revisionToken}
          />
        )}
        {Boolean(incident.combinedIncidentCount) && loadCombinedChildren && (
          <LinkedDuplicateGroup
            incident={incident}
            linkedCount={incident.combinedIncidentCount!}
            loadLinkedDuplicates={loadCombinedChildren}
            onOpen={onOpen}
            revisionToken={revisionToken}
            combined
          />
        )}
      </div>
    </div>
  );
}

function LinkedDuplicateGroup({
  incident,
  linkedCount,
  loadLinkedDuplicates,
  onOpen,
  revisionToken,
  combined = false,
}: {
  incident: IncidentListItem;
  linkedCount: number;
  loadLinkedDuplicates: LinkedDuplicateLoader;
  onOpen(incident: Incident): void;
  revisionToken: number;
  combined?: boolean;
}) {
  const groupLabel = combined ? "combined incident" : "linked duplicate";
  const [page, setPage] = useState(1);
  const [retryPage, setRetryPage] = useState(1);
  const [data, setData] = useState<IncidentLinkedDuplicateListResponse>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const requestSequence = useRef(0);
  const detailsReference = useRef<HTMLDetailsElement>(null);
  const observedRevision = useRef(revisionToken);

  useEffect(() => () => {
    requestSequence.current += 1;
  }, []);

  const loadPage = useCallback(async (nextPage: number) => {
    const sequence = ++requestSequence.current;
    setError(undefined);
    setLoading(true);
    try {
      let requestedPage = Math.max(1, nextPage);
      setRetryPage(requestedPage);
      let result = await loadLinkedDuplicates(incident.id, requestedPage);
      if (sequence !== requestSequence.current) return;
      const lastPage = Math.max(1, Math.ceil(result.total / result.pageSize));
      if (requestedPage > lastPage) {
        requestedPage = lastPage;
        setRetryPage(requestedPage);
        result = await loadLinkedDuplicates(incident.id, requestedPage);
        if (sequence !== requestSequence.current) return;
      }
      setPage(requestedPage);
      setData(result);
    } catch (caught) {
      if (sequence === requestSequence.current) {
        setError(caught instanceof Error
          ? caught.message
          : "Related incidents could not be loaded.");
      }
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [incident.id, loadLinkedDuplicates]);

  useEffect(() => {
    if (observedRevision.current === revisionToken) return;
    observedRevision.current = revisionToken;
    requestSequence.current += 1;
    setError(undefined);
    setLoading(false);
    if (detailsReference.current?.open) {
      void loadPage(page);
    } else {
      setPage(1);
      setRetryPage(1);
      setData(undefined);
    }
  }, [loadPage, page, revisionToken]);

  const label = incident.canonicalTitle ?? incident.title;
  const total = data?.total ?? linkedCount;
  const pageSize = data?.pageSize ?? 25;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <details
      aria-busy={loading}
      className="linked-duplicates"
      ref={detailsReference}
      onToggle={(event) => {
        if (event.currentTarget.open && !data && !loading && !error) {
          void loadPage(page);
        }
      }}
    >
      <summary>{linkedCount} {groupLabel}{linkedCount === 1 ? "" : "s"}</summary>
      {!loading && error && <div className="linked-duplicate-message" role="alert"><span>{error}</span><button className="button secondary" onClick={() => void loadPage(retryPage)}>Try again</button></div>}
      {!loading && !error && !data && <p className="linked-duplicate-message">Related incidents load when this group opens.</p>}
      {data?.items.map((duplicate) => (
        <button className="data-row incident-grid linked-duplicate-row" key={duplicate.id} onClick={() => onOpen(duplicate)}>
          <span className="signal-cell"><i className={`severity-mark ${duplicate.severity}`} /><span><strong>{duplicate.canonicalTitle ?? duplicate.title}</strong><small><code>{duplicate.fingerprint.slice(0, 8)}</code> · {duplicate.occurrences} occurrence{duplicate.occurrences === 1 ? "" : "s"} · {combined ? "covered by this investigation" : "collapsed under this incident"}</small></span></span>
          <span className="service-cell"><strong>{duplicate.error.service}</strong><small>{incidentRepositorySlug(duplicate) ?? "Repository unmapped"}</small></span>
          <InvestigationAgentCell />
          <CostCell className="incident-cost-cell" />
          <StateBadge state={duplicate.status} />
          <StateBadge state={duplicate.state} />
          <time dateTime={duplicate.lastSeenAt}>{relativeTime(duplicate.lastSeenAt)}</time>
        </button>
      ))}
      {data && total > pageSize && (
        <footer className="linked-duplicate-pagination" aria-label={`${combined ? "Combined incidents" : "Linked duplicates"} for ${label}`}>
          <span>{(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total}</span>
          <div>
            <button className="button secondary" aria-disabled={loading || page <= 1} aria-label={`Previous ${groupLabel}s for ${label}`} onClick={() => { if (!loading && page > 1) void loadPage(page - 1); }}>Previous</button>
            <span>{page} / {pages}</span>
            <button className="button secondary" aria-disabled={loading || page >= pages} aria-label={`Next ${groupLabel}s for ${label}`} onClick={() => { if (!loading && page < pages) void loadPage(page + 1); }}>Next</button>
          </div>
        </footer>
      )}
    </details>
  );
}
