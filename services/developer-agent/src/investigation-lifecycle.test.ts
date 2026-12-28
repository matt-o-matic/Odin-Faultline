import {
  RepositoryPolicySchema,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type ProviderAdapter,
  type ProviderObjectReference,
  type RunFollowUpSession,
} from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import { InvestigationLifecycle } from "./investigation-lifecycle.js";

describe("investigation lifecycle", () => {
  it("reads takeover prompt history before archival using actual merge time without running the engine", async () => {
    const f = lifecycleFixture();
    const mergedAt = "2026-09-27T19:00:00.000Z";
    f.job.providerReferences[1]!.mergedAt = mergedAt;
    const events: string[] = [];
    f.engine.run = vi.fn();
    f.engine.readSessionPromptCount = vi.fn(async (_sessionId, cutoff) => {
      events.push("read");
      return { count: 6, status: "complete" as const, observedAt: "2026-09-27T20:00:00.000Z", mergedAt: cutoff };
    });
    f.engine.archiveSession = async () => { events.push("archive"); };
    await f.lifecycle.reconcileSessionCleanup();
    expect(f.engine.readSessionPromptCount).toHaveBeenCalledExactlyOnceWith("thread_fixture", mergedAt, expect.any(AbortSignal));
    expect(events).toEqual(["read", "archive"]);
    expect(f.cleanupUpdates[0]?.followUpSessions).toEqual([
      expect.objectContaining({ sessionId: "thread_fixture", count: 6, mergedAt }),
    ]);
    expect(f.engine.run).not.toHaveBeenCalled();
  });

  it("records unavailable prompt telemetry without preventing merged-run cleanup", async () => {
    const f = lifecycleFixture();
    f.engine.readSessionPromptCount = async () => { throw new Error("Archived thread unavailable"); };
    f.engine.archiveSession = vi.fn();
    await f.lifecycle.reconcileSessionCleanup();
    expect(f.cleanupUpdates[0]?.followUpSessions).toEqual([
      expect.objectContaining({ sessionId: "thread_fixture", status: "unavailable" }),
    ]);
    expect(f.cleanupUpdates.at(-1)?.cleanup.status).toBe("complete");
  });
  it.each(["OPEN", "MERGED", undefined])("discovers a takeover PR (%s) without restarting or cleaning the run", async (status) => {
    const f = lifecycleFixture();
    const reference = { ...f.job.providerReferences[1]!, status: status ?? "OPEN" };
    f.job.providerReferences = [f.job.providerReferences[0]!];
    f.job.state = "failed";
    f.provider.findBranchChangeRequest = vi.fn().mockResolvedValue(status ? reference : undefined);
    f.engine.archiveSession = vi.fn();
    f.cleanup = vi.fn();
    f.rebuild();
    await f.lifecycle.reconcileSessionCleanup();
    expect(f.provider.findBranchChangeRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      branch: `faultline/${f.job.incidentId.replace(/^inc_/, "").slice(0, 12)}-lifecycl`, baseBranch: "main",
    }));
    expect(f.cleanupUpdates).toHaveLength(1);
    expect(f.cleanupUpdates[0]?.providerReferences).toEqual(status ? [reference] : undefined);
    expect(Date.parse(f.cleanupUpdates[0]!.cleanup.nextCheckAt) - Date.parse(f.cleanupUpdates[0]!.cleanup.lastCheckedAt!)).toBe(300_000);
    expect(f.engine.archiveSession).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.commentUpdates).toEqual([]);
    expect(f.job.state).toBe("failed");
  });

  it("reports a verified merge even when issue-comment publication fails", async () => {
    const fixture = lifecycleFixture();
    fixture.job.investigationComment = undefined;
    fixture.provider.upsertIssueComment = async () => {
      throw new Error("GitHub issue comment URL does not match the recorded issue.");
    };
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.cleanupUpdates.flatMap((update) => update.providerReferences ?? []))
      .toContainEqual(expect.objectContaining({ kind: "pull-request", status: "MERGED" }));
  });
  it("maintains one technical issue comment with the run result", async () => {
    const fixture = lifecycleFixture();
    let publishedBody = "";
    fixture.provider.upsertIssueComment = async (request) => {
      publishedBody = request.body;
      return {
        adapterId: "github",
        externalId: "441",
        url: "https://github.com/acme/api/issues/42#issuecomment-441",
      };
    };

    await fixture.lifecycle.publishInvestigationComment(
      fixture.job.id,
      `https://faultline.example/runs?run=${fixture.job.id}`,
    );

    expect(publishedBody).toContain("## Faultline investigation result");
    expect(publishedBody).toContain("## Root cause");
    expect(publishedBody).toContain("Connection retries were incomplete.");
    expect(publishedBody).toContain(
      `https://faultline.example/runs?run=${fixture.job.id}`,
    );
    expect(fixture.commentUpdates).toEqual([
      expect.objectContaining({
        status: "synchronized",
        attempts: 2,
        contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        comment: expect.objectContaining({ externalId: "441" }),
      }),
    ]);
  });

  it("archives Codex before cleaning a future eligible worktree", async () => {
    const fixture = lifecycleFixture();
    const events: string[] = [];
    fixture.engine.archiveSession = async (sessionId) => {
      events.push(`archive:${sessionId}`);
    };
    fixture.cleanup = async (jobId) => {
      events.push(`cleanup:${jobId}`);
      return true;
    };
    fixture.rebuild();

    await fixture.lifecycle.reconcileSessionCleanup();

    expect(events).toEqual([
      "archive:thread_fixture",
      `cleanup:${fixture.job.id}`,
    ]);
    expect(fixture.cleanupUpdates.map((update) => update.cleanup.status))
      .toEqual(["pending", "pending", "archiving", "cleaning", "complete"]);
  });

  it("retries a failed recurrence comment independently before cleanup", async () => {
    const fixture = lifecycleFixture();
    fixture.job.recurrenceComment = {
      status: "failed",
      attempts: 1,
      contentSha256: "b".repeat(64),
      lastAttemptAt: fixture.job.updatedAt,
      failure: "Provider was temporarily unavailable.",
    };
    fixture.engine.archiveSession = async () => undefined;
    let publishedBody = "";
    fixture.provider.upsertIssueComment = async (request) => {
      if (request.operationKey.endsWith(":recurrence")) publishedBody = request.body;
      return {
        adapterId: "github",
        externalId: "442",
        url: "https://github.com/acme/api/issues/42#issuecomment-442",
      };
    };

    await fixture.lifecycle.reconcileSessionCleanup();

    expect(publishedBody).toContain("## Faultline recurrence");
    expect(fixture.recurrenceUpdates).toEqual([
      expect.objectContaining({
        status: "synchronized",
        attempts: 2,
        comment: expect.objectContaining({ externalId: "442" }),
      }),
    ]);
    expect(fixture.cleanupUpdates.map((update) => update.cleanup.status))
      .toEqual(["pending", "pending", "archiving", "cleaning", "complete"]);
  });

  it("runs cleanup reconciliation as a single flight", async () => {
    const fixture = lifecycleFixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.holdCleanupList = held;
    fixture.rebuild();

    const first = fixture.lifecycle.reconcileSessionCleanup();
    const second = fixture.lifecycle.reconcileSessionCleanup();
    release();
    await Promise.all([first, second]);

    expect(fixture.cleanupListRequests).toBe(1);
  });

  it.each(["OPEN", "CLOSED"])("never closes tickets for a %s unmerged PR", async (status) => {
    const fixture = lifecycleFixture();
    fixture.job.providerReferences[1]!.status = status;
    fixture.provider.closeIssue = vi.fn();
    fixture.provider.upsertIssueComment = vi.fn();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.provider.closeIssue).not.toHaveBeenCalled();
    expect(fixture.provider.upsertIssueComment).not.toHaveBeenCalled();
  });

  it("closes every linked ticket after merge with stable comment operation keys", async () => {
    const fixture = lifecycleFixture();
    fixture.job.providerReferences[0]!.status = "OPEN";
    fixture.job.providerReferences.push({
      ...fixture.job.providerReferences[0]!, externalId: "43", url: "https://github.com/acme/api/issues/43",
    });
    fixture.provider.closeIssue = vi.fn(async (input) => ({ ...input.reference, status: "CLOSED" }));
    fixture.provider.upsertIssueComment = vi.fn(async () => ({ externalId: "1", url: "https://github.com/acme/api/issues/42#issuecomment-1" }));
    fixture.engine.archiveSession = vi.fn();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.provider.closeIssue).toHaveBeenCalledTimes(2);
    expect(fixture.provider.upsertIssueComment).toHaveBeenCalledWith(expect.objectContaining({
      operationKey: "job_lifecycle:merged:github:42", body: expect.stringContaining("https://github.com/acme/api/pull/84"),
    }));
    expect(fixture.cleanupUpdates.at(-1)!.cleanup.status).toBe("complete");
  });

  it("reports partial closure and retries a failed linked ticket without cleanup", async () => {
    const fixture = lifecycleFixture();
    fixture.job.providerReferences.push({
      ...fixture.job.providerReferences[0]!, externalId: "43", url: "https://github.com/acme/api/issues/43",
    });
    fixture.provider.closeIssue = vi.fn(async (input) => {
      if (input.reference.externalId === "43") throw new Error("Tracker unavailable");
      return { ...input.reference, status: "CLOSED" };
    });
    fixture.cleanup = vi.fn();
    fixture.rebuild();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.cleanup).not.toHaveBeenCalled();
    expect(fixture.cleanupUpdates.some((update) => update.providerReferences?.some((ref) => ref.externalId === "42" && ref.status === "CLOSED"))).toBe(true);
    expect(fixture.cleanupUpdates.at(-1)!.cleanup).toMatchObject({ status: "pending", failure: "Tracker unavailable" });
  });

  it("fails closed when Hub does not authorize closure", async () => {
    const fixture = lifecycleFixture();
    fixture.authorized = false;
    fixture.provider.closeIssue = vi.fn();
    fixture.provider.upsertIssueComment = vi.fn();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.provider.closeIssue).not.toHaveBeenCalled();
    expect(fixture.provider.upsertIssueComment).not.toHaveBeenCalled();
    expect(fixture.cleanupUpdates.at(-1)!.cleanup.failure).toMatch(/not authorized/);
  });

  it("does not close a cross-tenant or unconfigured linked ticket", async () => {
    const fixture = lifecycleFixture();
    fixture.job.providerReferences[0]!.organizationId = "org_other";
    fixture.provider.closeIssue = vi.fn();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.provider.closeIssue).not.toHaveBeenCalled();
    expect(fixture.cleanupUpdates.at(-1)!.cleanup.status).toBe("pending");
  });

  it("does not write using stale provider bindings after a policy change", async () => {
    const fixture = lifecycleFixture();
    fixture.stalePolicy = true;
    fixture.provider.closeIssue = vi.fn();
    fixture.provider.upsertIssueComment = vi.fn();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.provider.closeIssue).not.toHaveBeenCalled();
    expect(fixture.provider.upsertIssueComment).not.toHaveBeenCalled();
    expect(fixture.cleanupUpdates.at(-1)!.cleanup.failure).toMatch(/policy changed/);
  });

  it("does not mark cleanup complete when the workspace cannot be confirmed", async () => {
    const fixture = lifecycleFixture();
    fixture.engine.archiveSession = vi.fn();
    fixture.cleanup = async () => false;
    fixture.rebuild();
    await fixture.lifecycle.reconcileSessionCleanup();
    expect(fixture.cleanupUpdates.at(-1)!.cleanup).toMatchObject({
      status: "pending", failure: expect.stringContaining("workspace could not be confirmed"),
    });
  });

  it("backs off open provider cleanup checks and eventually stops", async () => {
    const fixture = lifecycleFixture();
    fixture.job.providerReferences = fixture.job.providerReferences.map((reference) => ({
      ...reference,
      status: "OPEN",
    }));
    fixture.job.sessionCleanup = {
      ...fixture.job.sessionCleanup!,
      attempts: 1_294,
      eligibleAt: new Date(Date.now() - 4 * 24 * 60 * 60_000).toISOString(),
    };

    await fixture.lifecycle.reconcileSessionCleanup();

    const backedOff = fixture.cleanupUpdates.at(-1)!.cleanup;
    expect(backedOff).toMatchObject({ status: "pending", attempts: 1_295 });
    expect(Date.parse(backedOff.nextCheckAt) - Date.parse(backedOff.lastCheckedAt!))
      .toBe(24 * 60 * 60_000);

    fixture.cleanupUpdates.length = 0;
    fixture.job.sessionCleanup = {
      ...backedOff,
      eligibleAt: new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString(),
      nextCheckAt: new Date().toISOString(),
    };
    await fixture.lifecycle.reconcileSessionCleanup();

    expect(fixture.cleanupUpdates.at(-1)!.cleanup).toMatchObject({
      status: "timed-out",
      attempts: 1_296,
      failure: expect.stringMatching(/stopped after 30 days/i),
    });
  });
});

