import { useEffect, useRef } from "react";
import type { RefreshIntent } from "./refresh-gate.js";

interface RevisionRefreshOptions {
  changeIntent?: RefreshIntent;
  debounceMilliseconds?: number;
  minimumIntervalMilliseconds?: number;
}

export function automaticRefreshDelay(
  now: number,
  lastRefreshAt: number | undefined,
  debounceMilliseconds: number,
  minimumIntervalMilliseconds: number,
): number {
  if (lastRefreshAt === undefined) return debounceMilliseconds;
  return Math.max(
    debounceMilliseconds,
    lastRefreshAt + minimumIntervalMilliseconds - now,
  );
}

export function useRevisionRefresh(
  revision: number,
  refresh: (intent: RefreshIntent) => Promise<unknown>,
  options: RevisionRefreshOptions = {},
): void {
  const {
    changeIntent = "manual",
    debounceMilliseconds = 500,
    minimumIntervalMilliseconds = 0,
  } = options;
  const observedRevision = useRef(revision);
  const lastRefreshAt = useRef<number | undefined>(undefined);

  useEffect(() => {
    lastRefreshAt.current = Date.now();
    void refresh(changeIntent).catch(() => undefined);
  }, [changeIntent, refresh]);

  useEffect(() => {
    if (observedRevision.current === revision) return;
    observedRevision.current = revision;
    const delay = automaticRefreshDelay(
      Date.now(),
      lastRefreshAt.current,
      debounceMilliseconds,
      minimumIntervalMilliseconds,
    );
    const timer = window.setTimeout(
      () => {
        lastRefreshAt.current = Date.now();
        void refresh("automatic").catch(() => undefined);
      },
      delay,
    );
    return () => window.clearTimeout(timer);
  }, [
    debounceMilliseconds,
    minimumIntervalMilliseconds,
    refresh,
    revision,
  ]);
}
