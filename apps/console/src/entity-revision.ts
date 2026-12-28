import type { RealtimeEventEnvelope } from "@faultline/contracts";
import { useEffect, useState } from "react";
import { useSystem } from "./system.js";

interface EntitySelection {
  incidentId?: string;
  runId?: string;
  agentId?: string;
}

export function useEntityRevision({ incidentId, runId, agentId }: EntitySelection): number {
  const { subscribeChanges } = useSystem();
  const [revision, setRevision] = useState(0);
  useEffect(() => subscribeChanges?.((eventName, event) => {
    if (affectsEntity({ incidentId, runId, agentId }, eventName, event)) {
      setRevision((current) => current + 1);
    }
  }), [subscribeChanges, incidentId, runId, agentId]);
  return revision;
}

export function affectsEntity(
  selection: EntitySelection,
  eventName: string,
  event?: RealtimeEventEnvelope,
): boolean {
  if (!selection.incidentId && !selection.runId) return false;
  if (eventName === "stream.reset" || eventName === "configuration.updated") return true;
  if (!event) return false;
  const { entityId, payload } = event;
  if (eventName.startsWith("incident.") || eventName.startsWith("triage.")) {
    return Boolean(selection.incidentId && (
      selection.incidentId === entityId || selection.incidentId === payload.incidentId
    ));
  }
  if (eventName.startsWith("job.")) {
    return Boolean((selection.runId && selection.runId === entityId)
      || (selection.incidentId && selection.incidentId === payload.incidentId));
  }
  if (eventName === "approval.updated" || eventName === "command.updated") {
    return Boolean(selection.runId && selection.runId === payload.jobId);
  }
  return Boolean(selection.agentId && eventName.startsWith("agent.") && (
    selection.agentId === entityId || selection.agentId === payload.agentId
  ));
}
