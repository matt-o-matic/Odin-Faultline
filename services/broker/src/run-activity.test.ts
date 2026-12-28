import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeData } from "./store-data.js";
import { withRunActivity } from "./run-activity.js";

const original = "2026-09-01T12:00:00.000Z";
const now = "2026-09-09T12:00:00.000Z";
function fixture() {
  return normalizeData({ jobs: [{ id: "job_activity", organizationId: "org_test", state: "complete", createdAt: original, updatedAt: original,
    engineWorkspace: { status: "retained", stationId: "dev_test", retainedAt: original } }] }, "org_test", false);
}
afterEach(() => vi.useRealTimers());
describe("Hub run activity", () => {
  it("keeps the activity clock stable through cleanup, archive, priority and sync metadata changes", () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const data = fixture();
    withRunActivity(data, ({ jobs }) => {
      jobs[0]!.engineWorkspace!.status = "cleanup-pending";
      jobs[0]!.updatedAt = now;
    });
    expect(data.jobs[0]!.lastActivityAt).toBe(original);
    withRunActivity(data, ({ jobs }) => {
      jobs[0]!.engineWorkspace!.status = "removed";
      jobs[0]!.archivedAt = now;
      jobs[0]!.priority = { computed: 1, manual: 10, severityScore: 1, recurrenceScore: 0, impactScore: 0 };
      jobs[0]!.t3EventCursor = 10;
      jobs[0]!.t3Automation = { mode: "enabled", cursor: 10, gapDetected: false };
    });
    expect(data.jobs[0]!.lastActivityAt).toBe(original);
    expect(data.jobs[0]!.updatedAt).toBe(now);
  });
  it("advances for a state transition and retains that date during later housekeeping", () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const data = fixture();
    withRunActivity(data, ({ jobs }) => { jobs[0]!.state = "verifying"; });
    expect(data.jobs[0]).toMatchObject({ lastActivityAt: now, lastActivityLabel: "Run verifying" });
    vi.setSystemTime("2026-09-10T12:00:00.000Z");
    withRunActivity(data, ({ jobs }) => { jobs[0]!.updatedAt = new Date().toISOString(); });
    expect(data.jobs[0]!.lastActivityAt).toBe(now);
  });
  it("uses actual engine event time and ignores status-only and historical sync activity", () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const data = fixture();
    const event = { id: "eng_evt_activity1", kind: "assistant" as const, summary: "Implemented the fix", occurredAt: "2026-09-05T12:00:00.000Z" };
    withRunActivity(data, ({ jobs }) => { jobs[0]!.engineActivity = [event]; });
    expect(data.jobs[0]!.lastActivityAt).toBe(event.occurredAt);
    withRunActivity(data, ({ jobs }) => {
      jobs[0]!.engineActivity = [{ ...event, id: "eng_evt_activity0", occurredAt: original }, event,
        { ...event, id: "eng_evt_syncmeta1", kind: "status", occurredAt: now, summary: "Session refreshed" }];
      jobs[0]!.updatedAt = now;
    });
    expect(data.jobs[0]!.lastActivityAt).toBe(event.occurredAt);
  });
  it("leaves untouched historical records alone", () => {
    const data = fixture();
    withRunActivity(data, () => undefined);
    expect(data.jobs[0]).not.toHaveProperty("lastActivityAt");
  });
});
