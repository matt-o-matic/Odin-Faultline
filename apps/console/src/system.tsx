import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { fetchSystemHealth, openSystemStream, type SystemHealth } from "./api.js";
import { RefreshGate, type RefreshIntent } from "./refresh-gate.js";
import type { RealtimeEventEnvelope } from "@faultline/contracts";

type ChangeListener = (eventName: string, event?: RealtimeEventEnvelope) => void;

interface SystemContextValue {
  attention?: { total: number; operatorHolds: number };
  health?: SystemHealth;
  hubReachable?: boolean;
  streamConnected: boolean;
  revisions: Record<SystemRevisionScope, number>;
  subscribeChanges(listener: ChangeListener): () => void;
  refresh(): Promise<void>;
}

export type SystemRevisionScope =
  | "activity"
  | "approvals"
  | "devices"
  | "incidents"
  | "repositories"
  | "runs"
  | "runStates"
  | "sources";

const initialRevisions: Record<SystemRevisionScope, number> = {
  activity: 0,
  approvals: 0,
  devices: 0,
  incidents: 0,
  repositories: 0,
  runs: 0,
  runStates: 0,
  sources: 0,
};
const volatileDeviceEvents = new Set([
  "agent.updated",
  "agent.observed",
  "agent.session-updated",
  "device.updated",
]);
const volatileRefreshMilliseconds = 30_000;

const SystemContext = createContext<SystemContextValue | undefined>(undefined);

export function SystemProvider({ children }: { children: ReactNode }) {
  const [attention, setAttention] = useState<{ total: number; operatorHolds: number }>();
  const [health, setHealth] = useState<SystemHealth>();
  const [hubReachable, setHubReachable] = useState<boolean>();
  const [streamConnected, setStreamConnected] = useState(false);
  const [revisions, setRevisions] = useState(initialRevisions);
  const changeListeners = useRef(new Set<ChangeListener>());
  const subscribeChanges = useCallback((listener: ChangeListener) => {
    changeListeners.current.add(listener);
    return () => { changeListeners.current.delete(listener); };
  }, []);
  const pendingVolatileScopes = useRef(new Set<SystemRevisionScope>());
  const volatileRefreshTimer = useRef<number | undefined>(undefined);
  const lastVolatileRefreshAt = useRef(0);
  const knownJobStates = useRef(new Map<string, string>());
  const refreshGate = useRef(new RefreshGate()).current;
  const refreshWithIntent = useCallback(async (intent: RefreshIntent) => {
    await refreshGate.run(intent, async (apiOptions) => {
      try {
        setHealth(await fetchSystemHealth(apiOptions));
        setHubReachable(true);
      } catch (error) {
        setHubReachable(false);
        throw error;
      }
    });
  }, [refreshGate]);
  const refresh = useCallback(
    () => refreshWithIntent("manual"),
    [refreshWithIntent],
  );

  useEffect(() => {
    void refreshWithIntent("automatic").catch(() => undefined);
  }, [refreshWithIntent]);
  useEffect(() => {
    if (streamConnected) return;
    const timer = window.setInterval(
      () => void refreshWithIntent("automatic").catch(() => undefined),
      30_000,
    );
    return () => window.clearInterval(timer);
  }, [refreshWithIntent, streamConnected]);
  useEffect(() => {
    const increment = (scopes: SystemRevisionScope[]) => {
      setRevisions((current) => {
        const next = { ...current };
        for (const scope of scopes) next[scope] += 1;
        return next;
      });
    };
    const close = openSystemStream((eventName, event) => {
      for (const listener of changeListeners.current) listener(eventName, event);
      const scopes = revisionScopesForEvent(eventName);
      if (jobStateChanged(knownJobStates.current, eventName, event)) {
        scopes.push("runStates");
      }
      if (!scopes.length) return;
      if (!volatileDeviceEvents.has(eventName)) {
        increment(scopes);
        return;
      }
      for (const scope of scopes) pendingVolatileScopes.current.add(scope);
      if (volatileRefreshTimer.current !== undefined) return;
      const elapsed = Date.now() - lastVolatileRefreshAt.current;
      volatileRefreshTimer.current = window.setTimeout(() => {
        const pending = [...pendingVolatileScopes.current];
        pendingVolatileScopes.current.clear();
        volatileRefreshTimer.current = undefined;
        lastVolatileRefreshAt.current = Date.now();
        increment(pending);
      }, Math.max(500, volatileRefreshMilliseconds - elapsed));
    }, (connected) => {
      setStreamConnected(connected);
      if (!connected) setAttention(undefined);
    }, setAttention);
    return () => {
      if (volatileRefreshTimer.current !== undefined) {
        window.clearTimeout(volatileRefreshTimer.current);
        volatileRefreshTimer.current = undefined;
      }
      pendingVolatileScopes.current.clear();
      close();
    };
  }, []);
  const value = useMemo(
    () => ({ attention, health, hubReachable, streamConnected, revisions, refresh, subscribeChanges }),
    [attention, health, hubReachable, refresh, revisions, streamConnected, subscribeChanges],
  );
  return <SystemContext.Provider value={value}>{children}</SystemContext.Provider>;
}

export function useSystem(): SystemContextValue {
  const value = useContext(SystemContext);
  if (!value) throw new Error("useSystem must be used inside SystemProvider");
  return value;
}

/**
 * Whether a run event moved the run to a new state. A running engine
 * reports progress several times a second without changing state; views
 * that only show run state must not reload on those reports.
 */
export function jobStateChanged(
  knownStates: Map<string, string>,
  eventName: string,
  event?: RealtimeEventEnvelope,
): boolean {
  if (!eventName.startsWith("job.")) return false;
  const state = event?.payload.state;
  if (!event || typeof state !== "string") return true;
  const previous = knownStates.get(event.entityId);
  knownStates.set(event.entityId, state);
  return previous !== state;
}

export function revisionScopesForEvent(
  eventName: string,
): SystemRevisionScope[] {
  if (eventName === "stream.reset") return Object.keys(
    initialRevisions,
  ) as SystemRevisionScope[];
  if (eventName.startsWith("incident.")
    || eventName === "triage.updated") return ["incidents"];
  if (eventName.startsWith("job.")) return ["runs"];
  if (eventName === "approval.updated") return ["approvals"];
  if (eventName === "configuration.updated") {
    return ["activity", "devices", "repositories", "sources"];
  }
  if (eventName === "command.updated") return ["activity", "runs"];
  if (eventName.startsWith("agent.")
    || eventName.startsWith("device.")
    || eventName.startsWith("device-")
    || eventName.startsWith("pairing-key.")) return ["devices", "runs"];
  return [];
}
