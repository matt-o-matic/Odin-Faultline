import { describe, expect, it } from "vitest";
import {
  outboxEventName,
  projectOutboxPayload,
  safeRealtimeProjection,
} from "./outbox-events.js";

describe("outbox event projection", () => {
  it.each(["jobId", "runId"])("preserves a command's %s for targeted detail updates", (key) => {
    const projected = safeRealtimeProjection({
      organizationId: "org_test", state: "complete",
      envelope: { commandId: "cmd_test", payload: { type: "engine.follow-up",
        data: { [key]: "job_selected", message: "private steering instructions" } } },
      result: { private: "command output" },
    });
    expect(projected?.payload).toMatchObject({ jobId: "job_selected", entityId: "cmd_test" });
    expect(JSON.stringify(projected)).not.toContain("private");
    expect(safeRealtimeProjection({ organizationId: "org_test", envelope: {
      commandId: "cmd_test", payload: { data: { [key]: "x".repeat(241) } },
    } })?.payload).not.toHaveProperty("jobId");
  });
  it("streams worktree changes independently of the meaningful activity clock", () => {
    const payload = projectOutboxPayload({ id: "job_test", organizationId: "org_test", state: "complete",
      lastActivityAt: "2026-09-01T12:00:00.000Z", lastActivityLabel: "Run complete",
      engineWorkspace: { status: "removed", stationId: "dev_owner", detail: "private path", baselineRevision: "private metadata" } });
    expect(outboxEventName("jobs.changed", payload)).toBe("job.updated");
    expect(payload).toMatchObject({ lastActivityAt: "2026-09-01T12:00:00.000Z", engineWorkspace: { status: "removed", stationId: "dev_owner" } });
    expect(JSON.stringify(payload)).not.toContain("private");
  });
  it("carries only the repository slug of runs and incidents for scoped views", () => {
    expect(projectOutboxPayload({ id: "job_test", organizationId: "org_test", repositorySlug: "example/app" }))
      .toMatchObject({ repositorySlug: "example/app" });
    const incident = projectOutboxPayload({ id: "inc_test", organizationId: "org_test",
      error: { message: "private message", repository: { slug: "example/app", path: "/private/checkout" } } });
    expect(incident).toMatchObject({ repositorySlug: "example/app" });
    expect(JSON.stringify(incident)).not.toContain("private");
    expect(projectOutboxPayload({ id: "inc_test", organizationId: "org_test",
      repositoryOverride: { slug: "example/override" }, error: { repository: { slug: "example/app" } } }))
      .toMatchObject({ repositorySlug: "example/override" });
    expect(projectOutboxPayload({ id: "job_test", organizationId: "org_test", repositorySlug: "x".repeat(241) }))
      .not.toHaveProperty("repositorySlug");
  });
  it("projects only bounded routing metadata from sensitive state", () => {
    const payload = projectOutboxPayload({
      organizationId: "org_test",
      pairingKeyId: "pair_test",
      status: "available",
      secretHash: "must-not-leave-persistence",
      sealedDisplaySecret: "must-not-leave-persistence",
      bindingPublicKey: { kty: "EC", x: "private-context" },
    });

    expect(payload).toEqual({
      organizationId: "org_test",
      pairingKeyId: "pair_test",
      status: "available",
      entityId: "pair_test",
    });
    expect(JSON.stringify(payload)).not.toContain("secret");
    expect(JSON.stringify(payload)).not.toContain("private-context");
  });

  it("maps persisted collections to stable public event names", () => {
    expect(outboxEventName(
      "incidents.created",
      { state: "new" },
    )).toBe("incident.created");
    expect(outboxEventName(
      "jobs.created",
      { state: "queued" },
    )).toBe("job.queued");
    expect(outboxEventName(
      "pairingKeys.changed",
      { status: "consumed" },
    )).toBe("pairing-key.updated");
    expect(outboxEventName(
      "portalSessions.changed",
      {},
    )).toBeUndefined();
    expect(outboxEventName(
      "emailIntakes.changed",
      { status: "pending" },
    )).toBe("email-intake.updated");
  });
});
