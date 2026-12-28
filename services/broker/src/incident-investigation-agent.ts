import {
  investigationRoute,
  type AgentInventory,
  type InvestigationAgentSummary,
  type InvestigationJob,
} from "@faultline/contracts";
import { runMode } from "./store-run-projection.js";

/**
 * Names the station running an incident's investigation, or the one that
 * last ran it, with the model and effort. The current claim wins; a parked
 * run falls back to the station holding its workspace.
 */
export function investigationAgentSummary(
  job: InvestigationJob | undefined,
  agents: readonly Pick<AgentInventory, "id" | "organizationId" | "displayName">[],
): InvestigationAgentSummary | undefined {
  const stationId = job?.claimedBy ?? job?.engineWorkspace?.stationId;
  if (!job || !stationId) return undefined;
  const station = agents.find((agent) =>
    agent.id === stationId && agent.organizationId === job.organizationId);
  return {
    stationId,
    label: station?.displayName ?? stationId,
    activity: job.state === "queued"
      ? "queued"
      : job.claimedBy && runMode(job) === "working" ? "running" : "ran",
    ...investigationRoute(job),
  };
}
