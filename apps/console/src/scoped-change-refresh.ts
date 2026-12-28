import type { RealtimeEventEnvelope } from "@faultline/contracts";
import { useEffect, useRef } from "react";
import type { RefreshIntent } from "./refresh-gate.js";
import { useSystem } from "./system.js";

/**
 * Whether a realtime event can change a repository-scoped list: it names
 * the repository, or it touches a row the list is already showing (a row
 * can move to another repository). A stream reset always qualifies.
 */
export function eventTouchesRepository(
  eventName: string,
  event: RealtimeEventEnvelope | undefined,
  prefix: string,
  repositorySlug: string,
  visibleIds: ReadonlySet<string>,
): boolean {
  if (eventName === "stream.reset") return true;
  if (!eventName.startsWith(prefix) || !event) return false;
  return event.payload.repositorySlug === repositorySlug
    || visibleIds.has(event.entityId);
}

/**
 * Loads once, then refreshes only for realtime events `matches` accepts,
 * instead of on every tenant-wide revision bump. Bursts collapse into one
 * automatic refresh.
 */
export function useScopedChangeRefresh(
  refresh: (intent: RefreshIntent) => Promise<unknown>,
  matches: (eventName: string, event?: RealtimeEventEnvelope) => boolean,
  debounceMilliseconds = 500,
): void {
  const { subscribeChanges } = useSystem();
  const latest = useRef({ refresh, matches });
  latest.current = { refresh, matches };

  useEffect(() => {
    void refresh("manual").catch(() => undefined);
  }, [refresh]);

  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribeChanges((eventName, event) => {
      if (!latest.current.matches(eventName, event) || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void latest.current.refresh("automatic").catch(() => undefined);
      }, debounceMilliseconds);
    });
    return () => {
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [debounceMilliseconds, subscribeChanges]);
}
