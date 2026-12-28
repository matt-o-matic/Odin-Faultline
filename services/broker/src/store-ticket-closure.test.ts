import { describe, expect, it, vi } from "vitest";
import { IncidentSchema, InvestigationJobSchema, RepositoryDesiredStateSchema, type AgentInventory } from "@faultline/contracts";
import { SessionCleanupStore } from "./store-session-cleanup.js";
import type { StoreContext } from "./store-context.js";
import { reconcilePublicationOutcome } from "./publication-outcome.js";

function fixture() {
  const now = "2026-09-19T12:00:00.000Z";
  const agent = { id: "dev_owner", organizationId: "org_test" } as AgentInventory;
  const incident = IncidentSchema.parse({ id: "inc_test", organizationId: agent.organizationId,
    correlationId: "cor_test", traceId: "trace_test", fingerprint: "failure", state: "closed", status: "resolved",
    severity: "error", title: "Failure", occurrences: 1, firstSeenAt: now, lastSeenAt: now, timeline: [],
    error: { organizationId: agent.organizationId, source: "flat-file", service: "app", environment: "production",
      severity: "error", message: "Failure", occurredAt: now, repository: { slug: "acme/reporter" } },
    closure: { code: "already-addressed", closedAt: now, closedBy: "system:pr-merge", note: "Merged" } });
  const job = InvestigationJobSchema.parse({ id: "job_test", organizationId: agent.organizationId,
    correlationId: "cor_test", traceId: "trace_test", incidentId: incident.id, repositorySlug: "acme/app",
    state: "complete", claimedBy: agent.id, createdAt: now, updatedAt: now,
    engineWorkspace: { stationId: agent.id, status: "retained", retainedAt: now },
    providerReferences: [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
      externalId: "4", url: "https://github.com/acme/app/pull/4", status: "MERGED" }] });
  const desiredState = RepositoryDesiredStateSchema.parse({ contractVersion: 1, schemaVersion: 1,
    organizationId: agent.organizationId, revisionId: "rev_live", authoredAt: now, authoredBy: "portal:test",
    configuration: { providerRegistrations: [{ id: "prg_github", organizationId: agent.organizationId,
      adapterId: "github", label: "GitHub", createdAt: now, updatedAt: now }],
      repositories: [{ slug: "acme/app", scm: { adapterId: "github", registrationId: "prg_github" },
        tracker: { adapterId: "github", registrationId: "prg_github" }, publication: { mode: "live" } }] } });
  const snapshot = { job, incident, desiredState, authoritativeJobId: job.id, newestJobId: job.id };
  const read = vi.fn(() => { throw new Error("Unbounded state read"); });
  const context = { read, backend: { readTicketClosureDocument: vi.fn(async () => snapshot) } } as unknown as StoreContext;
  return { agent, snapshot, read, store: new SessionCleanupStore(context) };
}

describe("linked ticket closure authorization", () => {
  it("uses a bounded current snapshot and the run repository", async () => {
    const f = fixture();
    expect(await f.store.authorizeTicketClosure(f.agent, f.snapshot.job.id)).toMatchObject({
      authorized: true, incident: { error: { repository: { slug: "acme/app" } } },
    });
    expect(f.read).not.toHaveBeenCalled();
  });

  it.each(["tenant", "owner", "workspace", "state", "authority", "newer", "duplicate", "manual", "reopened", "unmerged", "no-pr", "dry-run"])(
    "rejects %s without granting provider writes", async (condition) => {
      const f = fixture(), s = f.snapshot;
      if (condition === "tenant") f.agent.organizationId = "org_other";
      if (condition === "owner") f.agent.id = "dev_other";
      if (condition === "workspace") s.job.engineWorkspace!.stationId = "dev_other";
      if (condition === "state") s.job.state = "running-engine";
      if (condition === "authority") s.authoritativeJobId = "job_other";
      if (condition === "newer") s.newestJobId = "job_other";
      if (condition === "duplicate") s.incident.duplicateOfIncidentId = "inc_other";
      if (condition === "manual") s.incident.closure!.closedBy = "portal:operator";
      if (condition === "reopened") { s.incident.state = "open"; s.incident.closure = undefined; }
      if (condition === "unmerged") s.job.providerReferences[0]!.status = "CLOSED";
      if (condition === "no-pr") s.job.providerReferences = [];
      if (condition === "dry-run") s.desiredState.configuration.repositories[0]!.publication.mode = "dry-run";
      expect(await f.store.authorizeTicketClosure(f.agent, s.job.id)).toMatchObject({ authorized: false });
    },
  );

  it.each(["Incident reopened", "Incident classification updated"])("does not override %s with a stale merge", (label) => {
    const { snapshot: s } = fixture();
    s.incident.state = "open";
    s.incident.closure = undefined;
    s.incident.timeline.push({ id: "event_reopen", at: "2026-09-19T13:00:00.000Z", kind: "status", label,
      detail: "closed/resolved → open/triaged · portal:operator" });
    reconcilePublicationOutcome(s.incident, s.job, "2026-09-19T14:00:00.000Z");
    expect(s.incident.state).toBe("open");
    expect(s.incident.closure).toBeUndefined();
  });
});
