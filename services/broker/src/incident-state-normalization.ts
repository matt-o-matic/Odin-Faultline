import type {
  Incident,
  IncidentState,
  IncidentStatus,
} from "@faultline/contracts";
import { eventSignatureSuppressionState } from "@faultline/contracts";

export function normalizeIncident(
  value: unknown,
  fallbackOrganizationId: string,
): Incident {
  const incident = value as Incident & { state?: string; status: string };
  const legacyStatus = incident.status;
  const state = normalizeIncidentState(incident.state, legacyStatus);
  const activeSuppression = incident.suppressions?.findLast((suppression) =>
    eventSignatureSuppressionState(suppression) === "active");
  const generatedSuppressionClosure = incident.closure?.note
    ?.startsWith("Signature suppression sup_") ?? false;
  const suppressionClosure = activeSuppression && state !== "closed"
    ? {
        code: "irrelevant" as const,
        note: `Signature suppression ${activeSuppression.id}: ${activeSuppression.reason}`.slice(0, 2_000),
        closedAt: activeSuppression.createdAt,
        closedBy: activeSuppression.createdBy,
      }
    : undefined;
  const reopenExpiredSuppression = !activeSuppression
    && state === "closed"
    && generatedSuppressionClosure;
  const error = incident.origin === "azure-devops"
    && incident.error.environment === "work-item"
    ? { ...incident.error, environment: "production" }
    : incident.error;
  const normalized: Incident = {
    ...incident,
    organizationId: incident.organizationId ?? fallbackOrganizationId,
    correlationId: incident.correlationId ?? `cor_${incident.id}`,
    traceId: incident.traceId ?? `trace_${incident.id}`,
    error,
    state: suppressionClosure ? "closed" : reopenExpiredSuppression ? "open" : state,
    status: normalizeIncidentStatus(incident, legacyStatus),
  };
  const closure = suppressionClosure
    ?? (reopenExpiredSuppression ? undefined : incident.closure);
  if (closure) normalized.closure = closure;
  else delete normalized.closure;
  return normalized;
}

function normalizeIncidentState(
  state: string | undefined,
  legacyStatus: string,
): IncidentState {
  if (["open", "active", "blocked", "closed"].includes(state ?? "")) {
    return state as IncidentState;
  }
  if (legacyStatus === "closed" || legacyStatus === "resolved") return "closed";
  if (legacyStatus === "blocked" || legacyStatus === "failed") return "blocked";
  if (legacyStatus === "investigating") return "active";
  return "open";
}

function normalizeIncidentStatus(
  incident: Incident & { status: string },
  legacyStatus: string,
): IncidentStatus {
  if (legacyStatus === "blocked") return "failed";
  if (legacyStatus === "closed") {
    if (incident.acknowledgedAt) return "acknowledged";
    if (incident.triage) return "triaged";
    return "new";
  }
  return legacyStatus as IncidentStatus;
}
