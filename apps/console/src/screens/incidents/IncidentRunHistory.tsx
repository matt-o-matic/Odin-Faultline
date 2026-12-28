import { useCallback, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { fetchRuns, type RunListResponse } from "../../api.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { useEntityRevision } from "../../entity-revision.js";
import type { RefreshIntent } from "../../refresh-gate.js";
import { formatUsd } from "../../components/CostEstimate.js";

export function IncidentRunHistory({ incidentId, selectedId }: { incidentId: string; selectedId?: string }) {
  const [params] = useSearchParams();
  const revision = useEntityRevision({ incidentId });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<RunListResponse>();
  const [error, setError] = useState<string>();
  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    try {
      setData(await fetchRuns({ query: "", states: [], sort: "newest", incidentId, page, pageSize: 12, archived: "include" }, { workingMode: intent === "automatic" ? "passive" : "default" }));
      setError(undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Run history unavailable");
    }
  }, [incidentId, page]);
  useRevisionRefresh(revision, refresh, { minimumIntervalMilliseconds: 2_000 });
  return <section className="detail-section" aria-label="Incident run history">
    <h3>Investigation runs</h3>
    {error ? <p className="form-error" role="alert">{error}<button className="button secondary" onClick={() => void refresh()}>Retry</button></p>
      : !data ? null
      : <>
        <nav className="run-tabs" aria-label="Select investigation run">
          {data.items.map((run) => {
            const next = new URLSearchParams(params);
            next.set("section", "investigation");
            next.set("run", run.id);
            return <Link key={run.id} className={selectedId === run.id ? "button secondary active" : "button secondary"} aria-current={selectedId === run.id ? "page" : undefined} to={`?${next}`}>{run.id} · {run.state}{run.workspaceOwner ? ` · ${run.workspaceOwner.label}` : ""}{run.cost ? ` · ${formatUsd(run.cost.estimatedUsd)}` : ""}</Link>;
          })}
        </nav>
        {!data.total && <p>No runs recorded.</p>}
        {data.total > data.pageSize && <div className="button-row">
          <button className="button secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous runs</button>
          <span>Page {page} of {Math.ceil(data.total / data.pageSize)}</span>
          <button className="button secondary" disabled={page * data.pageSize >= data.total} onClick={() => setPage(page + 1)}>Next runs</button>
        </div>}
      </>}
  </section>;
}
