import type { EngineActivityEvent, InvestigationJob } from "@faultline/contracts";
import { useEffect, useRef, useState } from "react";
import { fetchRunActivity } from "../../api.js";

export function mergeRunActivity(current: EngineActivityEvent[], incoming: EngineActivityEvent[], older = false): EngineActivityEvent[] {
  return [...new Map((older ? [...incoming, ...current] : [...current, ...incoming])
    .map((event) => [event.id, event])).values()];
}

export function useRunActivity(run: InvestigationJob, threadId: string | undefined, enabled: boolean, revision?: number) {
  const key = `${run.id}:${threadId ?? ""}`;
  const update = `${run.updatedAt}:${revision ?? 0}`;
  const [state, setState] = useState<{ key: string; items: EngineActivityEvent[]; nextCursor?: string;
    loading: boolean; loadingOlder: boolean; error?: string; failedOlder?: boolean }>();
  const refreshRef = useRef<() => void>(() => undefined);
  const olderRef = useRef<() => Promise<void>>(async () => undefined);
  const observedUpdate = useRef(update);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let liveCursor: string | undefined;
    let nextCursor: string | undefined;
    let oldestPosition: number | undefined;
    let refreshing = false;
    let olderBusy = false;
    let dirty = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    observedUpdate.current = update;
    setState({ key, items: [], loading: true, loadingOlder: false });
    const refresh = async () => {
      dirty = true;
      if (refreshing) return;
      refreshing = true;
      try {
        while (dirty && !abort.signal.aborted) {
          dirty = false;
          const initial = liveCursor === undefined;
          const page = await fetchRunActivity(run.id, { threadId, after: liveCursor }, { signal: abort.signal, workingMode: "passive" });
          if (abort.signal.aborted) return;
          liveCursor = page.liveCursor;
          if (initial) {
            nextCursor = page.nextCursor;
            oldestPosition = page.positions && page.items.length ? Math.min(...Object.values(page.positions)) : undefined;
          }
          const visible = page.items.filter((event) => oldestPosition === undefined || !page.positions
            || (page.positions[event.id] ?? oldestPosition) >= oldestPosition);
          setState((current) => ({ key, items: mergeRunActivity(current?.key === key ? current.items : [], visible),
            nextCursor, loading: false, loadingOlder: olderBusy,
            ...(current?.failedOlder ? { error: current.error, failedOlder: true } : {}) }));
          if (!initial && page.hasMore) dirty = true;
        }
      } catch (error) {
        if (!abort.signal.aborted) setState((current) => current?.key === key
          ? { ...current, loading: false, failedOlder: false, error: error instanceof Error ? error.message : "Transcript could not be loaded." } : current);
      } finally {
        refreshing = false;
      }
    };
    refreshRef.current = () => {
      if (refreshTimer !== undefined) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void refresh();
      }, 1_000);
    };
    olderRef.current = async () => {
      if (!nextCursor || olderBusy || abort.signal.aborted) return;
      olderBusy = true;
      const cursorAtStart = liveCursor;
      setState((current) => current?.key === key ? { ...current, loadingOlder: true, error: undefined, failedOlder: false } : current);
      try {
        const page = await fetchRunActivity(run.id, { threadId, before: nextCursor }, { signal: abort.signal, workingMode: "passive" });
        if (abort.signal.aborted) return;
        nextCursor = page.nextCursor;
        if (page.positions && page.items.length) oldestPosition = Math.min(oldestPosition ?? Infinity, ...Object.values(page.positions));
        setState((current) => current?.key === key ? { ...current,
          items: mergeRunActivity(current.items, page.items, true), nextCursor, loadingOlder: false } : current);
        if (cursorAtStart && liveCursor !== cursorAtStart) {
          liveCursor = cursorAtStart;
          void refresh();
        }
      } catch (error) {
        if (!abort.signal.aborted) setState((current) => current?.key === key ? { ...current, loadingOlder: false, failedOlder: true,
          error: error instanceof Error ? error.message : "Earlier transcript could not be loaded." } : current);
      } finally {
        olderBusy = false;
      }
    };
    void refresh();
    return () => {
      if (refreshTimer !== undefined) clearTimeout(refreshTimer);
      abort.abort();
      refreshRef.current = () => undefined;
      olderRef.current = async () => undefined;
    };
  }, [enabled, key, run.id, threadId]);
  useEffect(() => {
    if (observedUpdate.current === update) return;
    observedUpdate.current = update;
    if (enabled) refreshRef.current();
  }, [enabled, update]);
  const current = state?.key === key ? state : undefined;
  return { items: enabled ? current?.items ?? [] : run.engineActivity ?? [],
    loading: enabled && (current?.loading ?? true), loadingOlder: current?.loadingOlder ?? false,
    error: current?.error, retryOlder: current?.failedOlder, hasOlder: Boolean(current?.nextCursor),
    loadOlder: () => olderRef.current(), retry: () => current?.failedOlder ? void olderRef.current() : refreshRef.current() };
}