function lifecycleFixture() {
  const incident = testIncident();
  const issue = {
    organizationId: incident.organizationId,
    adapterId: "github" as const,
    kind: "issue" as const,
    externalId: "42",
    url: "https://github.com/acme/api/issues/42",
    title: incident.title,
    status: "CLOSED",
    repositorySlug: "acme/api",
  };
  const pullRequest = {
    ...issue,
    kind: "pull-request" as const,
    externalId: "84",
    url: "https://github.com/acme/api/pull/84",
    status: "MERGED",
  };
  const job: InvestigationJob = {
    id: "job_lifecycle",
    organizationId: incident.organizationId,
    correlationId: incident.correlationId,
    traceId: incident.traceId,
    incidentId: incident.id,
    state: "complete",
    attempts: 1,
    createdAt: incident.firstSeenAt,
    updatedAt: incident.lastSeenAt,
    providerReferences: [issue, pullRequest],
    duplicateCandidates: [],
    engineId: "codex",
    engineSessionId: "thread_fixture",
    codexThreadId: "thread_fixture",
    engineSummary: [
      "## Root cause",
      "",
      "Connection retries were incomplete.",
      "",
      "## Investigation findings",
      "",
      "The refusal escaped the transient classifier.",
    ].join("\n"),
    investigationComment: {
      status: "synchronized",
      attempts: 1,
      contentSha256: "a".repeat(64),
      lastAttemptAt: incident.lastSeenAt,
      synchronizedAt: incident.lastSeenAt,
    },
    sessionCleanup: {
      eligibleAt: new Date().toISOString(),
      status: "pending",
      attempts: 0,
      nextCheckAt: incident.lastSeenAt,
      archivedSessionIds: [],
    },
  };
  const policy = RepositoryPolicySchema.parse({
    slug: "acme/api",
    localPath: "/source/acme-api",
    scm: { adapterId: "github" },
    tracker: { adapterId: "github" },
    publication: { mode: "live" },
  });
  const provider = {
    id: "github",
    capabilities: new Set(),
    async searchDuplicates() {
      return { outcome: "none" as const };
    },
    async getReferenceStatus(reference: ProviderObjectReference) {
      return reference;
    },
    async closeIssue(input: { reference: ProviderObjectReference }) {
      return { ...input.reference, status: "CLOSED" };
    },
    async upsertIssueComment() {
      return { externalId: "1", url: "https://github.com/acme/api/issues/42#issuecomment-1" };
    },
  } as unknown as ProviderAdapter;
  const engine = {
    id: "codex",
    classification: { nanoClass: true, miniClass: true },
  } as EngineAdapter;
  const commentUpdates: unknown[] = [];
  const recurrenceUpdates: unknown[] = [];
  const cleanupUpdates: Array<{
    cleanup: NonNullable<InvestigationJob["sessionCleanup"]>;
    providerReferences?: ProviderObjectReference[];
    followUpSessions?: RunFollowUpSession[];
  }> = [];
  const state = {
    job,
    provider,
    engine,
    commentUpdates,
    recurrenceUpdates,
    cleanupUpdates,
    cleanupListRequests: 0,
    authorized: true,
    stalePolicy: false,
    holdCleanupList: undefined as Promise<void> | undefined,
    cleanup: async (_jobId: string) => true,
    lifecycle: undefined as unknown as InvestigationLifecycle,
    rebuild() {
      this.lifecycle = new InvestigationLifecycle({
        brokerRequest: async (path, init) => {
          if (path === "/api/agent/session-cleanup") {
            this.cleanupListRequests += 1;
            await this.holdCleanupList;
            return Response.json([{ job, incident }]);
          }
          if (path.endsWith("/investigation-result")) {
            return Response.json({ job, incident });
          }
          if (path.endsWith("/ticket-closure")) {
            return Response.json({ authorized: this.authorized, bindings: {
              scm: policy.scm, tracker: this.stalePolicy ? { adapterId: "jira", projectKey: "OTHER" } : policy.tracker,
            } });
          }
          if (path.endsWith("/investigation-comment")) {
            commentUpdates.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true });
          }
          if (path.endsWith("/recurrence-comment")) {
            recurrenceUpdates.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true });
          }
          if (path.endsWith("/session-cleanup")) {
            cleanupUpdates.push(JSON.parse(String(init?.body)));
            return Response.json({ ok: true });
          }
          return new Response(null, { status: 404 });
        },
        engine,
        getPolicy: (slug) => slug === policy.slug ? policy : undefined,
        getProvider: () => provider,
        isJobActive: () => false,
        cleanupWorkspace: (jobId) => this.cleanup(jobId),
      });
    },
  };
  state.rebuild();
  return state;
}

function testIncident(): Incident {
  const occurredAt = "2026-07-29T12:00:00.000Z";
  return {
    id: "inc_lifecycle",
    organizationId: "org_test",
    correlationId: "cor_test",
    traceId: "trace_test",
    fingerprint: "lifecycle",
    state: "closed",
    status: "resolved",
    severity: "error",
    title: "Connection refused",
    error: {
      organizationId: "org_test",
      source: "flat-file",
      service: "api",
      environment: "production",
      severity: "error",
      message: "connect ECONNREFUSED",
      occurredAt,
      repository: { slug: "acme/api", defaultBranch: "main" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}
