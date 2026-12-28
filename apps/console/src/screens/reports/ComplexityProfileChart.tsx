import { useMemo } from "react";
import type { ReportRun } from "../../api-reports.js";
import { LandscapeChart, useTheme, type ChartAxis, type ChartPoint } from "./LandscapeChart.js";
import { bandLabel, smallSample, tierName, turnsOf, type BandScheme, type ProfileBand, type ProfileStatistic } from "./complexity-profile.js";
import { effortLabel, effortMarker, money } from "./landscape-format.js";

const decimal = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
/** Ordinal blue ramp from the validated reference palette; the end nearest each surface still clears 2:1. */
const ramps = {
  light: ["#86b6ef", "#6da7ec", "#5598e7", "#3987e5", "#2a78d6", "#256abf", "#1c5cab", "#184f95", "#104281", "#0d366b"],
  dark: ["#184f95", "#1c5cab", "#256abf", "#2a78d6", "#3987e5", "#5598e7", "#6da7ec", "#86b6ef", "#9ec5f4", "#b7d3f6", "#cde2fb"],
};
const pathColor = { light: "#8a8f98", dark: "#7d8594" };
export function bandColor(index: number, count: number, theme: "light" | "dark") {
  const ramp = ramps[theme];
  return ramp[count > 1 ? Math.round(index * (ramp.length - 1) / (count - 1)) : ramp.length - 1]!;
}

const statisticName = { median: "Median", mean: "Mean" } as const;
function chartAxes(statistic: ProfileStatistic): Record<"x" | "y" | "z", ChartAxis> {
  const name = statisticName[statistic];
  return {
    x: { titles: [`${name} change size (score, log scale)`, "Change size (log)"], format: "complexity", log: true },
    y: { titles: [`${name} cost / task (USD)`, "Cost / task"], format: "cost" },
    z: { titles: [`${name} turns / task`, "Turns"], format: "followUps", tickTarget: 3 },
  };
}
const axesByStatistic = { median: chartAxes("median"), mean: chartAxes("mean") };

