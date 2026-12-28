import { describe, expect, it, vi } from "vitest";
import {
  RepositoryPolicySchema,
  type AgentInventory,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
} from "@faultline/contracts";
import { RunLifecycleStore } from "./store-run-lifecycle.js";
import { SessionCleanupStore } from "./store-session-cleanup.js";
import { ConversationStore } from "./store-conversations.js";
import type { StoreContext } from "./store-context.js";
import { GitHubProviderAdapter } from "../../developer-agent/src/github.js";
import { refreshPullRequest } from "../../developer-agent/src/pull-request-refresh.js";
import { InvestigationLifecycle } from "../../developer-agent/src/investigation-lifecycle.js";

function fixture(repositorySlug: string | undefined = "acme/website") {
  const agent = { id: "dev_owner", organizationId: "org_test" } as AgentInventory;
  const incident = {
    id: "inc_test", organizationId: agent.organizationId,
    title: "Publish SMS terms", state: "active", status: "triaged", timeline: [],
    error: { repository: { slug: "acme/reporter", defaultBranch: "reporter-main" } },
  } as unknown as Incident;
  const job = {
    id: "job_test", incidentId: incident.id, organizationId: agent.organizationId,
    correlationId: "cor_test", traceId: "trace_test",
    state: "complete", claimedBy: agent.id, repositorySlug,
    createdAt: "2026-09-17T14:00:00Z", updatedAt: "2026-09-17T14:00:00Z", attempts: 1,
    engineId: "codex", engineSessionId: "session_test", engineSummary: "Published SMS terms.",
    engineWorkspace: { stationId: agent.id, status: "retained", retainedAt: "2026-09-17T14:00:00Z" },
    duplicateCandidates: [],
    providerReferences: [
      { organizationId: agent.organizationId, adapterId: "github", kind: "issue",
        externalId: "3", url: "https://github.com/acme/website/issues/3", status: "OPEN" },
      { organizationId: agent.organizationId, adapterId: "github", kind: "pull-request",
        externalId: "4", url: "https://github.com/acme/website/pull/4", status: "OPEN" },
    ],
    recurrenceComment: { status: "failed", attempts: 1 },
    sessionCleanup: { status: "pending", eligibleAt: "2026-09-17T14:00:00Z",
      nextCheckAt: "2026-09-17T14:00:00Z", attempts: 93, archivedSessionIds: [] },
  } as unknown as InvestigationJob;
  const data = { jobs: [job], incidents: [incident], audits: [] };
  const context = { read: async () => data,
    mutateIncidentWorkset: async (_org: string, _id: string, mutate: (data: unknown) => unknown) => mutate(data),
    backend: {},
  } as unknown as StoreContext;
  return { agent, incident, job, data,
    results: new RunLifecycleStore(context), cleanup: new SessionCleanupStore(context),
    conversations: new ConversationStore(context) };
}

