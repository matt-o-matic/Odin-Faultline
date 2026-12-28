import { activeTestAgent, observedTestError } from "./approval-test-fixtures.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrokerStore } from "./store.js";
import { SessionCleanupStore } from "./store-session-cleanup.js";
import type { StoreContext } from "./store-context.js";
import type { AgentInventory, InvestigationJob } from "@faultline/contracts";

let directory: string;
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

describe("publication outcome", () => {
  it("runs verification manually after publication while keeping the PR and thread", async () => {
    directory = await mkdtemp(join(tmpdir(), "faultline-manual-verification-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const queued = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const reference = { organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github" as const,
      kind: "pull-request" as const, externalId: "8", url: "https://github.com/acme/api/pull/8", status: "OPEN" };
    await store.updateJob(queued!.id, {
      state: "complete", engineId: "codex", engineSessionId: "thread_existing", engineSessionResumable: true,
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString(), baselineRevision: "a".repeat(40) },
      providerReferences: [reference],
    });
    expect((await store.getRunDetail(queued!.id, DEFAULT_ORGANIZATION_ID))?.actions.revalidate.allowed).toBe(true);
    const result = await store.queueVerificationResume(DEFAULT_ORGANIZATION_ID, queued!.id, "operator");
    expect(result?.job).toMatchObject({ state: "queued", engineSessionId: "thread_existing", providerReferences: [reference] });
    expect(result?.job.pendingVerificationResume?.sourceAttemptId).toBeUndefined();
    expect(result?.job.verificationAttempts?.at(-1)).toMatchObject({ source: "manual-revalidation", status: "queued" });
    await expect(store.queueVerificationResume(DEFAULT_ORGANIZATION_ID, queued!.id, "operator")).rejects.toThrow();
  });


  it("lets the operator accept a failed run's work and then closes it when the PR merges", async () => {
    directory = await mkdtemp(join(tmpdir(), "faultline-accept-work-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const queued = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const reference = { organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github" as const,
      kind: "pull-request" as const, externalId: "95", url: "https://github.com/acme/api/pull/95", status: "OPEN" };
    await store.updateJob(queued!.id, {
      state: "failed", message: "T3 interrupted the selected execution route.",
      engineId: "t3", engineSessionId: "thread_failed", engineSessionResumable: true,
      t3Automation: { mode: "paused", reason: "stop-now", cursor: 9, gapDetected: false },
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString(), baselineRevision: "a".repeat(40) },
      providerReferences: [reference],
    });
    expect((await store.getRunDetail(queued!.id, DEFAULT_ORGANIZATION_ID))?.actions.acceptWork?.allowed).toBe(true);

    const accepted = await store.acceptRunWork(DEFAULT_ORGANIZATION_ID, queued!.id, "oidc:test:admin");
    expect(accepted).toMatchObject({
      state: "complete", control: "operator", claimedBy: agent.id,
      verification: { tier: "operator-override", passed: true },
      t3Automation: { mode: "paused", reason: "accepted" },
    });
    expect(accepted?.pendingEngineFollowUp).toBeUndefined();
    expect(await store.getIncident(recorded.incident.id, DEFAULT_ORGANIZATION_ID))
      .toMatchObject({ state: "active", status: "triaged", pullRequestUrl: reference.url });
    // Accepting again is a no-op rather than an error.
    expect((await store.acceptRunWork(DEFAULT_ORGANIZATION_ID, queued!.id, "oidc:test:admin"))?.state).toBe("complete");

    await store.setPullRequestStatus(agent, queued!.id, { ...reference, status: "MERGED" });
    expect(await store.getIncident(recorded.incident.id, DEFAULT_ORGANIZATION_ID))
      .toMatchObject({ state: "closed", status: "resolved", closure: { closedBy: "system:pr-merge" } });
  });

  it("refuses to accept work while a station is still executing the run", async () => {
    directory = await mkdtemp(join(tmpdir(), "faultline-accept-running-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const queued = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    await store.claimNextJob(agent.id, new Set(["acme/payments"]), DEFAULT_ORGANIZATION_ID, 60);
    await store.updateJob(queued!.id, {
      state: "running-engine", engineId: "t3", engineSessionId: "thread_live",
      providerReferences: [{ organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github",
        kind: "pull-request", externalId: "96", url: "https://github.com/acme/api/pull/96", status: "OPEN" }],
    });
    await expect(store.acceptRunWork(DEFAULT_ORGANIZATION_ID, queued!.id, "oidc:test:admin"))
      .rejects.toThrow(/stop the running turn/i);
    expect((await store.getRunDetail(queued!.id, DEFAULT_ORGANIZATION_ID))?.actions.acceptWork?.allowed).toBe(false);
  });

  it("completes a failed run and closes its incident when the recorded PR turns out merged", async () => {
    directory = await mkdtemp(join(tmpdir(), "faultline-merged-failed-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const agent = await activeTestAgent(store);
    const recorded = await store.recordError(observedTestError());
    const queued = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const reference = { organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github" as const,
      kind: "pull-request" as const, externalId: "97", url: "https://github.com/acme/api/pull/97", status: "OPEN" };
    await store.updateJob(queued!.id, {
      state: "failed", engineId: "t3", engineSessionId: "thread_failed_merged", engineSessionResumable: true,
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString(), baselineRevision: "a".repeat(40) },
      providerReferences: [reference],
    });
    // The station watches every recorded, unmerged PR whatever the run state.
    expect((await store.listSessionCleanupCandidates(agent)).map((candidate) => candidate.job.id)).toEqual([queued!.id]);

    const merged = await store.setPullRequestStatus(agent, queued!.id, { ...reference, status: "MERGED" });
    expect(merged).toMatchObject({ state: "complete", claimedBy: agent.id });
    expect(await store.getIncident(recorded.incident.id, DEFAULT_ORGANIZATION_ID))
      .toMatchObject({ state: "closed", status: "resolved", closure: { closedBy: "system:pr-merge" } });
  });

  it.each(["OPEN", "MERGED"])("reconciles a verified run with an existing %s PR instead of requesting creation approval", async (status) => {
    directory = await mkdtemp(join(tmpdir(), "faultline-publication-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const recorded = await store.recordError({
      organizationId: DEFAULT_ORGANIZATION_ID, source: "flat-file", service: "payments",
      environment: "production", severity: "error", message: "Settlement timed out",
      occurredAt: "2026-09-11T18:00:00.000Z", repository: { slug: "acme/payments" }, attributes: {},
    });
    const job = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const now = new Date().toISOString();
    const updated = await store.updateJob(job!.id, {
      state: "awaiting-publication-approval",
      verification: { tier: "full-suite", commands: [], commandResults: [], passed: true,
        summary: "Passed", startedAt: now, completedAt: now },
      providerAudits: [{ passed: true, checkedAt: now, unexplainedCommits: [], unexplainedReferences: [] }],
      engineWorkspace: { status: "retained", stationId: "dev_owner", retainedAt: now },
      providerReferences: [{ organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github", kind: "pull-request",
        externalId: "8", url: "https://github.com/acme/payments/pull/8", status }],
    });
    expect(updated).toMatchObject({ state: "complete", claimedBy: "dev_owner" });
    expect(updated?.pendingVerificationResume).toBeUndefined();
    expect(updated?.leaseExpiresAt).toBeUndefined();
    const detail = await store.getRunDetail(job!.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.mode).toBe("done");
    expect(detail?.actions.approve?.allowed).not.toBe(true);
    expect(detail?.incident).toMatchObject({
      state: status === "MERGED" ? "closed" : "active",
      status: status === "MERGED" ? "resolved" : "triaged",
    });
  });

  it("never watches a run again once its PR closes without merging, unless another PR is still open", async () => {
    const checkedAt = Date.parse("2026-09-11T18:00:00.000Z");
    const agent = { id: "dev_polling", organizationId: DEFAULT_ORGANIZATION_ID } as AgentInventory;
    const closed = { kind: "pull-request", status: "CLOSED" };
    const job = {
      id: "job_closed", incidentId: "inc_closed", organizationId: agent.organizationId,
      claimedBy: agent.id, state: "complete", engineWorkspace: { stationId: agent.id }, providerReferences: [closed],
      sessionCleanup: { status: "pending", eligibleAt: new Date(checkedAt).toISOString(),
        lastCheckedAt: new Date(checkedAt).toISOString(), nextCheckAt: new Date(checkedAt).toISOString(),
        attempts: 1, archivedSessionIds: [] },
    } as unknown as InvestigationJob;
    const store = new SessionCleanupStore({ backend: {}, read: async () => ({ jobs: [job],
      incidents: [{ id: job.incidentId, organizationId: agent.organizationId }] }) } as unknown as StoreContext);
    for (const state of ["complete", "failed"] as const) {
      job.state = state;
      for (const later of [300_000, 30 * 24 * 60 * 60_000]) {
        expect(await store.listSessionCleanupCandidates(agent, new Date(checkedAt + later).toISOString())).toEqual([]);
      }
    }
    job.providerReferences = [closed, { kind: "pull-request", status: "OPEN" }] as InvestigationJob["providerReferences"];
    expect(await store.listSessionCleanupCandidates(agent, new Date(checkedAt + 300_000).toISOString())).toHaveLength(1);
  });

  it("checks an open PR every 300 seconds regardless of cleanup backoff", async () => {
    const status = "OPEN";
    const checkedAt = Date.parse("2026-09-11T18:00:00.000Z");
    const agent = { id: "dev_polling", organizationId: DEFAULT_ORGANIZATION_ID } as AgentInventory;
    const job = {
      id: "job_polling", incidentId: "inc_polling", organizationId: agent.organizationId,
      claimedBy: agent.id, state: "complete", engineWorkspace: { stationId: agent.id },
      providerReferences: [{ kind: "pull-request", status }],
      sessionCleanup: { status: "pending", eligibleAt: new Date(checkedAt).toISOString(),
        lastCheckedAt: new Date(checkedAt).toISOString(), nextCheckAt: new Date(checkedAt).toISOString(),
        attempts: 1, archivedSessionIds: [] },
    } as unknown as InvestigationJob;
    const store = new SessionCleanupStore({ backend: {}, read: async () => ({ jobs: [job],
      incidents: [{ id: job.incidentId, organizationId: agent.organizationId }] }) } as unknown as StoreContext);
    for (const cleanupStatus of ["pending", "timed-out"] as const) {
      job.sessionCleanup!.status = cleanupStatus;
      for (const nextCheckDelay of [60_000, 24 * 60 * 60_000]) {
        job.sessionCleanup!.nextCheckAt = new Date(checkedAt + nextCheckDelay).toISOString();
        expect(await store.listSessionCleanupCandidates(agent, new Date(checkedAt + 299_999).toISOString())).toEqual([]);
        expect(await store.listSessionCleanupCandidates(agent, new Date(checkedAt + 300_000).toISOString())).toHaveLength(1);
      }
    }
  });

  it("paces PR discovery for a run with no PR by its last Hub activity", async () => {
    const day = 24 * 60 * 60_000;
    const activeAt = Date.parse("2026-10-01T12:00:00.000Z");
    const agent = { id: "dev_polling", organizationId: DEFAULT_ORGANIZATION_ID } as AgentInventory;
    const job = {
      id: "job_discovery", incidentId: "inc_discovery", organizationId: agent.organizationId,
      claimedBy: agent.id, state: "failed", repositorySlug: "acme/api",
      updatedAt: new Date(activeAt - 7 * day).toISOString(), lastActivityAt: new Date(activeAt).toISOString(),
      engineWorkspace: { stationId: agent.id, status: "retained" },
      providerReferences: [{ kind: "issue", status: "OPEN" }],
      sessionCleanup: { status: "pending", eligibleAt: new Date(activeAt).toISOString(),
        nextCheckAt: new Date(activeAt).toISOString(), attempts: 1, archivedSessionIds: [] },
    } as unknown as InvestigationJob & { lastActivityAt?: string };
    const store = new SessionCleanupStore({ backend: {}, read: async () => ({ jobs: [job],
      incidents: [{ id: job.incidentId, organizationId: agent.organizationId, error: {} }] }) } as unknown as StoreContext);
    const due = async (sinceActivity: number, sinceChecked: number) => {
      job.sessionCleanup!.lastCheckedAt = new Date(activeAt + sinceActivity - sinceChecked).toISOString();
      return (await store.listSessionCleanupCandidates(agent, new Date(activeAt + sinceActivity).toISOString())).length === 1;
    };
    // Every five minutes for a day after the last activity.
    expect(await due(day - 1, 299_999)).toBe(false);
    expect(await due(day - 1, 300_000)).toBe(true);
    // Hourly from a day until thirty days.
    expect(await due(day, 300_000)).toBe(false);
    expect(await due(day, 3_599_999)).toBe(false);
    expect(await due(day, 3_600_000)).toBe(true);
    expect(await due(30 * day - 1, 3_600_000)).toBe(true);
    // Never after thirty days, even when it has never been checked.
    expect(await due(30 * day, 7 * day)).toBe(false);
    delete job.sessionCleanup!.lastCheckedAt;
    expect((await store.listSessionCleanupCandidates(agent, new Date(activeAt + 2 * day).toISOString())).length).toBe(1);
    expect(await store.listSessionCleanupCandidates(agent, new Date(activeAt + 30 * day).toISOString())).toEqual([]);
    // New activity restores the five-minute pace.
    job.lastActivityAt = new Date(activeAt + 40 * day).toISOString();
    expect(await due(40 * day + 60_000, 300_000)).toBe(true);
    // Runs from before the activity clock fall back to their last update.
    delete job.lastActivityAt;
    expect(await due(23 * day - 1, 3_600_000)).toBe(true);
    expect(await due(23 * day, 7 * day)).toBe(false);
  });

  it("holds a completed run with no PR to both its cleanup backoff and the discovery pace", async () => {
    const day = 24 * 60 * 60_000;
    const activeAt = Date.parse("2026-10-01T12:00:00.000Z");
    const now = activeAt + 2 * day;
    const agent = { id: "dev_polling", organizationId: DEFAULT_ORGANIZATION_ID } as AgentInventory;
    const job = {
      id: "job_removed", incidentId: "inc_removed", organizationId: agent.organizationId,
      claimedBy: agent.id, state: "complete", updatedAt: new Date(activeAt).toISOString(),
      engineWorkspace: { stationId: agent.id, status: "removed" }, providerReferences: [],
      sessionCleanup: { status: "pending", eligibleAt: new Date(activeAt).toISOString(),
        lastCheckedAt: new Date(now - 600_000).toISOString(), nextCheckAt: new Date(now - 300_000).toISOString(),
        attempts: 3, archivedSessionIds: [] },
    } as unknown as InvestigationJob;
    const store = new SessionCleanupStore({ backend: {}, read: async () => ({ jobs: [job],
      incidents: [{ id: job.incidentId, organizationId: agent.organizationId }] }) } as unknown as StoreContext);
    expect(await store.listSessionCleanupCandidates(agent, new Date(now).toISOString())).toEqual([]);
    job.sessionCleanup!.lastCheckedAt = new Date(now - 3_600_000).toISOString();
    expect(await store.listSessionCleanupCandidates(agent, new Date(now).toISOString())).toHaveLength(1);
    job.sessionCleanup!.nextCheckAt = new Date(now + 1).toISOString();
    expect(await store.listSessionCleanupCandidates(agent, new Date(now).toISOString())).toEqual([]);
  });

  it("keeps an incident active and records provider links when publication completes", async () => {
    directory = await mkdtemp(join(tmpdir(), "faultline-publication-"));
    const store = new BrokerStore(join(directory, "store.json"));
    await store.initialize();
    const recorded = await store.recordError({
      organizationId: DEFAULT_ORGANIZATION_ID, source: "flat-file", service: "payments",
      environment: "production", severity: "error", message: "Settlement timed out",
      occurredAt: "2026-09-11T18:00:00.000Z", repository: { slug: "acme/payments" }, attributes: {},
    });
    const job = await store.createJob(recorded.incident.id, DEFAULT_ORGANIZATION_ID);
    const url = "https://github.com/acme/payments/pull/8";
    await store.updateJob(job!.id, { state: "complete", providerReferences: [{
      organizationId: DEFAULT_ORGANIZATION_ID, adapterId: "github", kind: "pull-request",
      externalId: "8", url, status: "OPEN",
    }] });
    const detail = await store.getRunDetail(job!.id, DEFAULT_ORGANIZATION_ID);
    expect(detail?.incident).toMatchObject({ state: "active", status: "triaged", pullRequestUrl: url });
    expect(detail?.incident.closure).toBeUndefined();
    const legacy = { ...detail!.job, claimedBy: "dev_legacy", sessionCleanup: undefined,
      engineWorkspace: { status: "removed", stationId: "dev_legacy" } };
    const lifecycle = new SessionCleanupStore({ backend: {}, read: async () => ({ jobs: [legacy], incidents: [detail!.incident] }) } as unknown as StoreContext);
    const candidates = await lifecycle.listSessionCleanupCandidates({ id: "dev_legacy", organizationId: DEFAULT_ORGANIZATION_ID } as AgentInventory);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.job.sessionCleanup).toMatchObject({ status: "pending", attempts: 0 });
    expect(legacy.sessionCleanup).toBeUndefined();
  });

});
