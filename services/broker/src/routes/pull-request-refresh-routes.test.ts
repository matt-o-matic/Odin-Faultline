import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID, RepositoryPolicySchema,
  type ProviderAdapter, type ProviderObjectReference } from "@faultline/contracts";
import { BrokerStore } from "../store.js";
import { registerWorkRoutes } from "./work-routes.js";
import type { BrokerRouteContext } from "./route-context.js";
import { refreshPullRequest } from "../../../developer-agent/src/pull-request-refresh.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

describe("incident PR refresh", () => {
  it("discovers a retained failed run's PR, preserves verification, and polls the recorded PR afterwards", async () => {
    const f = await fixture(true, false);
    const before = await f.store.getJob(f.job.id, DEFAULT_ORGANIZATION_ID);
    const candidates = await f.store.listSessionCleanupCandidates(f.agent);
    expect(candidates.map(({ job }) => job.id)).toContain(f.job.id);
    const now = new Date().toISOString();
    const update = { cleanup: { status: "pending", eligibleAt: now, nextCheckAt: now,
      lastCheckedAt: now, attempts: 1, archivedSessionIds: [] }, providerReferences: [f.reference] };
    const response = await f.app.inject({ method: "PATCH", url: `/api/agent/jobs/${f.job.id}/session-cleanup`, payload: update });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ state: "failed", providerReferences: expect.arrayContaining([f.reference]) });
    expect(response.json().verification).toEqual(before?.verification);
    expect((await f.store.getIncident(f.incident.id, DEFAULT_ORGANIZATION_ID))?.pullRequestUrl).toBe(f.reference.url);
    expect((await f.store.listSessionCleanupCandidates(f.agent, new Date(Date.parse(now) + 299_999).toISOString())).map(({ job }) => job.id)).not.toContain(f.job.id);
    expect((await f.store.listSessionCleanupCandidates(f.agent, new Date(Date.parse(now) + 300_000).toISOString())).map(({ job }) => job.id)).toContain(f.job.id);
    expect((await f.app.inject({ method: "PATCH", url: `/api/agent/jobs/${f.job.id}/session-cleanup`, payload: update })).statusCode).toBe(200);
    expect((await f.store.getJob(f.job.id, DEFAULT_ORGANIZATION_ID))?.providerReferences.filter((ref) => ref.kind === "pull-request")).toHaveLength(1);
  });

  it("limits PR discovery to the retained run owner, tenant, and repository", async () => {
    const f = await fixture(true, false);
    const now = new Date().toISOString();
    const cleanup = { status: "pending" as const, eligibleAt: now, nextCheckAt: now, attempts: 1, archivedSessionIds: [] };
    for (const reference of [
      { ...f.reference, organizationId: "org_other" },
      { ...f.reference, url: "https://github.com/other/api/pull/8" },
      { ...f.reference, kind: "issue" as const },
    ]) await expect(f.store.setSessionCleanup(f.agent, f.job.id, { cleanup, providerReferences: [reference] })).rejects.toThrow();
    expect(await f.store.setSessionCleanup({ ...f.agent, id: "dev_other" }, f.job.id, { cleanup, providerReferences: [f.reference] })).toBeUndefined();
    const candidates = await f.store.listSessionCleanupCandidates(f.agent);
    const candidate = candidates.find(({ job }) => job.id === f.job.id)!;
    expect(candidate.job.providerReferences.some((ref) => ref.kind === "pull-request")).toBe(false);
    await f.store.setSessionCleanup(f.agent, f.job.id, { cleanup: { ...cleanup, lastCheckedAt: now } });
    expect((await f.store.listSessionCleanupCandidates(f.agent, new Date(Date.parse(now) + 299_999).toISOString())).map(({ job }) => job.id)).not.toContain(f.job.id);
    expect((await f.store.listSessionCleanupCandidates(f.agent, new Date(Date.parse(now) + 300_000).toISOString())).map(({ job }) => job.id)).toContain(f.job.id);
  });

  it.each(["OPEN", "CLOSED", "MERGED"])("checks only the incident PR and records %s without running cleanup", async (status) => {
    const f = await fixture();
    const before = await f.store.getJob(f.job.id, DEFAULT_ORGANIZATION_ID);
    const response = await f.app.inject({ method: "POST", url: f.path });
    expect(response.statusCode).toBe(202);
    const command = await f.store.getCommand(DEFAULT_ORGANIZATION_ID, response.json().commandId);
    expect(command?.envelope).toMatchObject({ target: { kind: "agent", agentId: f.agent.id },
      payload: { type: "developer.investigation.refresh-pr", data: {
        runId: f.job.id, incidentId: f.incident.id, referenceUrl: f.reference.url,
      } } });
    const provider = { id: "github", getReferenceStatus: vi.fn(async (reference) => ({ ...reference, status })) };
    const paths: string[] = [];
    const message = await refreshPullRequest({ runId: f.job.id, referenceUrl: f.reference.url },
      async (path, init) => {
        paths.push(path);
        const result = await f.app.inject({ method: init?.method === "PATCH" ? "PATCH" : "GET",
          url: path, payload: init?.body ? JSON.parse(String(init.body)) : undefined });
        return new Response(result.body, { status: result.statusCode });
      }, new Map([["acme/api", RepositoryPolicySchema.parse({ slug: "acme/api", localPath: "/source/api",
        scm: { adapterId: "github" }, tracker: { adapterId: "github" } })]]), [provider as unknown as ProviderAdapter]);
    expect(message).toBe(`PR #8 is ${status.toLowerCase()}.`);
    expect(provider.getReferenceStatus).toHaveBeenCalledTimes(1);
    expect(provider.getReferenceStatus.mock.calls[0]?.[0]).toEqual(f.reference);
    expect(paths).toEqual([`/api/agent/jobs/${f.job.id}/investigation-result`, `/api/agent/jobs/${f.job.id}/pull-request`]);
    const after = await f.store.getJob(f.job.id, DEFAULT_ORGANIZATION_ID);
    expect(after?.sessionCleanup).toEqual(before?.sessionCleanup);
    expect(after?.providerReferences.find((reference) => reference.kind === "issue")?.status).toBe("OPEN");
    expect((await f.store.getJob(f.otherJob.id, DEFAULT_ORGANIZATION_ID))?.providerReferences).toEqual(f.otherJob.providerReferences);
    expect((await f.store.getIncident(f.incident.id, DEFAULT_ORGANIZATION_ID))?.state).toBe(status === "MERGED" ? "closed" : "active");
  });

  it("rejects requests outside the tenant or without mutation permission", async () => {
    const f = await fixture();
    expect((await f.app.inject({ method: "POST", url: f.path, headers: { "x-org": "org_other" } })).statusCode).toBe(404);
    expect((await f.app.inject({ method: "POST", url: f.path, headers: { "x-deny": "yes" } })).statusCode).toBe(403);
    expect(await f.store.listCommands(DEFAULT_ORGANIZATION_ID)).toEqual([]);
  });

  it("requires a capable owning Developer", async () => {
    const f = await fixture(false);
    const response = await f.app.inject({ method: "POST", url: f.path });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toContain("Update the owning Developer");
    expect(await f.store.listCommands(DEFAULT_ORGANIZATION_ID)).toEqual([]);
  });

  it("does not expose a check under another incident or tenant", async () => {
    const f = await fixture();
    const response = await f.app.inject({ method: "POST", url: f.path });
    const commandId = response.json().commandId;
    expect((await f.app.inject({ url: `${f.path}/${commandId}` })).json()).toMatchObject({ state: "queued" });
    expect((await f.app.inject({ url: `/api/incidents/${f.otherJob.incidentId}/pull-request/refresh/${commandId}` })).statusCode).toBe(404);
    expect((await f.app.inject({ url: `${f.path}/${commandId}`, headers: { "x-org": "org_other" } })).statusCode).toBe(404);
  });

  it("rejects unrelated PRs, other agents, and cross-tenant updates", async () => {
    const f = await fixture();
    const url = `/api/agent/jobs/${f.job.id}/pull-request`;
    expect((await f.app.inject({ method: "PATCH", url, payload: f.otherReference })).statusCode).toBe(409);
    expect((await f.app.inject({ method: "PATCH", url, payload: { ...f.reference, organizationId: "org_other" } })).statusCode).toBe(409);
    expect(await f.store.setPullRequestStatus({ ...f.agent, id: "dev_other" }, f.job.id, f.reference)).toBeUndefined();
  });

  it("does not regress a merged PR when an older open result arrives", async () => {
    const f = await fixture();
    await f.store.setPullRequestStatus(f.agent, f.job.id, { ...f.reference, status: "MERGED" });
    const job = await f.store.setPullRequestStatus(f.agent, f.job.id, f.reference);
    expect(job?.providerReferences.find((reference) => reference.kind === "pull-request")?.status).toBe("MERGED");
    expect((await f.store.getIncident(f.incident.id, DEFAULT_ORGANIZATION_ID))?.state).toBe("closed");
    const automatic = await f.store.setSessionCleanup(f.agent, f.job.id, {
      cleanup: { status: "pending", eligibleAt: new Date().toISOString(), nextCheckAt: new Date().toISOString(),
        attempts: 1, archivedSessionIds: [] },
      providerReferences: [f.reference],
    });
    expect(automatic?.providerReferences.find((reference) => reference.kind === "pull-request")?.status).toBe("MERGED");
  });
});