describe("agent investigation repository", () => {
  it.each(["manual", "automatic"])("adds the actual timestamp to a legacy merged PR during %s refresh", async (mode) => {
    const f = fixture();
    const mergedAt = "2026-09-17T14:46:00Z";
    f.job.providerReferences[1]!.status = "MERGED";
    const reference = { ...f.job.providerReferences[1]!, mergedAt };
    if (mode === "manual") await f.cleanup.setPullRequestStatus(f.agent, f.job.id, reference);
    else await f.cleanup.setSessionCleanup(f.agent, f.job.id, { cleanup: f.job.sessionCleanup!, providerReferences: [reference],
      followUpSessions: [{ sessionId: "session_test", adapterId: "codex", count: 5, status: "complete",
        observedAt: "2026-09-27T20:00:00Z", mergedAt }] });
    expect(f.job.providerReferences[1]!.mergedAt).toBe(mergedAt);
    expect(f.job.followUps).toMatchObject(mode === "manual" ? { status: "unavailable", mergedAt } : { count: 4, status: "complete", mergedAt });
  });
  it.each(["manual", "automatic"])("propagates %s merge refresh only to still-authoritative combined incidents", async (mode) => {
    const f = fixture();
    const siblings = ["linked", "reopened", "newer", "reassigned", "duplicate", "closed", "unrelated"].map((suffix) => ({
      ...structuredClone(f.incident), id: `inc_${suffix}`,
      combinedInvestigation: { jobId: f.job.id, primaryIncidentId: f.incident.id, combinedAt: f.job.createdAt, combinedBy: "operator" },
    }));
    f.data.incidents.push(...siblings);
    f.job.combinedIncidentIds = siblings.filter((incident) => incident.id !== "inc_unrelated").map((incident) => incident.id);
    siblings[1]!.timeline.push({ id: "reopen", at: "2026-09-17T15:00:00Z", kind: "status", label: "Incident reopened" });
    f.data.jobs.push({ ...structuredClone(f.job), id: "job_newer", incidentId: "inc_newer", createdAt: "2026-09-17T15:00:00Z", state: "queued" });
    siblings[3]!.combinedInvestigation.jobId = "job_other";
    siblings[4]!.duplicateOfIncidentId = "inc_canonical";
    siblings[5]!.state = "closed";
    const preserved = structuredClone(siblings.slice(1));
    const merged = { ...f.job.providerReferences[1]!, status: "MERGED" };
    if (mode === "manual") await f.cleanup.setPullRequestStatus(f.agent, f.job.id, merged);
    else await f.cleanup.setSessionCleanup(f.agent, f.job.id, { cleanup: f.job.sessionCleanup!, providerReferences: [merged] });
    expect(f.incident.closure?.closedBy).toBe("system:pr-merge");
    expect(siblings[0]).toMatchObject({ state: "closed", status: "resolved", closure: { closedBy: "system:pr-merge" } });
    expect(siblings.slice(1)).toEqual(preserved);
  });

  it("does not close combined incidents for an unmerged PR", async () => {
    const f = fixture();
    const sibling = { ...structuredClone(f.incident), id: "inc_sibling", combinedInvestigation: {
      jobId: f.job.id, primaryIncidentId: f.incident.id, combinedAt: f.job.createdAt, combinedBy: "operator",
    } };
    f.data.incidents.push(sibling);
    f.job.combinedIncidentIds = [sibling.id];
    const original = structuredClone(sibling);
    await f.cleanup.setPullRequestStatus(f.agent, f.job.id, { ...f.job.providerReferences[1]!, status: "CLOSED" });
    expect(sibling).toEqual(original);
  });

  it.each(["acme/website", "acme/reporter", undefined])(
    "uses the recorded run repository %s in every post-run response without changing the incident",
    async (slug) => {
      const f = fixture();
      f.job.repositorySlug = slug;
      const original = structuredClone(f.incident);
      const results = [
        await f.results.getAgentInvestigationResult(f.agent, f.job.id),
        ...(await f.cleanup.listSessionCleanupCandidates(f.agent)),
        await f.conversations.getWorkspaceJob(f.agent, f.job.id),
      ];
      expect(results).toHaveLength(3);
      for (const result of results) {
        expect(result?.incident.error.repository).toEqual(slug === "acme/website"
          ? { slug } : original.error.repository);
      }
      expect(f.incident).toEqual(original);
    },
  );

  it("preserves station and organization boundaries for all post-run responses", async () => {
    const f = fixture();
    for (const agent of [{ ...f.agent, id: "dev_other" }, { ...f.agent, organizationId: "org_other" }]) {
      expect(await f.results.getAgentInvestigationResult(agent, f.job.id)).toBeUndefined();
      expect(await f.cleanup.listSessionCleanupCandidates(agent)).toEqual([]);
      expect(await f.conversations.getWorkspaceJob(agent, f.job.id)).toBeUndefined();
    }
  });

  it.each(["manual", "automatic"])("closes a run in another repository through %s reconciliation", async (mode) => {
    const f = fixture();
    const execute = vi.fn(async (_command: string, args: string[]) => {
      const endpoint = args.find((arg) => arg.startsWith("repos/"));
      if (endpoint === "repos/acme/website/pulls/4") return { stdout: JSON.stringify({
        number: 4, title: "Publish SMS terms", html_url: f.job.providerReferences[1]!.url,
        state: "closed", merged_at: "2026-09-17T14:46:00Z",
      }), stderr: "" };
      if (endpoint === "repos/acme/website/issues/3") return { stdout: JSON.stringify({
        number: 3, title: "Publish SMS terms", html_url: f.job.providerReferences[0]!.url, state: "closed",
      }), stderr: "" };
      if (endpoint === "repos/acme/website/issues/3/comments") return {
        stdout: JSON.stringify(args.includes("GET") ? [] : {
          id: 441, html_url: `${f.job.providerReferences[0]!.url}#issuecomment-441`,
        }), stderr: "",
      };
      throw new Error(`Unexpected GitHub request: ${args.join(" ")}`);
    });
    const provider = new GitHubProviderAdapter(execute);
    const policy = RepositoryPolicySchema.parse({ slug: "acme/website", localPath: "/source/website",
      scm: { adapterId: "github" }, tracker: { adapterId: "github" }, publication: { mode: "live" } });
    const policies = new Map([[policy.slug, policy]]);
    const comments: string[] = [];
    const broker = async (path: string, init?: RequestInit) => {
      if (path.endsWith("/investigation-result")) {
        return Response.json(await f.results.getAgentInvestigationResult(f.agent, f.job.id));
      }
      if (path === "/api/agent/session-cleanup") {
        return Response.json(await f.cleanup.listSessionCleanupCandidates(f.agent));
      }
      if (path.endsWith("/ticket-closure")) {
        expect(f.incident.closure?.closedBy).toBe("system:pr-merge");
        return Response.json({ authorized: true, bindings: { scm: policy.scm, tracker: policy.tracker } });
      }
      const update = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path.endsWith("/pull-request")) {
        await f.cleanup.setPullRequestStatus(f.agent, f.job.id, update);
        return Response.json({ status: update.status });
      }
      if (path.endsWith("/session-cleanup")) {
        await f.cleanup.setSessionCleanup(f.agent, f.job.id, update);
        return Response.json({ ok: true });
      }
      if (path.endsWith("/investigation-comment") || path.endsWith("/recurrence-comment")) {
        expect(update.status).toBe("synchronized");
        comments.push(path);
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected broker request: ${path}`);
    };
    const archiveSession = vi.fn(async () => undefined);
    const cleanupWorkspace = vi.fn(async () => true);
    if (mode === "manual") {
      await expect(refreshPullRequest({ runId: f.job.id, referenceUrl: f.job.providerReferences[1]!.url },
        broker, policies, [provider])).resolves.toBe("PR #4 is merged.");
      expect(execute).toHaveBeenCalledTimes(1);
    } else {
      const lifecycle = new InvestigationLifecycle({ brokerRequest: broker,
        engine: { id: "codex", archiveSession } as unknown as EngineAdapter,
        getPolicy: (slug) => policies.get(slug), getProvider: () => provider,
        isJobActive: () => false, cleanupWorkspace });
      await lifecycle.reconcileSessionCleanup();
      expect(comments).toEqual([`/api/agent/jobs/${f.job.id}/recurrence-comment`,
        `/api/agent/jobs/${f.job.id}/investigation-comment`]);
      expect(f.job.sessionCleanup?.status).toBe("complete");
      expect(archiveSession).toHaveBeenCalledExactlyOnceWith("session_test");
      expect(cleanupWorkspace).toHaveBeenCalledExactlyOnceWith(f.job.id);
    }
    expect(f.incident).toMatchObject({ state: "closed", status: "resolved",
      closure: { closedBy: "system:pr-merge" }, error: { repository: { slug: "acme/reporter" } } });
  });
});
