import type {
  MonitorSourceDefinition,
  SourceHealth,
} from "@faultline/contracts";
import type { MonitorTarget } from "../../api.js";
import type { HubSourceSummary } from "../../api-hub-sources.js";

export interface SourceTargetView {
  monitorId: string;
  target?: MonitorTarget;
  health?: Omit<SourceHealth, "label">;
}

export interface SourceView {
  definition?: MonitorSourceDefinition;
  health: SourceHealth;
  targets: SourceTargetView[];
  unmanaged: boolean;
  hub?: HubSourceSummary;
}

export function hubSourceView(source: HubSourceSummary): SourceView {
  return {
    health: {
      id: source.id,
      label: source.label,
      status: source.status,
      detail: source.detail,
      ...(source.lastActivityAt
        ? { lastActivityAt: source.lastActivityAt }
        : {}),
    },
    targets: [],
    unmanaged: false,
    hub: source,
  };
}

export type ImplementedSourceDefinition = Extract<
  MonitorSourceDefinition,
  { adapterId: "pm2" | "flat-file" | "app-insights" }
>;
export type ImplementedSourceAdapterId =
  ImplementedSourceDefinition["adapterId"];

export const implementedAdapters: Array<{
  id: ImplementedSourceAdapterId;
  label: string;
}> = [
  { id: "pm2", label: "PM2" },
  { id: "flat-file", label: "Flat files" },
  { id: "app-insights", label: "App Insights / Log Analytics" },
];

export const deferredAdapters: Array<{
  id: Exclude<
    MonitorSourceDefinition["adapterId"],
    ImplementedSourceAdapterId
  >;
  label: string;
}> = [
  { id: "systemd-journal", label: "systemd journal" },
  { id: "windows-event-log", label: "Windows Event Log" },
  { id: "macos-unified-log", label: "macOS unified logging" },
  { id: "container", label: "Container logs" },
];

export function mergeSources(
  definitions: MonitorSourceDefinition[],
  targets: MonitorTarget[],
): SourceView[] {
  const desiredIds = new Set(definitions.map((definition) => definition.id));
  const desired = definitions.map((definition) =>
    desiredSourceView(definition, targets));
  const unmanagedIds = new Set(
    targets.flatMap((target) =>
      target.sourceHealth
        .filter((source) => !desiredIds.has(source.id))
        .map((source) => source.id)),
  );
  const unmanaged = [...unmanagedIds].map((sourceId) =>
    unmanagedSourceView(sourceId, targets));
  return [...desired, ...unmanaged];
}

export function configurationState(
  target: MonitorTarget,
): "applied" | "pending" | "rejected" {
  if (
    target.rejectedRevisionId
    && target.rejectedRevisionId === target.desiredRevisionId
  ) {
    return "rejected";
  }
  return target.appliedRevisionId === target.desiredRevisionId
    ? "applied"
    : "pending";
}

export function isImplementedAdapter(
  value: MonitorSourceDefinition["adapterId"],
): value is ImplementedSourceAdapterId {
  return value === "pm2"
    || value === "flat-file"
    || value === "app-insights";
}

export function isImplementedSource(
  value: MonitorSourceDefinition | undefined,
): value is ImplementedSourceDefinition {
  return Boolean(value && isImplementedAdapter(value.adapterId));
}

export function sourceDetails(source: ImplementedSourceDefinition): string {
  return source.adapterId === "pm2"
    ? source.processNames.join("\n")
    : source.adapterId === "flat-file"
      ? source.paths.join("\n")
      : source.workspaceId;
}

export function splitLines(value: string): string[] {
  return value
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function desiredSourceView(
  definition: MonitorSourceDefinition,
  targets: MonitorTarget[],
): SourceView {
  const targetViews = definition.monitorAgentIds.map((monitorId) => {
    const target = targets.find((candidate) => candidate.id === monitorId);
    return {
      monitorId,
      target,
      health: target?.sourceHealth.find((source) =>
        source.id === definition.id),
    };
  });
  const statuses = targetViews.map((view) =>
    observedStatus(definition, view));
  const status = aggregateStatus(statuses);
  const lastActivityAt = latestActivity(targetViews);
  return {
    definition,
    targets: targetViews,
    unmanaged: false,
    health: {
      id: definition.id,
      label: definition.label,
      status,
      detail: aggregateDetail(definition, targetViews, statuses),
      ...(lastActivityAt ? { lastActivityAt } : {}),
    },
  };
}

function unmanagedSourceView(
  sourceId: string,
  targets: MonitorTarget[],
): SourceView {
  const targetViews = targets.flatMap((target) => {
    const health = target.sourceHealth.find((source) =>
      source.id === sourceId);
    return health ? [{ monitorId: target.id, target, health }] : [];
  });
  const statuses = targetViews.map((view) => view.health!.status);
  const lastActivityAt = latestActivity(targetViews);
  return {
    targets: targetViews,
    unmanaged: true,
    health: {
      id: sourceId,
      label: sourceId,
      status: aggregateStatus(statuses),
      detail:
        `Observed on ${targetViews.length} monitor${targetViews.length === 1 ? "" : "s"} but absent from current desired state.`,
      ...(lastActivityAt ? { lastActivityAt } : {}),
    },
  };
}

function observedStatus(
  definition: MonitorSourceDefinition,
  view: SourceTargetView,
): SourceHealth["status"] {
  if (!definition.enabled) return "disabled";
  if (!view.target || view.target.status === "offline") return "offline";
  if (view.target.rejectedRevisionId === view.target.desiredRevisionId) {
    return "offline";
  }
  return view.health?.status ?? "idle";
}

function aggregateStatus(
  statuses: SourceHealth["status"][],
): SourceHealth["status"] {
  for (const status of [
    "offline",
    "paused",
    "disabled",
    "idle",
    "online",
  ] as const) {
    if (statuses.includes(status)) return status;
  }
  return "idle";
}

function aggregateDetail(
  definition: MonitorSourceDefinition,
  views: SourceTargetView[],
  statuses: SourceHealth["status"][],
): string {
  if (!definition.enabled) return "Disabled by broker desired state.";
  if (!views.length) return "No target monitor is configured.";
  if (views.length === 1) {
    const view = views[0]!;
    if (!view.target) return `Target monitor ${view.monitorId} is unavailable.`;
    if (view.target.rejectedRevisionId === view.target.desiredRevisionId) {
      return view.target.rejectionReason
        ?? "The target monitor rejected the current desired state.";
    }
    return view.health?.detail
      ?? (view.target.status === "pending"
        ? "Waiting for monitor activation."
        : "Waiting for target monitor observation.");
  }
  const counts = new Map<SourceHealth["status"], number>();
  for (const status of statuses) {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([status, count]) => `${count} ${status}`)
    .join(" · ");
}

function latestActivity(views: SourceTargetView[]): string | undefined {
  return views
    .flatMap((view) => view.health?.lastActivityAt
      ? [view.health.lastActivityAt]
      : [])
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0];
}
