import { describe, expect, it, vi } from "vitest";
import {
  appendOutboxChanges,
  syncNormalizedTables,
} from "./state-backend-sync.js";
import type { SqlClient } from "./state-backend-transaction-scope.js";
import { normalizeIncident } from "./incident-state-normalization.js";
import { normalizeArtifactDeletionJobs } from "./retention-data.js";

describe("normalized entity synchronization", () => {
  it.each(["queued", "leased", "retry_wait", "completed"])(
    "does not rewrite or publish unchanged %s artifact deletion records",
    async (state) => {
      const stored = {
        id: "del_existing",
        organizationId: "org_default",
        artifactId: "art_existing",
        category: "patch",
        state,
        attempts: 1,
        createdAt: "2026-08-01T12:00:00.000Z",
        updatedAt: "2026-08-01T12:01:00.000Z",
        ...(state === "completed"
          ? { completedAt: "2026-08-01T12:01:00.000Z" }
          : { objectKey: "org_default/existing" }),
      };
      const before = { artifactDeletionJobs: [stored] };
      const after = {
        artifactDeletionJobs: normalizeArtifactDeletionJobs([stored]),
      };
      const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
      const client = { query } as unknown as SqlClient;
      const selected = new Set(["artifactDeletionJobs"]);

      await syncNormalizedTables(client, after, "org_default", before, selected);
      await appendOutboxChanges(client, before, after, "broker_test", selected);
      expect(query).not.toHaveBeenCalled();

      after.artifactDeletionJobs[0]!.attempts += 1;
      await syncNormalizedTables(client, after, "org_default", before, selected);
      await appendOutboxChanges(client, before, after, "broker_test", selected);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining("INSERT INTO faultline_outbox"),
        expect.arrayContaining(["artifactDeletionJobs.changed", stored.id]),
      );
    },
  );

  it("upserts only changed command documents", async () => {
    const unchanged = command("cmd_existing", "queued");
    const added = command("cmd_added", "queued");
    const existingAudit = audit("audit_existing");
    const addedAudit = audit("audit_added");
    const query = vi.fn(async (
      _statement: unknown,
      _parameters?: unknown[],
    ) => ({ rows: [], rowCount: 0 }));
    const client = { query } as unknown as SqlClient;

    await syncNormalizedTables(
      client,
      { commands: [unchanged, added], audits: [existingAudit, addedAudit] },
      "org_default",
      {
        commands: [structuredClone(unchanged)],
        audits: [structuredClone(existingAudit)],
      },
      new Set(["commands", "audits"]),
      new Set(["audits"]),
    );

    const commandUpserts = query.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO faultline_commands"));
    expect(commandUpserts).toHaveLength(1);
    expect(commandUpserts[0]?.[1]?.[1]).toBe("cmd_added");
    const auditUpserts = query.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO faultline_audits"));
    expect(auditUpserts).toHaveLength(1);
    expect(auditUpserts[0]?.[1]?.[1]).toBe("audit_added");
    expect(query.mock.calls.some(([sql]) =>
      String(sql).includes("DELETE FROM faultline_commands"))).toBe(false);
  });

  it("does not publish unchanged incidents with absent optional metadata", async () => {
    const incident = {
      id: "inc_open",
      organizationId: "org_default",
      state: "open",
      status: "triaged",
      correlationId: "cor_open",
      traceId: "trace_open",
      error: {
        source: "flat-file",
        service: "test",
        environment: "production",
        severity: "error",
        message: "Test failure",
        occurredAt: "2026-08-29T12:00:00.000Z",
        organizationId: "org_default",
        attributes: {},
      },
    };
    const query = vi.fn(async (
      _statement: unknown,
      _parameters?: unknown[],
    ) => ({ rows: [], rowCount: 0 }));

    await appendOutboxChanges(
      { query } as unknown as SqlClient,
      { incidents: [incident] },
      { incidents: [normalizeIncident(incident, "org_default")] },
      "broker_test",
      new Set(["incidents"]),
    );

    expect(query).not.toHaveBeenCalled();
  });

  it("does not publish an incident whose only difference is a property set to undefined", async () => {
    const incident = { id: "inc_running", organizationId: "org_default", state: "active" };
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));

    await appendOutboxChanges(
      { query } as unknown as SqlClient,
      { incidents: [incident] },
      { incidents: [{ ...incident, pullRequestUrl: undefined }] },
      "broker_test",
      new Set(["incidents"]),
    );
    expect(query).not.toHaveBeenCalled();

    await appendOutboxChanges(
      { query } as unknown as SqlClient,
      { incidents: [incident] },
      { incidents: [{ ...incident, pullRequestUrl: "https://github.com/acme/app/pull/1" }] },
      "broker_test",
      new Set(["incidents"]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO faultline_outbox"),
      expect.arrayContaining(["incidents.changed", incident.id]),
    );
  });
});

function command(commandId: string, state: string) {
  return {
    organizationId: "org_default",
    envelope: { commandId },
    state,
    updatedAt: "2026-08-28T12:00:00.000Z",
  };
}

function audit(id: string) {
  return {
    id,
    organizationId: "org_default",
    at: "2026-08-28T12:00:00.000Z",
  };
}
