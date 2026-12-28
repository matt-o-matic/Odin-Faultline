import { expect, it } from "vitest";
import { ObservedErrorSchema } from "@faultline/contracts";
import { emptyData, recordErrorInDocument } from "./store-data.js";
import { convergeCanonicalIncidentClusters } from "./store-canonical-incident-migration.js";
import { odinReportFingerprint } from "./odin-report-identity.js";

it("preserves an Odin identity when telemetry was manually merged under it", () => {
  const data = emptyData();
  const error = ObservedErrorSchema.parse({
    organizationId: "org_test", source: "manual", service: "odin:project",
    environment: "production", severity: "error", message: "Checkout failed",
    occurredAt: "2026-09-27T12:00:00Z", attributes: {},
  });
  const primary = recordErrorInDocument(data, error, 60, {
    correlationId: "cor_test", traceId: "trace_test", odinReceiptId: "report-one",
  }).incident;
  const telemetry = recordErrorInDocument(data, error, 60, {
    correlationId: "cor_telemetry", traceId: "trace_telemetry",
  }).incident;
  telemetry.duplicateOfIncidentId = primary.id;
  primary.fingerprintAliases = [telemetry.fingerprint];
  data.incidents.push({ ...telemetry, id: "inc_other", duplicateOfIncidentId: undefined });
  convergeCanonicalIncidentClusters(data.incidents, []);
  expect(primary.fingerprint).toBe(odinReportFingerprint("report-one"));
  expect(telemetry.duplicateOfIncidentId).toBe(primary.id);
  expect(data.incidents.find((incident) => incident.id === "inc_other")?.duplicateOfIncidentId).toBeUndefined();
});
