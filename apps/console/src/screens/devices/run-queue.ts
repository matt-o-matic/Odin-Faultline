import { useCallback, useRef, useState } from "react";
import { fetchRuns, type RunListResponse, type RunRecord } from "../../api.js";
import { RefreshGate, type RefreshIntent } from "../../refresh-gate.js";
import { useRevisionRefresh } from "../../revision-refresh.js";
import { useSystem } from "../../system.js";

export interface RunQueue {
  data?: RunListResponse;
  error?: string;
  refresh(intent?: RefreshIntent): Promise<void>;
}

/** Every run waiting for a station or working on one, refreshed on state changes. */
export function useRunQueue(): RunQueue {
  const { revisions } = useSystem();
  const [data, setData] = useState<RunListResponse>();
  const [error, setError] = useState<string>();
  const gate = useRef(new RefreshGate()).current;
  const refresh = useCallback(async (intent: RefreshIntent = "manual") => {
    try {
      await gate.run(intent, async (apiOptions) => {
        setData(await fetchRuns({
          modes: ["working"],
          unstarted: "include",
          query: "",
          states: [],
          sort: "priority",
          page: 1,
          pageSize: 100,
          archived: "exclude",
        }, apiOptions));
        setError(undefined);
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Queue unavailable");
    }
  }, [gate]);
  useRevisionRefresh(revisions.runs, refresh, {
    changeIntent: "automatic",
    minimumIntervalMilliseconds: 5_000,
  });
  return { data, error, refresh };
}

/** The station a run is on or waiting for; queued follow-ups name their station. */
export function queueStationId(run: RunRecord): string | undefined {
  return run.claimedBy ?? run.pendingEngineFollowUp?.stationId ?? run.workspaceOwner?.stationId;
}

/** A run counts as queued work while it waits to be claimed or holds a queued follow-up. */
export function queueCounts(runs: readonly RunRecord[]): { running: number; queued: number } {
  return {
    running: runs.filter((run) => run.state !== "queued").length,
    queued: runs.filter((run) => run.state === "queued" || Boolean(run.pendingEngineFollowUp)).length,
  };
}

export function queueLabel(counts: { running: number; queued: number }): string {
  return counts.running + counts.queued === 0
    ? "Idle"
    : `${counts.running} running · ${counts.queued} queued`;
}