export function ComplexityProfileChart({ bands, scheme, statistic, showTasks, model, effort, taskTitle, onSelect }: {
  bands: ProfileBand[];
  scheme: BandScheme;
  statistic: ProfileStatistic;
  showTasks: boolean;
  model: string;
  effort: string;
  taskTitle(task: ReportRun): string;
  onSelect(band: ProfileBand): void;
}) {
  const theme = useTheme();
  const populated = useMemo(() => bands.filter((band) => band.tasks.length), [bands]);
  const colors = useMemo(() => new Map(bands.map((band, index) => [band.band.key, bandColor(index, bands.length, theme)])), [bands, theme]);
  const lookup = useMemo(() => {
    const entries = new Map<string, { band: ProfileBand; task?: ReportRun }>();
    for (const band of bands) {
      entries.set(`band:${band.band.key}`, { band });
      for (const task of band.tasks) entries.set(`task:${task.id}`, { band, task });
    }
    return entries;
  }, [bands]);
  const points = useMemo((): ChartPoint[] => {
    const shape = effortMarker(effort).shape;
    const aggregate = populated.map((band): ChartPoint => {
      const label = bandLabel(band.band, scheme), color = colors.get(band.band.key)!;
      return { key: `band:${band.band.key}`, x: band.score![statistic], y: band.cost![statistic], z: band.turns![statistic], color, shape,
        label: {
          ariaLabel: `Complexity ${label}: ${band.tasks.length} ${band.tasks.length === 1 ? "task" : "tasks"}${band.tasks.length < smallSample ? ", small sample" : ""}; ${statistic} change size ${Math.round(band.score![statistic])}, ${statistic} cost ${money(band.cost![statistic])}, ${statistic} turns ${decimal(band.turns![statistic])}. Open tasks.`,
          content: <><i style={{ background: color }} aria-hidden="true" />{label}<span>· n={band.tasks.length}</span></>,
        } };
    });
    const tasks = showTasks ? populated.flatMap((band) => band.tasks.map((task): ChartPoint => ({ key: `task:${task.id}`, x: task.complexity!.score, y: task.costUsd!, z: turnsOf(task), color: colors.get(band.band.key)!, shape: "sphere", detail: true }))) : [];
    return [...tasks, ...aggregate];
  }, [populated, scheme, statistic, showTasks, effort, colors]);
  const path = useMemo(() => populated.length > 1 ? { keys: populated.map((band) => `band:${band.band.key}`), color: pathColor[theme] } : undefined, [populated, theme]);
  const route = `${model} · ${effortLabel(effort)} effort`;

  return <LandscapeChart points={points} axes={axesByStatistic[statistic]} flip={{ x: true, y: true }} path={path}
    title="Cost and turns by complexity" subtitle={`${route} · each labelled point is the ${statistic} of one complexity band${showTasks ? "; small dots are individual tasks" : ""}`}
    viewLabels={{ front: "Cost × size", top: "Turns × size" }}
    ariaLabel={`Complexity profile for ${route}: ${statistic} change size, cost per task and turns per task by complexity band`}
    onSelect={(key) => { const entry = lookup.get(key); if (entry) onSelect(entry.band); }}
    card={(key) => {
      const entry = lookup.get(key);
      if (!entry) return undefined;
      const { band, task } = entry, color = colors.get(band.band.key);
      if (task) {
        const outlier = band.outliers.get(task.id);
        return <>
          <strong><i style={{ background: color }} aria-hidden="true" />{taskTitle(task)}</strong>
          <p>One task · {bandLabel(band.band, scheme)}{outlier && <em>Outlier: {outlier.join(", ")}</em>}</p>
          <dl>
            <dt>Change size</dt><dd>{task.complexity!.score.toLocaleString()}<small>+{task.complexity!.additions} / −{task.complexity!.deletions} · {task.complexity!.files} files</small></dd>
            <dt>Cost</dt><dd>{money(task.costUsd!)}</dd>
            <dt>Turns</dt><dd>{turnsOf(task)}<small>{task.followUps} {task.followUps === 1 ? "follow-up" : "follow-ups"}</small></dd>
            <dt>Repository</dt><dd>{task.repository || "Unknown repository"}</dd>
          </dl>
          <p className="landscape-card-hint">Click for every task in this band</p>
        </>;
      }
      const { cost, turns, score } = band;
      return <>
        <strong><i style={{ background: color }} aria-hidden="true" />Complexity {bandLabel(band.band, scheme)}</strong>
        <p>{band.tasks.length} merged {band.tasks.length === 1 ? "task" : "tasks"}{scheme === "fine" ? ` · within ${tierName(band.band)}` : ""}{band.tasks.length < smallSample && <em>Small sample</em>}</p>
        <dl>
          <dt>Change size</dt><dd>{decimal(score!.median)} median · {decimal(score!.mean)} mean<small>{score!.min.toLocaleString()}–{score!.max.toLocaleString()} observed</small></dd>
          <dt>Cost / task</dt><dd>{money(cost!.median)} median · {money(cost!.mean)} mean<small>{band.tasks.length >= smallSample ? `IQR ${money(cost!.p25)}–${money(cost!.p75)} · ` : ""}range {money(cost!.min)}–{money(cost!.max)}</small></dd>
          <dt>Turns / task</dt><dd>{decimal(turns!.median)} median · {decimal(turns!.mean)} mean<small>range {turns!.min}–{turns!.max}</small></dd>
          <dt>Total cost</dt><dd>{money(band.totalCost)}</dd>
          {(band.outliers.size > 0 || band.zeroCost > 0) && <><dt>Notes</dt><dd>{band.outliers.size > 0 && <small>{band.outliers.size} outlier {band.outliers.size === 1 ? "task" : "tasks"} (1.5 × IQR)</small>}{band.zeroCost > 0 && <small>{band.zeroCost} with $0 recorded cost</small>}</dd></>}
        </dl>
        <p className="landscape-card-hint">Click for every task and its evidence</p>
      </>;
    }}>
    <div className="landscape-legend">
      <div><span className="landscape-legend-heading">Band · color</span>{populated.map((band) => <span key={band.band.key} className="landscape-legend-item"><i style={{ background: colors.get(band.band.key) }} />{bandLabel(band.band, scheme)}</span>)}</div>
      <div><span className="landscape-legend-heading">Markers</span><span><b aria-hidden="true">{effortMarker(effort).glyph}</b> {statisticName[statistic]} of a band (shape = {effortLabel(effort)} effort)</span>{showTasks && <span>● small dot = one task</span>}{populated.length > 1 && <span>Line joins populated bands in order; it does not estimate empty bands</span>}</div>
      <div><span className="landscape-legend-heading">Axes</span><span>Change size grows to the right on a log scale</span><span>Cost per task grows upward from $0</span><span>Turns grow away from the front, from 0</span></div>
    </div>
  </LandscapeChart>;
}
