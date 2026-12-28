import { lazy, Suspense, useMemo } from "react";
import type { ReportRun } from "../../api-reports.js";
import { bandLabel, bandRange, complexityProfile, smallSample, tierName, type BandScheme, type ProfileBand, type ProfileStatistic, type RouteOption } from "./complexity-profile.js";
import { effortLabel, money } from "./landscape-format.js";

// Three.js loads with the chart, not with the Reports entry.
const ComplexityProfileChart = lazy(() => import("./ComplexityProfileChart.js").then((module) => ({ default: module.ComplexityProfileChart })));

const decimal = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
export interface ProfileSettings { route?: string; scheme: BandScheme; statistic: ProfileStatistic; showTasks: boolean }

export function ComplexityProfileTab({ runs, routes, settings, onSettings, taskTitle, onOpenBand }: {
  /** Runs after the shared date, source, repository and device filters; the route is chosen here. */
  runs: ReportRun[];
  routes: RouteOption[];
  settings: ProfileSettings;
  onSettings(settings: Partial<ProfileSettings>): void;
  taskTitle(task: ReportRun): string;
  onOpenBand(band: ProfileBand, label: string): void;
}) {
  const route = routes.find((option) => option.key === settings.route);
  const profile = useMemo(() => route ? complexityProfile(runs, route, settings.scheme) : undefined, [runs, route, settings.scheme]);
  const models = [...new Set(routes.map((option) => option.model))];
  const routeName = route ? `${route.model} · ${effortLabel(route.effort)}` : "";
  const excluded = profile ? profile.exclusions.reduce((sum, item) => sum + item.count, 0) : 0;
  const open = (band: ProfileBand) => onOpenBand(band, `${routeName} · complexity ${bandLabel(band.band, settings.scheme)}`);

  return <>
    <div className="report-filters profile-controls">
      <label className="profile-route">Model · effort<select aria-label="Model and effort" value={settings.route ?? ""} disabled={!routes.length} onChange={(event) => onSettings({ route: event.target.value })}>
        {!routes.length && <option value="">No model / effort in this cohort</option>}
        {models.map((model) => <optgroup key={model} label={model}>{routes.filter((option) => option.model === model).map((option) => <option key={option.key} value={option.key}>{model} · {effortLabel(option.effort)} — {option.eligible} comparable / {option.involved} runs</option>)}</optgroup>)}
      </select></label>
      <label>Bands<select aria-label="Complexity bands" value={settings.scheme} onChange={(event) => onSettings({ scheme: event.target.value as BandScheme })}><option value="tiers">4 v1 tiers</option><option value="fine">10 fixed bands</option></select></label>
      <label>Statistic<select aria-label="Plotted statistic" value={settings.statistic} onChange={(event) => onSettings({ statistic: event.target.value as ProfileStatistic })}><option value="median">Median</option><option value="mean">Mean</option></select></label>
      <label className="profile-toggle"><input type="checkbox" checked={settings.showTasks} onChange={(event) => onSettings({ showTasks: event.target.checked })} />Show individual tasks</label>
    </div>
    {!route || !profile ? <section className="report-chart-panel"><div className="report-empty"><h2>No model / effort in this cohort</h2><p>No investigation in the selected dates and filters reported an exact model and reasoning effort. Broaden the filters to choose one.</p></div></section> : <>
      <div className="report-landscape-summary"><strong>{routeName} · {profile.eligible} comparable {profile.eligible === 1 ? "task" : "tasks"} of {profile.involved} {profile.involved === 1 ? "investigation" : "investigations"} using this route</strong><span>{excluded} excluded{profile.unknownEffort ? ` · ${profile.unknownEffort} more used ${route.model} with no reported effort` : ""}</span></div>
      <section className="report-chart-panel">{profile.eligible ? <Suspense fallback={<p className="report-message" role="status">Loading 3D chart…</p>}><ComplexityProfileChart bands={profile.bands} scheme={settings.scheme} statistic={settings.statistic} showTasks={settings.showTasks} model={route.model} effort={route.effort} taskTitle={taskTitle} onSelect={open} /></Suspense>
        : <div className="report-empty"><h2>No comparable tasks for {routeName}</h2><p>A task needs one merged PR it alone owns, only this model and effort, complete cost and follow-up history, and retained change-size evidence. The exclusions below show what is missing.</p></div>}</section>
      {(excluded > 0 || profile.unknownEffort > 0) && <details className="report-coverage"><summary>Excluded investigations for this route</summary><ul>
        {profile.exclusions.map((item) => <li key={item.reason}><strong>{item.count}</strong> {item.reason}</li>)}
        {profile.missingComplexity > 0 && <li>Of all {profile.involved} investigations using this route, <strong>{profile.missingComplexity}</strong> {profile.missingComplexity === 1 ? "has" : "have"} no usable change-size evidence, so complexity is unknown.</li>}
        {profile.unknownEffort > 0 && <li><strong>{profile.unknownEffort}</strong> other {profile.unknownEffort === 1 ? "investigation" : "investigations"} used {route.model} without a reported effort. They are not attributed to {effortLabel(route.effort)}.</li>}
      </ul></details>}
      <div className="report-table-scroll"><table className="report-table profile-table"><caption>{routeName} by complexity band · medians with means, spread and sample counts</caption>
        <thead><tr><th scope="col">Complexity band</th><th scope="col">Tasks</th><th scope="col">Change size</th><th scope="col">Cost / task</th><th scope="col">Turns / task</th><th scope="col">Total cost</th></tr></thead>
        <tbody>{profile.bands.map((band) => <tr key={band.band.key}>
          <th scope="row">{settings.scheme === "tiers" ? tierName(band.band) : bandRange(band.band)}<small>{settings.scheme === "tiers" ? `Score ${bandRange(band.band)}` : `${tierName(band.band)} tier`}</small></th>
          <td>{band.tasks.length ? <button className="button secondary" onClick={() => open(band)} aria-label={`View ${band.tasks.length} tasks in complexity ${bandLabel(band.band, settings.scheme)}`}>{band.tasks.length} {band.tasks.length === 1 ? "task" : "tasks"}</button> : "0"}{band.tasks.length > 0 && band.tasks.length < smallSample && <small>Small sample</small>}</td>
          {band.tasks.length ? <>
            <td>{decimal(band.score!.median)}<small>mean {decimal(band.score!.mean)} · {band.score!.min.toLocaleString()}–{band.score!.max.toLocaleString()}</small></td>
            <td>{money(band.cost!.median)}<small>mean {money(band.cost!.mean)}{band.tasks.length >= smallSample ? ` · IQR ${money(band.cost!.p25)}–${money(band.cost!.p75)}` : ""}</small><small>range {money(band.cost!.min)}–{money(band.cost!.max)}{band.zeroCost ? ` · ${band.zeroCost} at $0` : ""}</small></td>
            <td>{decimal(band.turns!.median)}<small>mean {decimal(band.turns!.mean)} · range {band.turns!.min}–{band.turns!.max}</small>{band.outliers.size > 0 && <small>{band.outliers.size} outlier {band.outliers.size === 1 ? "task" : "tasks"}</small>}</td>
            <td>{money(band.totalCost)}</td>
          </> : <td colSpan={4} className="profile-empty-band">No comparable tasks in this band</td>}
        </tr>)}
        <tr><th scope="row">Unknown complexity<small>No usable change evidence</small></th><td>{profile.missingComplexity}</td><td colSpan={4} className="profile-empty-band">Not plotted or banded; counted among the exclusions</td></tr>
        </tbody></table></div>
      <p className="report-caption">Observed values for one exact model and reasoning effort. Bands differ in repository, task type and time as well as size, so differences between bands are associations, not effects of complexity, and this view does not rank models. Turns are submitted prompts: the initial prompt plus every follow-up before merge. Cost is estimated API list price.</p>
    </>}
  </>;
}
