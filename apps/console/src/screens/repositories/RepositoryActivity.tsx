import type { IncidentListResponse } from "@faultline/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { fetchIncidents } from "../../api.js";
import { EmptyState, ListSkeleton, Pagination, relativeTime, StateBadge } from "../../components/ui.js";
import { RefreshGate, type RefreshIntent } from "../../refresh-gate.js";
import { eventTouchesRepository, useScopedChangeRefresh } from "../../scoped-change-refresh.js";
import { ScopedRuns } from "../runs/ScopedRuns.js";

/** The Runs tab: the repository's open incidents, then its runs and retained worktrees. */
export function RepositoryActivity({ repositorySlug }: { repositorySlug: string }) {
  return <>
    <RepositoryIncidents key={`incidents:${repositorySlug}`} repositorySlug={repositorySlug} />
    <ScopedRuns key={`runs:${repositorySlug}`} repositoryId={repositorySlug} />
  </>;
}

const pageSize = 12;

function RepositoryIncidents({ repositorySlug }: { repositorySlug: string }) {
  const [data, setData] = useState<IncidentListResponse>();
  const [error, setError] = useState<string>();
  const [page, setPage] = useState(1);
  const gate = useRef(new RefreshGate()).current;
  const requestVersion = useRef(0);
  useEffect(() => () => { requestVersion.current += 1; }, []);
  const load = useCallback(async (intent: RefreshIntent = "manual") => {
    const version = ++requestVersion.current;
    try {
      if (gate.running) await gate.run(intent, async () => undefined).catch(() => undefined);
      if (version !== requestVersion.current) return;
      await gate.run(intent, async (apiOptions) => {
        const next = await fetchIncidents({ repositoryId: repositorySlug, query: "", states: [], statuses: [], sort: "newest", page, from: "", to: "" }, apiOptions);
        if (version !== requestVersion.current) return;
        setData(next);
        setError(undefined);
      });
    } catch (caught) {
      if (version === requestVersion.current) setError(caught instanceof Error ? caught.message : "Incidents unavailable");
    }
  }, [gate, repositorySlug, page]);
  const visibleIds = useMemo(() => new Set(data?.items.map((incident) => incident.id)), [data]);
  useScopedChangeRefresh(load, (eventName, event) =>
    eventTouchesRepository(eventName, event, "incident.", repositorySlug, visibleIds));

  return <section className="detail-section repository-incidents">
    <h3>Open incidents{data ? ` · ${data.total}` : ""}</h3>
    {error && !data
      ? <EmptyState error title="Incidents unavailable" detail={error} onRetry={() => void load()} />
      : !data
        ? <ListSkeleton />
        : data.total === 0
          ? <p className="form-empty">No open incidents are mapped to this repository.</p>
          : <>
            <div className="repository-incident-list">
              {data.items.map((incident) => (
                <Link className="repository-incident-row" key={incident.id} to={`/incidents/${encodeURIComponent(incident.id)}`}>
                  <span className="repository-incident-title">
                    <strong>{incident.title}</strong>
                    <small>{incident.error.service} · {incident.occurrences.toLocaleString()} occurrence{incident.occurrences === 1 ? "" : "s"}</small>
                  </span>
                  <StateBadge state={incident.status} />
                  <small className="repository-incident-seen">{relativeTime(incident.lastSeenAt)}</small>
                </Link>
              ))}
            </div>
            {data.total > pageSize && <Pagination page={page} pageSize={pageSize} total={data.total} onPage={setPage} />}
          </>}
  </section>;
}
