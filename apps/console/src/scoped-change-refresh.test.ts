import type { RealtimeEventEnvelope } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { eventTouchesRepository } from "./scoped-change-refresh.js";

const event = (entityId: string, repositorySlug?: string): RealtimeEventEnvelope => ({
  id: "evt_local_test", organizationId: "org_test", event: "job.updated", entityId,
  occurredAt: "2026-10-06T12:00:00.000Z", payload: repositorySlug ? { repositorySlug } : {},
});

describe("repository-scoped change filtering", () => {
  const visible = new Set(["job_shown"]);
  it("refreshes for this repository's events and rows already on screen", () => {
    expect(eventTouchesRepository("job.queued", event("job_new", "example/app"), "job.", "example/app", visible)).toBe(true);
    expect(eventTouchesRepository("job.updated", event("job_shown", "example/other"), "job.", "example/app", visible)).toBe(true);
    expect(eventTouchesRepository("stream.reset", undefined, "job.", "example/app", visible)).toBe(true);
  });
  it("ignores other repositories, unrelated scopes, and device heartbeats", () => {
    expect(eventTouchesRepository("job.updated", event("job_other", "example/other"), "job.", "example/app", visible)).toBe(false);
    expect(eventTouchesRepository("job.updated", event("job_unscoped"), "job.", "example/app", visible)).toBe(false);
    expect(eventTouchesRepository("incident.updated", event("job_shown", "example/app"), "job.", "example/app", visible)).toBe(false);
    expect(eventTouchesRepository("agent.observed", event("dev_mac"), "job.", "example/app", visible)).toBe(false);
  });
});
