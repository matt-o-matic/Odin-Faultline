import type { ReportRun } from "../../api-reports.js";
import type { LandscapePoint } from "./report-data.js";

/** Validated categorical order (dataviz reference palette); a model keeps its slot across filters. */
const seriesLight = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#4a3aa7", "#e34948"];
const seriesDark = ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767"];
const otherColor = { light: "#8a8f98", dark: "#7d8594" };
export const modelSlots = seriesLight.length;

export function modelColor(model: string, models: readonly string[], theme: "light" | "dark"): string {
  const index = models.indexOf(model);
  if (index < 0 || index >= modelSlots) return otherColor[theme];
  return (theme === "light" ? seriesLight : seriesDark)[index]!;
}

export type EffortShape = "sphere" | "cone" | "box" | "octahedron" | "icosahedron";
const effortShapes: Record<string, { shape: EffortShape; glyph: string; order: number }> = {
  low: { shape: "sphere", glyph: "●", order: 0 },
  medium: { shape: "cone", glyph: "▲", order: 1 },
  high: { shape: "box", glyph: "■", order: 2 },
  xhigh: { shape: "octahedron", glyph: "◆", order: 3 },
};
export function effortMarker(effort: string): { shape: EffortShape; glyph: string; order: number } {
  return effortShapes[effort.toLowerCase()] ?? { shape: "icosahedron", glyph: "⬢", order: 4 };
}
export const effortLabel = (effort: string) => effort.toLowerCase() === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1);

/** Round an axis maximum up to 1, 2, 2.5 or 5 × 10ⁿ and return evenly spaced ticks from zero. */
export function niceTicks(maximum: number, target = 4): number[] {
  const safe = Number.isFinite(maximum) && maximum > 0 ? maximum : 1;
  const rough = safe / target;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= rough)!;
  const count = Math.max(1, Math.ceil(safe / step - 1e-9));
  return Array.from({ length: count + 1 }, (_, index) => Number((index * step).toPrecision(12)));
}

export const money = (value: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
const decimal = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
export function formatTick(value: number, axis: "complexity" | "cost" | "followUps"): string {
  if (axis === "cost") return value >= 10 ? `$${Math.round(value).toLocaleString()}` : `$${value.toFixed(value % 1 ? 2 : 0)}`;
  return value >= 1000 ? `${decimal(value / 1000)}k` : decimal(value);
}

const range = (values: number[]) => ({ min: Math.min(...values), max: Math.max(...values) });

/** Hover-card facts for one model/effort point, computed from the same tasks as its averages. */
export function pointSummary(point: LandscapePoint, taskTitle: (task: ReportRun) => string) {
  const complexity = range(point.tasks.map((task) => task.complexity?.score ?? 0));
  const followUps = range(point.tasks.map((task) => task.followUps ?? 0));
  const repositories = [...new Set(point.tasks.map((task) => task.repository || "Unknown repository"))].sort();
  const bands = new Map<string, number>();
  for (const task of point.tasks) if (task.complexity) bands.set(task.complexity.band, (bands.get(task.complexity.band) ?? 0) + 1);
  const recent = [...point.tasks].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    title: `${point.model} · ${effortLabel(point.effort)} effort`,
    tasks: point.tasks.length,
    smallSample: point.tasks.length < 5,
    complexity: `${decimal(point.complexity)} avg · ${complexity.min.toLocaleString()}–${complexity.max.toLocaleString()}`,
    bands: ["low", "medium", "high", "xhigh"].filter((band) => bands.has(band)).map((band) => `${bands.get(band)} ${effortLabel(band)}`).join(" · "),
    cost: `${money(point.cost)} avg · ${money(point.cost * point.tasks.length)} total`,
    followUps: `${decimal(point.followUps)} avg · ${followUps.min}–${followUps.max}`,
    repositories: repositories.length > 2 ? `${repositories.slice(0, 2).join(", ")} +${repositories.length - 2}` : repositories.join(", "),
    examples: recent.slice(0, 3).map(taskTitle),
    more: Math.max(0, recent.length - 3),
  };
}