async function fixture(capable = true, recorded = true) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-pr-refresh-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const store = new BrokerStore(join(directory, "store.json"));
  await store.initialize();
  const enrollment = await store.createEnrollmentToken({ organizationId: DEFAULT_ORGANIZATION_ID,
    agentType: "developer", actor: "portal:Admin" });
  const { publicKey } = generateKeyPairSync("ed25519");
  const enrolled = await store.enrollAgent({ enrollmentToken: enrollment.token, displayName: "Developer",
    publicKeyJwk: publicKey.export({ format: "jwk" }) as Record<string, unknown>,
    platform: { os: "macos", architecture: "arm64", version: "test" },
    capabilities: capable ? [{ id: "developer.investigation.refresh-pr", version: 1 }] : [],
    supportedContractVersions: [CONTRACT_VERSION] });
  const agent = (await store.setAgentStatus(DEFAULT_ORGANIZATION_ID, enrolled.id, "active", "portal:Admin"))!;
  const reference: ProviderObjectReference = { organizationId: DEFAULT_ORGANIZATION_ID,
    adapterId: "github", kind: "pull-request", externalId: "8", url: "https://github.com/acme/api/pull/8", status: "OPEN" };
  const otherReference = { ...reference, externalId: "9", url: "https://github.com/acme/api/pull/9" };
  const jobs = [];
  for (const [index, pr] of [reference, otherReference].entries()) {
    const { incident } = await store.recordError({ organizationId: DEFAULT_ORGANIZATION_ID, source: "flat-file",
      service: index === 0 ? "payments" : "exports", environment: "production", severity: "error",
      message: index === 0 ? "Checkout failed" : "Export unavailable",
      occurredAt: new Date().toISOString(), repository: { slug: "acme/api" }, attributes: {} });
    const queued = (await store.createJob(incident.id, DEFAULT_ORGANIZATION_ID))!;
    await store.claimNextJob(agent.id, new Set(["acme/api"]), DEFAULT_ORGANIZATION_ID, 45, 1, { jobId: queued.id });
    const job = (await store.updateJob(queued.id, { state: recorded ? "complete" : "failed",
      engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString() }, providerReferences: [...(recorded ? [pr] : []),
      { ...pr, kind: "issue", externalId: "7", url: "https://github.com/acme/api/issues/7" }] }))!;
    jobs.push({ job, incident });
  }
  const app = Fastify({ logger: false });
  const pass = async () => undefined;
  registerWorkRoutes({ app, store, broadcast: vi.fn(), authenticatedDeveloper: async () => agent,
    requirePortalPermission: () => pass,
    requirePortalMutation: () => async (request: FastifyRequest, reply: FastifyReply) => request.headers["x-deny"] ? reply.code(403).send({ error: "Forbidden" }) : undefined,
    portalAuthor: () => "portal:Admin", portalOrganization: (request: FastifyRequest) => String(request.headers["x-org"] ?? DEFAULT_ORGANIZATION_ID),
    safeError: (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback,
  } as unknown as BrokerRouteContext);
  cleanups.push(() => app.close());
  return { app, store, agent, reference, otherReference, job: jobs[0]!.job, incident: jobs[0]!.incident,
    otherJob: jobs[1]!.job, path: `/api/incidents/${jobs[0]!.incident.id}/pull-request/refresh` };
}
