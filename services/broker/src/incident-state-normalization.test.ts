import { describe, expect, it } from "vitest";
import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { emptyData, normalizeData } from "./store-data.js";

describe("incident state normalization", () => {
  it("migrates legacy combined incident statuses into state and status", () => {
    const source = emptyData() as unknown as Record<string, unknown>;
    const error = {
      organizationId: DEFAULT_ORGANIZATION_ID,
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "Legacy incident",
      occurredAt: "2026-07-21T20:00:00.000Z",
      attributes: {},
    };
    source.incidents = [
      {
        id: "inc_legacy_closed",
        organizationId: DEFAULT_ORGANIZATION_ID,
        fingerprint: "legacy-closed",
        status: "closed",
        severity: "error",
        title: "Legacy closed incident",
        error,
        occurrences: 1,
        firstSeenAt: "2026-07-21T20:00:00.000Z",
        lastSeenAt: "2026-07-21T20:00:00.000Z",
        timeline: [],
        closure: {
          code: "irrelevant",
          closedAt: "2026-07-21T21:00:00.000Z",
          closedBy: "operator:test",
        },
      },
      {
        id: "inc_legacy_blocked",
        organizationId: DEFAULT_ORGANIZATION_ID,
        fingerprint: "legacy-blocked",
        status: "blocked",
        severity: "error",
        title: "Legacy blocked incident",
        error,
        occurrences: 1,
        firstSeenAt: "2026-07-21T20:00:00.000Z",
        lastSeenAt: "2026-07-21T20:00:00.000Z",
        timeline: [],
      },
    ];

    const migrated = normalizeData(source);
    expect(migrated.incidents).toMatchObject([
      { id: "inc_legacy_closed", state: "closed", status: "new" },
      { id: "inc_legacy_blocked", state: "blocked", status: "failed" },
    ]);
    expect(normalizeData(structuredClone(migrated)).incidents)
      .toEqual(migrated.incidents);
  });

  it("defaults legacy Azure DevOps work-item incidents to production", () => {
    const source = emptyData() as unknown as Record<string, unknown>;
    source.incidents = [{
      id: "inc_legacy_azure",
      organizationId: DEFAULT_ORGANIZATION_ID,
      correlationId: "cor_legacy_azure",
      traceId: "trace_legacy_azure",
      fingerprint: "legacy-azure",
      state: "open",
      status: "new",
      severity: "warning",
      title: "Legacy Azure incident",
      origin: "azure-devops",
      error: {
        organizationId: DEFAULT_ORGANIZATION_ID,
        source: "manual",
        service: "azure-devops",
        environment: "work-item",
        severity: "warning",
        message: "Legacy Azure incident",
        occurredAt: "2026-08-13T12:00:00.000Z",
        repository: { slug: "acme/api" },
        attributes: {},
      },
      occurrences: 1,
      firstSeenAt: "2026-08-13T12:00:00.000Z",
      lastSeenAt: "2026-08-13T12:00:00.000Z",
      timeline: [],
    }];

    expect(normalizeData(source).incidents[0]?.error.environment).toBe("production");
  });
});
