import { describe, expect, it } from "vitest";
import {
  ApprovalSubjectSchema,
  CommandPayloadSchema,
  DuplicateClassificationResultSchema,
  EngineModelCapabilitySchema,
  IncidentBulkUpdateRequestSchema,
  IncidentSchema,
  JobStateSchema,
  PendingOperatorSubmissionSchema,
  DEFAULT_ORGANIZATION_ID,
} from "./index.js";

describe("job states for the UX revamp", () => {
  it("still accepts every legacy state", () => {
    for (const state of [
      "queued", "claimed", "checking-duplicates", "preparing-worktree",
      "checkout-required", "running-codex", "running-engine",
      "awaiting-issue-approval", "awaiting-publication-approval",
      "verifying", "opening-pr", "duplicate", "possible-duplicate",
      "blocked", "cancelled", "failed", "complete",
    ]) {
      expect(JobStateSchema.parse(state)).toBe(state);
    }
  });
});

describe("pending operator submission", () => {
  const valid = {
    id: "submitwork_20260801-abc123",
    requestedBy: "operator@example.test",
    requestedAt: "2026-08-01T12:00:00.000Z",
    stationId: "dev_station-1",
    idempotencyKey: "submit-key-20260801",
  };

  it("rejects executable or path payloads", () => {
    for (const extra of [
      { command: ["npm", "test"] },
      { worktreePath: "/tmp/x" },
      { branch: "main" },
    ]) {
      expect(PendingOperatorSubmissionSchema.safeParse({
        ...valid,
        ...extra,
      }).success).toBe(false);
    }
  });
});

describe("submit-current-work station command", () => {
  it("rejects commands, paths, and session ids inside or beside the payload data", () => {
    for (const extra of [
      { command: ["npm", "ci"] },
      { worktreePath: "/tmp/w" },
      { engineSessionId: "sess" },
    ]) {
      expect(CommandPayloadSchema.safeParse({
        type: "developer.investigation.submit-current-work",
        data: { runId: "run_1", ...extra },
      }).success).toBe(false);
    }
    expect(CommandPayloadSchema.safeParse({
      type: "developer.investigation.submit-current-work",
      data: { runId: "run_1" },
      worktreePath: "/tmp/w",
    }).success).toBe(false);
  });
});

describe("approval subject", () => {
  it("rejects missing evidence, mismatched bound states, and extras", () => {
    expect(ApprovalSubjectSchema.safeParse({
      boundState: "awaiting-publication-approval",
      type: "change-request-publication",
      patchDigest: "a".repeat(64),
    }).success).toBe(false);
    expect(ApprovalSubjectSchema.safeParse({
      boundState: "queued",
      type: "issue-publication",
      summaryDigest: "d".repeat(64),
    }).success).toBe(false);
    expect(ApprovalSubjectSchema.safeParse({
      boundState: "awaiting-issue-approval",
      type: "issue-publication",
      summaryDigest: "d".repeat(64),
      summary: "extra",
    }).success).toBe(false);
  });
});

describe("duplicate classification", () => {
  it("requires a candidate and causal evidence for duplicate verdicts", () => {
    expect(DuplicateClassificationResultSchema.safeParse({
      verdict: "likely-duplicate",
      rationale: "no candidate named",
      classifiedAt: "2026-08-01T12:00:00.000Z",
    }).success).toBe(false);
  });

  it("never lets a fail-open result request a merge", () => {
    expect(DuplicateClassificationResultSchema.safeParse({
      verdict: "likely-duplicate",
      candidateIncidentId: "inc_9",
      causalEvidence: "evidence",
      rationale: "model failed but merged anyway",
      failOpen: true,
      classifiedAt: "2026-08-01T12:00:00.000Z",
    }).success).toBe(false);
    expect(DuplicateClassificationResultSchema.parse({
      verdict: "unique",
      rationale: "classifier unavailable; proceeding as unique",
      failOpen: true,
      classifiedAt: "2026-08-01T12:00:00.000Z",
    }).failOpen).toBe(true);
  });
});

describe("incident clustering fields", () => {
  const baseIncident = {
    id: "inc_1",
    organizationId: DEFAULT_ORGANIZATION_ID,
    correlationId: "corr_1",
    traceId: "trace_1",
    fingerprint: "abc123",
    state: "open",
    status: "new",
    severity: "error",
    title: "Object reference not set to an instance of an object",
    error: {
      organizationId: DEFAULT_ORGANIZATION_ID,
      source: "pm2",
      service: "checkout-api",
      environment: "production",
      message: "Object reference not set to an instance of an object",
      attributes: {},
      occurredAt: "2026-08-01T12:00:00.000Z",
    },
    occurrences: 3,
    firstSeenAt: "2026-08-01T11:00:00.000Z",
    lastSeenAt: "2026-08-01T12:00:00.000Z",
    timeline: [],
  };

  it("keeps lifecycle state separate from workflow status", () => {
    expect(IncidentSchema.parse({
      ...baseIncident,
      state: "closed",
      closure: {
        code: "already-addressed",
        note: "Covered by the current release",
        closedAt: "2026-08-01T12:30:00.000Z",
        closedBy: "operator@example.test",
      },
    }).closure?.code).toBe("already-addressed");
    expect(() => IncidentSchema.parse({
      ...baseIncident,
      state: "open",
      closure: {
        code: "already-addressed",
        closedAt: "2026-08-01T12:30:00.000Z",
        closedBy: "operator@example.test",
      },
    })).toThrow(/closed state/i);
  });
});

describe("incident bulk classification updates", () => {
  it("requires a unique selection and closure details only for closed state", () => {
    expect(IncidentBulkUpdateRequestSchema.parse({
      incidentIds: ["inc_one", "inc_two"],
      state: "closed",
      status: "triaged",
      closure: { code: "irrelevant" },
    })).toMatchObject({ state: "closed", status: "triaged" });
    expect(() => IncidentBulkUpdateRequestSchema.parse({
      incidentIds: ["inc_one", "inc_one"],
      status: "triaged",
    })).toThrow(/unique/i);
    expect(() => IncidentBulkUpdateRequestSchema.parse({
      incidentIds: ["inc_one"],
      state: "closed",
    })).toThrow(/closing code/i);
    expect(() => IncidentBulkUpdateRequestSchema.parse({
      incidentIds: ["inc_one"],
    })).toThrow(/state or status/i);
  });
});

describe("automatic task kinds legacy default", () => {
  it("does not enroll omitted model records into duplicate-classification", () => {
    const model = EngineModelCapabilitySchema.parse({
      adapterId: "codex",
      accountId: "acct-1",
      modelId: "gpt-5.3-codex-spark",
      available: true,
      inputModalities: ["text"],
      maximumComplexity: "lightweight",
      costClass: "lowest",
      latencyClass: "instant",
    });
    expect(model.automaticTaskKinds).not.toContain("duplicate-classification");
    expect(model.automaticTaskKinds).toContain("nano-triage");
  });
});
