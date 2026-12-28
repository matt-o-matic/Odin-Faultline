import type {
  MonitorSourceDefinition,
  SourceHealth,
} from "@faultline/contracts";
import {
  formatDate,
  relativeTime,
} from "../../components/ui.js";

type ReportedSourceHealth = Omit<SourceHealth, "label">;

export function SourceObservationStats({
  definition,
  health,
}: {
  definition?: MonitorSourceDefinition;
  health?: ReportedSourceHealth;
}) {
  const pollingSource = definition?.adapterId === "app-insights";
  const nextPoll = definition?.enabled === false
    ? "Disabled"
    : health?.status === "paused"
      ? "Paused"
      : health?.nextPollAt
        ? `${formatDate(health.nextPollAt)} (${relativeTime(health.nextPollAt)})`
        : pollingSource
          ? "Awaiting schedule"
          : definition
            ? "Continuous watch"
            : "Not reported";
  const pollResult = health?.lastPollResultCount === undefined
    ? "Not reported"
    : `${health.lastPollResultCount} result${health.lastPollResultCount === 1 ? "" : "s"}`
      + (health.lastPollNewEventCount === undefined
        ? ""
        : ` · ${health.lastPollNewEventCount} new`);

  return (
    <dl className="source-observation-stats">
      <div>
        <dt>Last event</dt>
        <dd>{health?.lastActivityAt ? formatDate(health.lastActivityAt) : "Not reported"}</dd>
      </div>
      {pollingSource && (
        <>
          <div>
            <dt>Last poll</dt>
            <dd>{health?.lastPolledAt ? formatDate(health.lastPolledAt) : "Not reported"}</dd>
          </div>
          <div>
            <dt>Last result</dt>
            <dd>{pollResult}</dd>
          </div>
        </>
      )}
      <div>
        <dt>{pollingSource ? "Next poll" : "Collection"}</dt>
        <dd>{nextPoll}</dd>
      </div>
    </dl>
  );
}
