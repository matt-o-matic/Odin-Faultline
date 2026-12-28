import { Info, RefreshCw } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { fetchReports, type ReportsResponse } from "../api-reports.js";
import { Dialog } from "../components/Dialog.js";
import { ScreenHeader } from "../components/Shell.js";
import { Tooltip } from "../components/overlays.js";
import { ReportFilter } from "./reports/ReportFilter.js";
import { effortMarker } from "./reports/landscape-format.js";
import { ModelEffortFilter } from "./reports/ModelEffortFilter.js";
import { ComplexityProfileTab, type ProfileSettings } from "./reports/ComplexityProfileTab.js";
import { defaultRoute, profileCohort, profileRoutes, smallSample, turnsOf } from "./reports/complexity-profile.js";
import { filterReports, groupedReports, landscapePoints, reportPeriodDates, reportPeriods, routeIncludes, summarizeReports, type FilterKey, type LandscapePoint, type ReportFilters, type ReportGroup } from "./reports/report-data.js";
import "../reports.css";

// Three.js is only needed on the landscape tab, so it loads there instead of with the Overview.
const ModelLandscape = lazy(() => import("./reports/ModelLandscape.js").then((module) => ({ default: module.ModelLandscape })));

const money = (value: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
const decimal = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
const duration = (value: number | null) => value === null ? "—" : value < 3_600_000 ? `${Math.round(value / 60_000)}m` : value < 86_400_000 ? `${decimal(value / 3_600_000)}h` : `${decimal(value / 86_400_000)}d`;
const filterLabels: Record<Exclude<FilterKey, "route">, string> = { source: "Source", repository: "Repository", device: "Device", complexity: "Complexity" };

export function ReportsScreen() {
  const [data, setData] = useState<ReportsResponse>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [period, setPeriod] = useState("All dates");
  const selectPeriod = (value: string) => {
    setPeriod(value);
    if (value === "Custom") return;
    const dates = value === "All dates" ? { from: "", to: "" } : reportPeriodDates(value as typeof reportPeriods[number]);
    setFrom(dates.from); setTo(dates.to);
  };
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    if (from && to && from > to) { setLoading(false); setError("Start date must be on or before end date."); return; }
    void fetchReports(from, to, controller.signal).then((response) => { if (!controller.signal.aborted) setData(response); }).catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Reports could not be loaded."); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [from, to, revision]);
  return <div className="reports-screen"><ScreenHeader title="Reports" description="Investigation cost, delivery outcomes and model comparisons"><Tooltip content="Refresh reports" placement="bottom"><button className="icon-button" aria-label="Refresh reports" disabled={loading} onClick={() => { selectPeriod(period); setRevision((value) => value + 1); }}><RefreshCw size={17} /></button></Tooltip></ScreenHeader>
    <div className="report-date-range"><label>Period<select aria-label="Report period" value={period} onChange={(event) => selectPeriod(event.target.value)}><option>All dates</option>{reportPeriods.map((value) => <option key={value}>{value}</option>)}<option>Custom</option></select></label><label>Incident created from<input aria-label="Incident created from" type="date" value={from} onChange={(event) => { setPeriod("Custom"); setFrom(event.target.value); }} /></label><label>Through<input aria-label="Incident created through" type="date" value={to} min={from} onChange={(event) => { setPeriod("Custom"); setTo(event.target.value); }} /></label></div>
    {loading && <p className="report-message" role="status">Loading report data…</p>}
    {error && <div className="report-message report-error" role="alert"><p>{error}</p><button className="button secondary" onClick={() => setRevision((value) => value + 1)}>Retry</button></div>}
    {data && <div hidden={loading || !!error}><ReportsContent data={data} /></div>}
  </div>;
}

/** The production report body also supports the isolated local browser preview. */
/** Tasks behind one chart point. Profile tasks show turns and their band outliers; landscape tasks show follow-ups. */
interface TaskSelection { title: string; description: string; tasks: ReportsResponse["runs"]; turns?: boolean; outliers?: Map<string, string[]> }
const tabs = [["overview", "Overview"], ["landscape", "Model landscape"], ["profile", "Complexity profile"]] as const;

export function ReportsContent({ data }: { data: ReportsResponse }) {
  const [tab, setTab] = useState<typeof tabs[number][0]>("overview");
  const [filters, setFilters] = useState<ReportFilters>({});
  const [group, setGroup] = useState<ReportGroup>("date");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("cost");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<TaskSelection>();
  const [profileSettings, setProfileSettings] = useState<ProfileSettings>({ scheme: "tiers", statistic: "median", showTasks: true });
  const [taskPage, setTaskPage] = useState(0);
  const [landscapePage, setLandscapePage] = useState(0);
  const [methodology, setMethodology] = useState(false);
  const options = useMemo(() => {
    const unique = (entries: Array<[string, string]>) => [...new Map(entries)].map(([value, label]) => ({ value, label: label || value || "Unknown" })).sort((a, b) => a.label.localeCompare(b.label));
    return {
      source: unique(data.incidents.map((incident) => [incident.sourceId, `${incident.sourceLabel}${incident.sourceLabel !== incident.sourceId ? ` · ${incident.sourceId}` : ""}`])),
      repository: unique([...data.incidents.map((incident) => [incident.repository, incident.repository] as [string, string]), ...data.runs.map((run) => [run.repository, run.repository] as [string, string])]),
      device: unique(data.runs.map((run) => [run.deviceId, run.deviceLabel || run.deviceId])),
      complexity: ["low", "medium", "high", "xhigh"].map((value) => ({ value, label: ({ low: "Low · <150", medium: "Medium · 150–599", high: "High · 600–1,999", xhigh: "XHigh · 2,000+" })[value]! })),
    };
  }, [data]);
  // Efforts each model actually ran with; sessions without a reported effort appear as Unknown.
  const routes = useMemo(() => {
    const efforts = new Map<string, Set<string>>();
    for (const session of data.runs.flatMap((run) => run.sessions)) {
      if (!efforts.has(session.modelId)) efforts.set(session.modelId, new Set());
      efforts.get(session.modelId)!.add(session.effort ?? "");
    }
    const order = (effort: string) => effort ? effortMarker(effort).order : 9;
    return [...efforts].sort(([a], [b]) => a.localeCompare(b)).map(([model, values]) => ({ model, efforts: [...values].sort((a, b) => order(a) - order(b) || a.localeCompare(b)) }));
  }, [data.runs]);
  const filtered = useMemo(() => filterReports(data, filters), [data, filters]);
  const includeSession = useMemo(() => routeIncludes(filters.route), [filters.route]);
  const metrics = useMemo(() => summarizeReports(filtered.incidents, filtered.runs, includeSession), [filtered, includeSession]);
  const landscape = useMemo(() => landscapePoints(filtered.runs, filters), [filtered.runs, filters]);
  // Colors follow the model across filters, so slots come from every comparable model in the loaded cohort.
  const landscapeModels = useMemo(() => [...new Set(landscapePoints(data.runs, {}).points.map((point) => point.model))].sort(), [data.runs]);
  const incidentTitles = useMemo(() => new Map(data.incidents.map((incident) => [incident.id, incident.title])), [data.incidents]);
  const groups = useMemo(() => groupedReports(filtered.incidents, filtered.runs, group, includeSession), [filtered, group, includeSession]);
  const modelRows = useMemo(() => groupedReports(filtered.incidents, filtered.runs, "model", includeSession).sort((a, b) => b.cost - a.cost), [filtered, includeSession]);
  const dateRows = useMemo(() => groupedReports(filtered.incidents, filtered.runs, "date", includeSession).sort((a, b) => a.label.localeCompare(b.label)), [filtered, includeSession]);
  const rows = groups.filter((row) => row.label.toLowerCase().includes(search.toLowerCase())).sort((a, b) => sort === "label" ? a.label.localeCompare(b.label) : sort === "incidents" ? b.incidents - a.incidents : sort === "merged" ? b.merged - a.merged : sort === "followUps" ? b.followUps - a.followUps : b.cost - a.cost);
  const pageCount = Math.max(1, Math.ceil(rows.length / 20));
  const currentPage = Math.min(page, pageCount - 1);
  const landscapePageCount = Math.max(1, Math.ceil(landscape.points.length / 20));
  const currentLandscapePage = Math.min(landscapePage, landscapePageCount - 1);
  const changeFilter = (key: FilterKey, values: string[] | undefined) => { setFilters((current) => ({ ...current, [key]: values })); setPage(0); setLandscapePage(0); };
  const profileRuns = useMemo(() => profileCohort(data, filters), [data, filters]);
  const profileRouteOptions = useMemo(() => profileRoutes(profileRuns), [profileRuns]);
  const profileRoute = defaultRoute(profileRouteOptions, profileSettings.route, filters.route);
  const openTasks = (selection: TaskSelection) => { setSelected(selection); setTaskPage(0); };
  const openPoint = (point: LandscapePoint) => openTasks({ title: `${point.model} · ${point.effort}`, description: "Exact investigations contributing equally to this point", tasks: point.tasks });
  return <>
    <div className="report-tabs" aria-label="Report view">{tabs.map(([value, label]) => <button key={value} className={tab === value ? "active" : ""} aria-pressed={tab === value} onClick={() => setTab(value)}>{label}</button>)}</div>
    <div className="report-filters">{(["source", "repository", "device"] as const).map((key) => <ReportFilter key={key} label={filterLabels[key]} options={options[key]} selected={filters[key]} onChange={(values) => changeFilter(key, values)} />)}{tab !== "profile" && <ModelEffortFilter routes={routes} selected={filters.route} onChange={(values) => changeFilter("route", values)} />}{tab === "landscape" && <ReportFilter label={filterLabels.complexity} options={options.complexity} selected={filters.complexity} onChange={(values) => changeFilter("complexity", values)} />}<button className="button secondary" disabled={!Object.values(filters).some((value) => value !== undefined)} onClick={() => { setFilters({}); setPage(0); setLandscapePage(0); }}>Clear filters</button></div>
    <div className="report-context"><span>Incident creation cohort (first-seen, UTC) · lifetime outcomes as of {new Date(data.generatedAt).toLocaleString()}</span><Tooltip content="Metric definitions and data coverage" placement="bottom"><button className="icon-button" aria-label="Metric definitions and data coverage" onClick={() => setMethodology(true)}><Info size={16} /></button></Tooltip></div>
    {data.coverage.truncated && <p className="report-message report-error" role="status">Report coverage is limited to {data.coverage.incidentLimit.toLocaleString()} incidents and {data.coverage.runLimit.toLocaleString()} runs. Narrow the date range before comparing totals.</p>}
    {tab === "profile" ? <ComplexityProfileTab runs={profileRuns} routes={profileRouteOptions} settings={{ ...profileSettings, route: profileRoute }} onSettings={(changes) => setProfileSettings((current) => ({ ...current, route: profileRoute, ...changes }))}
      taskTitle={(task) => incidentTitles.get(task.incidentId) ?? task.id}
      onOpenBand={(band, title) => openTasks({ title, description: "Comparable investigations in this complexity band", tasks: band.tasks, turns: true, outliers: band.outliers })} />
    : tab === "overview" ? <>
      <div className="report-metrics">
        <Metric label="Estimated investigation spend" value={metrics.pricedSessions ? money(metrics.cost) : "—"} detail={`${metrics.completeCostRuns}/${metrics.runs} runs with complete cost${metrics.unpricedSessions ? ` · ${metrics.unpricedSessions} unpriced sessions` : ""}`} />
        <Metric label="Incidents" value={metrics.incidents.toLocaleString()} detail={`${metrics.runs} investigations`} />
        <Metric label="PRs merged" value={metrics.merged.toLocaleString()} detail="Distinct linked pull requests" />
        <Metric label="Follow-ups" value={metrics.knownFollowUps ? metrics.followUps.toLocaleString() : "—"} detail={`${metrics.completeFollowUps}/${metrics.runs} runs with complete history`} />
        <Metric label="Investigation to merge" value={duration(metrics.mergeTime)} detail={`Mean · ${metrics.timedMerges}/${metrics.merged} merged PRs with timing`} />
      </div>
      {!filtered.incidents.length ? <div className="report-empty"><h2>No incidents match these filters</h2><p>Broaden the date range or select more filter values.</p></div> : <div className="report-charts">
        <section className="report-chart-panel"><h2>Spend by actual model</h2><div className="report-bars">{modelRows.length ? modelRows.map((row) => <div className="report-bar-row" key={row.label}><span>{row.label}</span><div className="report-bar-track"><div style={{ width: `${Math.max(0, row.cost / Math.max(0.01, ...modelRows.map((item) => item.cost)) * 100)}%` }} /></div><strong>{row.pricedSessions ? money(row.cost) : "—"}</strong></div>) : <p className="report-caption">No model cost data is available for this cohort.</p>}</div></section>
        <section className="report-chart-panel"><h2>Cost by incident creation date</h2><p className="report-caption">Scale: $0–{money(Math.max(0, ...dateRows.map((row) => row.cost)))}</p><div className="report-date-chart" role="img" aria-label="Estimated lifetime investigation cost grouped by incident creation date"><svg viewBox="0 0 600 160" preserveAspectRatio="none"><line x1="0" x2="600" y1="146" y2="146" className="report-chart-axis" />{dateRows.map((row, index) => { const barWidth = 600 / Math.max(1, dateRows.length), height = row.cost / Math.max(0.01, ...dateRows.map((item) => item.cost)) * 130; return <rect key={row.label} x={index * barWidth + 1} y={146 - height} width={Math.max(1, barWidth - 2)} height={height} fill="var(--accent)" />; })}</svg></div><div className="report-chart-range"><span>{dateRows[0]?.label}</span><span>{dateRows.at(-1)?.label}</span></div><p className="report-caption">Lifetime spend belongs to each incident cohort, not the date it was incurred.</p></section>
      </div>}
      <section className="report-table-section"><div className="report-section-heading"><h2>Cohort breakdown</h2><div className="report-actions"><label>Group by<select aria-label="Group report by" value={group} onChange={(event) => { setGroup(event.target.value as ReportGroup); setPage(0); }}>{(["date", "source", "repository", "device"] as ReportGroup[]).map((value) => <option key={value} value={value}>{value === "repository" ? "Repository" : value[0]!.toUpperCase() + value.slice(1)}</option>)}</select></label><label>Sort<select aria-label="Sort report by" value={sort} onChange={(event) => { setSort(event.target.value); setPage(0); }}><option value="cost">Highest spend</option><option value="incidents">Most incidents</option><option value="merged">Most merges</option><option value="followUps">Most follow-ups</option><option value="label">Name / date</option></select></label></div></div>
        <label className="report-search">Find a group<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder="Search this breakdown" /></label>
        <div className="report-table-scroll"><table className="report-table"><thead><tr><th scope="col">{group}</th><th scope="col">Incidents</th><th scope="col">Investigations</th><th scope="col">Spend</th><th scope="col">Merged PRs</th><th scope="col">Follow-ups</th><th scope="col">To merge</th></tr></thead><tbody>{rows.slice(currentPage * 20, currentPage * 20 + 20).map((row) => <tr key={row.key}><th scope="row">{row.label}</th><td>{row.incidents}</td><td>{row.runs}</td><td>{row.pricedSessions ? money(row.cost) : "—"}</td><td>{row.merged}</td><td>{row.knownFollowUps ? row.followUps : "—"}{row.completeFollowUps < row.runs && <small>Partial</small>}</td><td>{duration(row.mergeTime)}{row.timedMerges < row.merged && <small>{row.timedMerges}/{row.merged} with timing</small>}</td></tr>)}</tbody></table>{!rows.length && <p className="report-message">No matching groups.</p>}</div>
        <Pagination page={currentPage} count={pageCount} total={rows.length} onPage={setPage} />
        <p className="report-caption">Shared investigations are allocated to their selected primary incident, or the first selected combined member. An incident or PR may involve multiple devices or repositories; those outcome row counts are not additive.</p>
      </section>
    </> : <>
      <div className="report-landscape-summary"><strong>{landscape.points.length} model / effort combinations · {landscape.points.reduce((sum, point) => sum + point.tasks.length, 0)} eligible tasks</strong><span>{landscape.exclusions.reduce((sum, item) => sum + item.count, 0)} investigations excluded</span></div>
      <section className="report-chart-panel">{landscape.points.length ? <Suspense fallback={<p className="report-message" role="status">Loading 3D chart…</p>}><ModelLandscape points={landscape.points} models={landscapeModels} taskTitle={(task) => incidentTitles.get(task.incidentId) ?? task.id} onSelect={openPoint} /></Suspense> : <div className="report-empty"><h2>No comparable tasks yet</h2><p>Comparisons need one merged PR, one observed model and effort, and complete change-size, cost and follow-up coverage.</p></div>}</section>
      {!!landscape.exclusions.length && <details className="report-coverage"><summary>Excluded investigations and coverage</summary><ul>{landscape.exclusions.map((item) => <li key={item.reason}><strong>{item.count}</strong> {item.reason}</li>)}</ul></details>}
      <div className="report-table-scroll"><table className="report-table"><caption>Exact model comparisons · select a row’s tasks to inspect the evidence</caption><thead><tr><th scope="col">Model / effort</th><th scope="col">Tasks</th><th scope="col">Mean complexity</th><th scope="col">Mean cost</th><th scope="col">Mean follow-ups</th><th scope="col">Total cost</th></tr></thead><tbody>{[...landscape.points].sort((a, b) => a.model.localeCompare(b.model) || a.effort.localeCompare(b.effort)).slice(currentLandscapePage * 20, currentLandscapePage * 20 + 20).map((point) => <tr key={point.key}><th scope="row">{point.model}<small>{point.effort}</small></th><td><button className="button secondary" onClick={() => openPoint(point)} aria-label={`View ${point.tasks.length} tasks for ${point.model} ${point.effort}`}>{point.tasks.length} tasks</button>{point.tasks.length < 5 && <small>Small sample</small>}</td><td>{decimal(point.complexity)}<small>{Math.min(...point.tasks.map((task) => task.complexity!.score))}–{Math.max(...point.tasks.map((task) => task.complexity!.score))} range</small></td><td>{money(point.cost)}</td><td>{decimal(point.followUps)}</td><td>{money(point.cost * point.tasks.length)}</td></tr>)}</tbody></table></div>
      <Pagination page={currentLandscapePage} count={landscapePageCount} total={landscape.points.length} onPage={setLandscapePage} />
      <p className="report-caption">Retained change size is a provisional task-size proxy. These completed-task comparisons do not measure model success rate.</p>
    </>}
    <Dialog open={methodology} title="Metric definitions and coverage" onClose={() => setMethodology(false)}><div className="report-methodology"><h3>Time and cost</h3><p>Incident creation date uses first-seen time. Dates use UTC calendar boundaries. Last Week is the previous Monday–Sunday; Last Month, Last Quarter and Last Year are the previous complete calendar periods. MTD and YTD include today. Outcomes and estimated API spend include the lifetime of those investigations through this snapshot. Spend uses reported actual model sessions and excludes model recommendation cost. Unknown prices are not zero; totals include only priced sessions.</p><p>Merged PR totals use the recorded MERGED status, including older PRs without a retained merge timestamp. Timing coverage is reported separately. Investigation to merge is the average elapsed time from the earliest selected investigation start to each distinct PR’s merge timestamp. It is not PR-open-to-merge time.</p><h3>Follow-ups</h3><p>All additional submitted prompts count together, including operator instructions and automated fixes. Incomplete history is marked partial. Model changes do not split or reassign a run’s follow-up count.</p><h3>Complexity v1 · retained change size</h3><p>Added lines + removed lines + 25 × files touched. Low: 0–149; Medium: 150–599; High: 600–1,999; XHigh: 2,000+. Retained Hub manifests may predate merge; this is not a guaranteed final merged diff. Generated files and lockfiles may be included. Missing diff coverage is excluded from comparison.</p><h3>Comparison eligibility</h3><p>One model and effort combination in retained observations, one merged PR with a unique investigation owner, and complete cost and follow-up coverage. The same tasks contribute equally to all three averages. Complexity filters apply to individual tasks before averaging. Mixed or unknown routes and missing evidence are excluded, with counts shown. Samples below five are flagged.</p><h3>Complexity profile</h3><p>One exact model and reasoning effort, using the same comparable tasks as the model landscape. The shared date, source, repository and device filters apply; the profile ignores the multi-select model / effort and complexity filters. A run that used the selected model without a reported effort is not attributed to any effort.</p><p>Bands use the integer complexity v1 score, each including its lower bound and excluding its upper bound. The four v1 tiers are the default. The ten fixed bands split them at 50, 100, 300, 1,000, 4,000 and 8,000: 0–49, 50–99, 100–149, 150–299, 300–599, 600–999, 1,000–1,999, 2,000–3,999, 4,000–7,999 and 8,000+. Every scored task touches at least one file, so the lowest possible score is 25. Bands are fixed and do not adapt to the data.</p><p>Turns are submitted prompts: the initial prompt plus every follow-up before merge (follow-ups + 1). They are not internal model requests or tool calls. Cost is the run's estimated API list price for its priced sessions. Each band's point is the median (default) or mean change size, cost and turns of its tasks. The table also shows means, ranges and, from {smallSample} tasks, the interquartile range. Within those bands, a task beyond 1.5 × IQR from the quartiles is marked an outlier. Outliers are flagged, not removed. A $0 cost is shown as recorded. Empty bands are listed but not plotted. Unmerged, failed and incomplete runs are counted as exclusions rather than plotted. Bands differ in more than size, so this view shows observed associations, not causes.</p>{data.coverage.notes.length > 0 && <><h3>Available evidence</h3><ul>{data.coverage.notes.map((note) => <li key={note}>{note}</li>)}</ul></>}</div></Dialog>
    <Dialog open={!!selected} title={selected?.title ?? "Contributing tasks"} description={selected?.description} onClose={() => setSelected(undefined)}>{selected && <><div className="report-table-scroll"><table className="report-table"><thead><tr><th>Investigation</th><th>Complexity</th><th>Cost</th><th>{selected.turns ? "Turns" : "Follow-ups"}</th><th>Changes</th></tr></thead><tbody>{selected.tasks.slice(taskPage * 10, taskPage * 10 + 10).map((task) => <tr key={task.id}><th scope="row"><Link to={`/runs/${encodeURIComponent(task.id)}?tab=changes`}>{incidentTitles.get(task.incidentId) ?? task.id}</Link><small>{task.repository}</small>{selected.outliers?.has(task.id) && <small>Outlier: {selected.outliers.get(task.id)!.join(", ")}</small>}</th><td>{task.complexity!.score}<small>{task.complexity!.band}</small></td><td>{money(task.costUsd!)}</td><td>{selected.turns ? <>{turnsOf(task)}<small>{task.followUps} {task.followUps === 1 ? "follow-up" : "follow-ups"}</small></> : task.followUps}</td><td>+{task.complexity!.additions} / −{task.complexity!.deletions}<small>{task.complexity!.files} files · retained {new Date(task.complexity!.capturedAt).toLocaleDateString()}</small></td></tr>)}</tbody></table></div><Pagination page={taskPage} count={Math.max(1, Math.ceil(selected.tasks.length / 10))} total={selected.tasks.length} onPage={setTaskPage} /></>}</Dialog>
  </>;
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <div className="report-metric"><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>;
}
function Pagination({ page, count, total, onPage }: { page: number; count: number; total: number; onPage(page: number): void }) {
  return <div className="report-pagination"><span>{total.toLocaleString()} rows</span><div className="report-actions"><button className="button secondary" disabled={page === 0} onClick={() => onPage(page - 1)}>Previous</button><span>{page + 1} / {count}</span><button className="button secondary" disabled={page >= count - 1} onClick={() => onPage(page + 1)}>Next</button></div></div>;
}
