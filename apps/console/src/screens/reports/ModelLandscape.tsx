import { useMemo, useState } from "react";
import type { ReportRun } from "../../api-reports.js";
import { LandscapeChart, useTheme, type ChartAxis, type ChartPoint } from "./LandscapeChart.js";
import { effortLabel, effortMarker, modelColor, modelSlots, pointSummary } from "./landscape-format.js";
import type { LandscapePoint } from "./report-data.js";

const axes: Record<"x" | "y" | "z", ChartAxis> = {
  x: { titles: ["Mean change size", "Change size"], format: "complexity" },
  y: { titles: ["Mean cost / task", "Cost / task"], format: "cost" },
  z: { titles: ["Mean follow-ups / task", "Follow-ups"], format: "followUps", tickTarget: 3 },
};

export function ModelLandscape({ points, models, taskTitle, onSelect }: {
  points: LandscapePoint[];
  /** Stable model order that fixes each model's color across filters. */
  models: string[];
  taskTitle(task: ReportRun): string;
  onSelect(point: LandscapePoint): void;
}) {
  const theme = useTheme();
  const [legendModel, setLegendModel] = useState<string>();
  const colorOf = (model: string) => modelColor(model, models, theme);
  const byKey = useMemo(() => new Map(points.map((point) => [point.key, point])), [points]);
  const chartPoints = useMemo((): ChartPoint[] => points.map((point) => ({
    key: point.key, x: point.complexity, y: point.cost, z: point.followUps, color: modelColor(point.model, models, theme), shape: effortMarker(point.effort).shape,
    label: {
      ariaLabel: `${point.model}, ${effortLabel(point.effort)} effort: ${point.tasks.length} tasks, mean change size ${Math.round(point.complexity)}, mean cost $${point.cost.toFixed(2)}, ${point.followUps.toFixed(1)} follow-ups. Open tasks.`,
      content: <><i style={{ background: modelColor(point.model, models, theme) }} aria-hidden="true" />{point.model}<span>· {effortLabel(point.effort)}</span></>,
    },
  })), [points, models, theme]);
  const emphasized = useMemo(() => legendModel === undefined ? undefined
    : new Set(points.filter((point) => point.model === legendModel || (legendModel === "" && models.indexOf(point.model) >= modelSlots)).map((point) => point.key)), [legendModel, points, models]);

  const legendModels = [...new Set(points.map((point) => point.model))].sort((a, b) => models.indexOf(a) - models.indexOf(b));
  const hasOther = legendModels.some((model) => models.indexOf(model) >= modelSlots || models.indexOf(model) < 0);
  const efforts = [...new Set(points.map((point) => point.effort))].sort((a, b) => effortMarker(a).order - effortMarker(b).order || a.localeCompare(b));

  return <LandscapeChart points={chartPoints} axes={axes} title="Model landscape" subtitle="Each point is one model at one effort, averaged over the same merged tasks"
    viewLabels={{ front: "Cost × size", top: "Follow-ups × size" }} ideal emphasized={emphasized}
    ariaLabel="Model comparison: mean change size, mean cost and mean follow-ups by model and effort"
    onSelect={(key) => { const point = byKey.get(key); if (point) onSelect(point); }}
    card={(key) => {
      const point = byKey.get(key);
      if (!point) return undefined;
      const summary = pointSummary(point, taskTitle);
      return <>
        <strong><i style={{ background: colorOf(point.model) }} aria-hidden="true" />{summary.title}</strong>
        <p>{summary.tasks} merged {summary.tasks === 1 ? "task" : "tasks"}{summary.smallSample && <em>Small sample</em>}</p>
        <dl>
          <dt>Change size</dt><dd>{summary.complexity}{summary.bands && <small>{summary.bands}</small>}</dd>
          <dt>Cost / task</dt><dd>{summary.cost}</dd>
          <dt>Follow-ups</dt><dd>{summary.followUps}</dd>
          <dt>Repositories</dt><dd>{summary.repositories}</dd>
          <dt>Tasks</dt><dd className="landscape-card-tasks">{summary.examples.map((title, index) => <small key={index}>{title}</small>)}{summary.more > 0 && <small>+{summary.more} more</small>}</dd>
        </dl>
        <p className="landscape-card-hint">Click for every task and its evidence</p>
      </>;
    }}>
    <div className="landscape-legend">
      <div><span className="landscape-legend-heading">Model · color</span>{legendModels.filter((model) => models.indexOf(model) >= 0 && models.indexOf(model) < modelSlots).map((model) => <span key={model} className="landscape-legend-item" onMouseEnter={() => setLegendModel(model)} onMouseLeave={() => setLegendModel(undefined)}><i style={{ background: colorOf(model) }} />{model}</span>)}{hasOther && <span className="landscape-legend-item" onMouseEnter={() => setLegendModel("")} onMouseLeave={() => setLegendModel(undefined)}><i style={{ background: modelColor("", [], theme) }} />Other models</span>}</div>
      <div><span className="landscape-legend-heading">Effort · shape</span>{efforts.map((effort) => <span key={effort} className="landscape-legend-item"><b aria-hidden="true">{effortMarker(effort).glyph}</b>{effortLabel(effort)}</span>)}</div>
      <div><span className="landscape-legend-heading">Axes</span><span>Change size (lines ± + 25 per file) grows from the near corner</span><span>Cost per task is $0 at the top</span><span>Follow-ups are 0 at the front</span><span>◎ Ideal: large changes, few follow-ups, low cost</span></div>
    </div>
  </LandscapeChart>;
}
