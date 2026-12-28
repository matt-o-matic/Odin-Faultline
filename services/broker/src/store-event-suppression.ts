import { randomUUID } from "node:crypto";
import {
  eventSignatureScope,
  eventSignatureScopesEqual,
  eventSignatureSuppressionState,
  type EventSignatureSuppression,
  type Incident,
  type ObservedError,
  type TriageTask,
} from "@faultline/contracts";

export type ErrorRecordResult = {
  incident: Incident;
  created: boolean;
  triageTask?: TriageTask;
  suppressedBy?: EventSignatureSuppression;
};

export function findActiveEventSignatureSuppression(
  incidents: Incident[],
  error: ObservedError,
): { incident: Incident; suppression: EventSignatureSuppression } | undefined {
  const signature = eventSignatureScope(error);
  for (const incident of incidents) {
    if (incident.organizationId !== error.organizationId) continue;
    for (const suppression of incident.suppressions ?? []) {
      if (
        eventSignatureScopesEqual(suppression.signature, signature)
        && eventSignatureSuppressionState(suppression) === "active"
      ) {
        return { incident, suppression };
      }
    }
  }
  return undefined;
}

export function recordSuppressedOccurrence(
  incident: Incident,
  suppression: EventSignatureSuppression,
  error: ObservedError,
  recordedAt: string,
): {
  incident: Incident;
  created: false;
  suppressedBy: EventSignatureSuppression;
} {
  suppression.matchingOccurrences += 1;
  if (!suppression.lastMatchedAt || error.occurredAt > suppression.lastMatchedAt) {
    suppression.lastMatchedAt = error.occurredAt;
  }
  incident.timeline.unshift({
    id: randomUUID(),
    at: recordedAt,
    kind: "deduplicated",
    label: `Suppressed occurrence ${incident.occurrences} counted`,
    detail: `${suppression.id} · ${error.source} · ${error.service}`,
  });
  incident.timeline = incident.timeline.slice(0, 60);
  return { incident, created: false, suppressedBy: suppression };
}
