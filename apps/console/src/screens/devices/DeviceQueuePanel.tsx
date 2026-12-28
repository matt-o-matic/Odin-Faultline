import { Link } from "react-router-dom";
import type { RunRecord } from "../../api.js";
import { relativeTime, StateBadge } from "../../components/ui.js";
import { runRoute } from "../runs/RunAssignment.js";
import { queueCounts, queueLabel, queueStationId, type RunQueue } from "./run-queue.js";

/**
 * Every run waiting for a station or working on one. The summary shows the
 * totals; opening it lists the runs by station, with a link to each incident.
 */
export function DeviceQueuePanel({ queue, stationLabel }: {
  queue: RunQueue;
  stationLabel(stationId: string): string;
}) {
  const { data, error } = queue;
  const runs = data?.items ?? [];
  const summary = error
    ? "Queue unavailable"
    : !data
      ? "Loading…"
      : runs.length === 0
        ? "Nothing running or queued"
        : queueLabel(queueCounts(runs));
  const queuedOrder = runs.filter((run) => run.state === "queued").map((run) => run.id);
  const groups = new Map<string, RunRecord[]>();
  for (const run of runs) {
    const key = queueStationId(run) ?? "";
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const ordered = [...groups.entries()].sort(([left], [right]) =>
    !left ? 1 : !right ? -1 : stationLabel(left).localeCompare(stationLabel(right)));
  return (
    <details className="device-queue">
      <summary>
        <strong>Run queue</strong>
        <span className="device-queue-counts">{summary}</span>
      </summary>
      {error && (
        <p className="form-error" role="alert">
          {error}
          <button className="button secondary" onClick={() => void queue.refresh("manual")}>Retry</button>
        </p>
      )}
      {ordered.map(([stationId, stationRuns]) => (
        <section className="device-queue-group" key={stationId || "unassigned"} aria-label={stationId ? stationLabel(stationId) : "Waiting for a station"}>
          <h3>
            {stationId ? stationLabel(stationId) : "Waiting for a station"}
            <span className="device-queue-counts">{queueLabel(queueCounts(stationRuns))}</span>
          </h3>
          <ol className="device-queue-list">
            {[...stationRuns]
              .sort((left, right) => Number(left.state === "queued") - Number(right.state === "queued"))
              .map((run) => {
                const position = queuedOrder.indexOf(run.id);
                return <QueueItem key={run.id} run={run} position={position >= 0 ? position + 1 : undefined} />;
              })}
          </ol>
        </section>
      ))}
      {data && data.total > runs.length && (
        <p className="device-queue-more">Showing the first {runs.length} of {data.total} runs.</p>
      )}
    </details>
  );
}

function QueueItem({ run, position }: { run: RunRecord; position?: number }) {
  const route = runRoute(run);
  const details = [
    position ? `#${position} in queue` : undefined,
    run.pendingEngineFollowUp ? "follow-up queued" : undefined,
    route.modelId,
    route.reasoningEffort ? `${route.reasoningEffort} effort` : undefined,
    `updated ${relativeTime(run.lastActivityAt ?? run.updatedAt)}`,
  ].filter(Boolean).join(" · ");
  const incident = encodeURIComponent(run.incident.id);
  return (
    <li className="device-queue-item">
      <Link to={`/incidents/${incident}?section=investigation&run=${encodeURIComponent(run.id)}`}>
        <StateBadge state={run.state} />
        <span>
          <strong>{run.incident.title}</strong>
          <small>{details}</small>
        </span>
      </Link>
    </li>
  );
}
