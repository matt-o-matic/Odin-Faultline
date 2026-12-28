import type { InvestigationJob } from "./runtime.js";

/** The station running, or last to run, an incident's investigation. */
export interface InvestigationAgentSummary {
  stationId: string;
  label: string;
  /**
   * Running while the station holds the run and it is working, queued while
   * it waits for this station, and ran once it has finished or parked.
   */
  activity: "running" | "queued" | "ran";
  modelId?: string;
  reasoningEffort?: string;
}

/**
 * The model and reasoning effort a run used: the session that ran, else the
 * latest selected route, else the operator's requested override.
 */
export function investigationRoute(
  job: Pick<InvestigationJob, "t3Sessions" | "engineRoutes" | "engineRouteOverride">,
): { modelId?: string; reasoningEffort?: string } {
  const sessions = job.t3Sessions ?? [];
  const session = [...sessions].reverse().find((candidate) => candidate.active)
    ?? sessions.at(-1);
  const route = session ?? job.engineRoutes?.at(-1)?.selection ?? job.engineRouteOverride;
  return route
    ? {
        modelId: route.modelId,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
      }
    : {};
}
