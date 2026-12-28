import { investigationRoute, type InvestigationJob, type RunDetail } from "@faultline/contracts";
import { Link } from "react-router-dom";
import "../../run-assignment.css";

export interface RunAssignmentSummary {
  stationId: string;
  stationLabel: string;
  modelId?: string;
  reasoningEffort?: string;
}

/**
 * The station running an investigation, or the one that last ran it, with
 * the model and effort. The current claim wins; a parked run falls back to
 * the station holding its workspace, matching the Incidents list.
 */
export function runAssignment(
  detail: Pick<RunDetail, "job" | "assignedStation" | "stationReadiness">,
): RunAssignmentSummary | undefined {
  const { job } = detail;
  const stationId = job.claimedBy ?? job.engineWorkspace?.stationId;
  if (!stationId) return undefined;
  const stationLabel = (detail.assignedStation?.stationId === stationId
    ? detail.assignedStation.label
    : undefined)
    ?? detail.stationReadiness.find((station) => station.stationId === stationId)?.label
    ?? stationId;
  return { stationId, stationLabel, ...runRoute(job) };
}

export function runRoute(
  job: Pick<InvestigationJob, "t3Sessions" | "engineRoutes" | "engineRouteOverride">,
): { modelId?: string; reasoningEffort?: string } {
  return investigationRoute(job);
}

export function RunAssignmentLine({ detail }: {
  detail: Pick<RunDetail, "job" | "assignedStation" | "stationReadiness">;
}) {
  const assignment = runAssignment(detail);
  if (!assignment) return null;
  return (
    <p className="run-banner-message run-assignment">
      <span>Station <Link to={`/devices?endpoint=${encodeURIComponent(assignment.stationId)}`}>{assignment.stationLabel}</Link></span>
      {assignment.modelId && <span>Model <strong>{assignment.modelId}</strong></span>}
      {assignment.reasoningEffort && <span>Effort <strong>{assignment.reasoningEffort}</strong></span>}
    </p>
  );
}
