import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchRuns, type RunListResponse } from "../../api.js";
import { formatDate } from "../../components/ui.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { eventTouchesRepository, useScopedChangeRefresh } from "../../scoped-change-refresh.js";
import { useSystem } from "../../system.js";
import { RefreshGate, type RefreshIntent } from "../../refresh-gate.js";
import { RunListPanel } from "./RunListPanel.js";
import { SortSelect } from "../../components/SortableHeading.js";
import { runColumns, runSortPresets } from "./run-sort.js";
import type { WorkspaceCleanupResult } from "./WorkspaceCleanupResults.js";

const noRefresh = async () => undefined;

export function ScopedRuns({ developerId, repositoryId }: { developerId?: string; repositoryId?: string }) {
  const { revisions } = useSystem();
  const navigate = useNavigate();
  const [data, setData] = useState<RunListResponse>({ items: [], page: 1, pageSize: 12, total: 0 });
  const [page, setPage] = useState(1);
  const [query, setQuery] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [sort, setSort] = useState("newest");
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string>();
  const [results, setResults] = useState<WorkspaceCleanupResult[]>([]);
  const [resultsOpen, setResultsOpen] = useState(false);
  const gate = useRef(new RefreshGate()).current;
  const requestVersion = useRef(0);
  useEffect(() => () => { requestVersion.current += 1; }, []);
  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    const version = ++requestVersion.current;
    // Background refreshes keep the current rows on screen instead of
    // flashing a skeleton.
    if (intent === "manual") setLoading(true);
    try {
      if (gate.running) await gate.run(intent, async () => undefined).catch(() => undefined);
      if (version !== requestVersion.current) return;
      await gate.run(intent, async (apiOptions) => {
        const next = await fetchRuns({ developerId, repositoryId, query, workspace, sort, page, states: [], archived: "include" }, apiOptions);
        if (version !== requestVersion.current) return;
        setData(next);
        setError(undefined);
      });
    } catch (caught) { if (version === requestVersion.current) setError(caught instanceof Error ? caught.message : "Runs unavailable"); }
    finally { if (version === requestVersion.current) setLoading(false); }
  }, [gate, developerId, repositoryId, query, workspace, sort, page]);
  const visibleIds = useMemo(() => new Set(data.items.map((run) => run.id)), [data.items]);
  // A repository's runs change only through that repository's job events;
  // device heartbeats and other repositories' runs must not reload them.
  useRevisionRefresh(repositoryId ? 0 : revisions.runs, repositoryId ? noRefresh : refresh, { changeIntent: "manual" });
  useScopedChangeRefresh(repositoryId ? refresh : noRefresh, (eventName, event) =>
    Boolean(repositoryId) && eventTouchesRepository(eventName, event, "job.", repositoryId!, visibleIds));
  return <section className="detail-section">
    <h3>Runs and retained worktrees</h3>
    <section className="toolbar" aria-label="Scoped run filters">
      <label className="search-control"><span className="sr-only">Search runs</span><input placeholder="Search runs" value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} /></label>
      <label className="select-control"><span className="sr-only">Workspace state</span><select value={workspace} onChange={(event) => { setWorkspace(event.target.value); setPage(1); }}><option value="">All runs</option><option value="retained">Retained worktrees</option><option value="cleanup-pending">Cleanup pending</option></select></label>
      <SortSelect label="Sort runs" columns={runColumns} presets={runSortPresets} desktop value={sort} onChange={(value) => { setSort(value); setPage(1); }} />
    </section>
    {notice && <p role="status">{notice}</p>}
    <RunListPanel key={[developerId, repositoryId, query, workspace, sort].join("|")} data={data} loading={loading} error={error} page={page} onPage={setPage} onOpen={(run) => navigate(`/runs/${encodeURIComponent(run.id)}`)} sort={sort} onSort={(value) => { setSort(value); setPage(1); }} onRefresh={refresh} onNotice={setNotice} cleanupResults={results} onCleanupResults={setResults} cleanupResultsOpen={resultsOpen} onCleanupResultsOpen={setResultsOpen} />
    {!loading && !error && data.items.some((run) => run.engineWorkspace?.status === "retained") && <details><summary>Retained workspace disk observations on this page</summary><dl className="metadata">{data.items.filter((run) => run.engineWorkspace?.status === "retained").map((run) => <div key={run.id}><dt>{run.id}</dt><dd>{run.engineWorkspace?.diskUsageBytes === undefined ? "Size not reported" : `${run.engineWorkspace.diskUsageBytes.toLocaleString()} bytes`} · {run.engineWorkspace?.diskUsageObservedAt ? `Observed ${formatDate(run.engineWorkspace.diskUsageObservedAt)}` : "No size observation"}</dd></div>)}</dl></details>}
  </section>;
}
