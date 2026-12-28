import { rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { babysittingBlockReason, PrReviewDecisionLogSchema, type PrReviewSnapshot, type InvestigationJob } from "@faultline/contracts";
import { activeTestAgent, claimedTestJob, temporaryTestStore } from "./approval-test-fixtures.js";
import type { BrokerData } from "./store-data.js";
import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import { RepositoryPolicySchema } from "@faultline/contracts";
import { registerPrBabysittingRoutes } from "./routes/pr-babysitting-routes.js";
import type { BrokerRouteContext } from "./routes/route-context.js";
import { PrBabysittingReconciler } from "../../developer-agent/src/pr-babysitting.js";

const directories: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const head = "a".repeat(40);
const url = "https://github.com/acme/payments/pull/81";
const snapshot = (count = 1): PrReviewSnapshot => ({ headSha: head, state: "open", requested: false,
  review: { id: "1", headSha: head, submittedAt: new Date().toISOString(), mediumOrHigher: count, unclassified: 0 } });

it("logs both model decisions under one inquiry without allowing Jev to change the run", async () => {
  const f = await fixture();
  const inquiry = { inquiryId: "5cb32f88-3e47-466a-8ebe-14d9c1570001", reviewId: "1", headSha: head,
    input: { latestReview: "Low-only", openThreads: [] },
    luna: { model: "gpt-6-luna", latencyMs: 10, result: { ready: true, high: false, medium: false, manyLow: false },
      attemptUsage: [{ inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, reasoningOutputTokens: 80 },
        { inputTokens: 1000, outputTokens: 200 }] } };
  const jev = { model: "jev-1.13.0", latencyMs: 5, result: { ready: false, high: true, medium: false, manyLow: false },
    attemptUsage: [{ inputTokens: 2000, outputTokens: 40 }] };
  expect(await f.store.recordPrReviewComparison(f.agent, f.job.id, inquiry, jev)).toBe(true);
  await f.store.recordPrReviewComparison(f.agent, f.job.id, inquiry, jev);
  const data = await f.store.backend.read() as BrokerData;
  const logs = data.audits.filter(event => event.prReviewDecision?.inquiryId === inquiry.inquiryId);
  expect(logs).toHaveLength(2);
  expect(logs.map(event => event.prReviewDecision?.path)).toEqual(["luna", "jev"]);
  expect(logs[0]?.prReviewDecision?.inputHash).toBe(logs[1]?.prReviewDecision?.inputHash);
  expect(logs[0]?.prReviewDecision?.attemptUsage).toEqual(inquiry.luna.attemptUsage);
  expect(logs[0]?.prReviewDecision?.cost).toMatchObject({ usageComplete: true, basis: "api-equivalent" });
  expect(logs[0]?.prReviewDecision?.cost?.estimatedUsd).toBeCloseTo(0.000305, 10);
  expect(logs[1]?.prReviewDecision?.attemptUsage).toEqual(jev.attemptUsage);
  expect(logs[1]?.prReviewDecision?.cost?.estimatedUsd).toBeCloseTo(0.000084, 10);
  expect((await f.get()).state).toBe("complete");
  expect((await f.get()).pendingEngineFollowUp).toBeUndefined();
  expect(await f.store.recordPrReviewComparison({ ...f.agent, organizationId: "org_other" }, f.job.id, inquiry, jev)).toBe(false);
});

it("keeps existing integer-count audit decisions readable", () => {
  expect(PrReviewDecisionLogSchema.parse({ inquiryId: "5cb32f88-3e47-466a-8ebe-14d9c1570001",
    reviewId: "1", headSha: head, inputHash: head, path: "luna", model: "gpt-6-luna", latencyMs: 10,
    result: { ready: false, high: 1, medium: 0, low: 1 } }).result).toEqual({ ready: false, high: 1, medium: 0, low: 1 });
});

it("leaves incomplete usage costs unknown and applies long-context Luna rates per attempt", async () => {
  const f = await fixture();
  const inquiry = { inquiryId: "5cb32f88-3e47-466a-8ebe-14d9c1570003", reviewId: "3", headSha: head,
    input: { latestReview: "Review", openThreads: [] },
    luna: { model: "gpt-6-luna", latencyMs: 10, error: "Invalid JSON", attemptUsage: [
      { inputTokens: 300000, cachedInputTokens: 100000, outputTokens: 1000, reasoningOutputTokens: 900 },
    ] } };
  const jev = { model: "jev-1.13.0", latencyMs: 5, error: "Invalid answer", attemptUsage: [
    {}, { inputTokens: 2000, outputTokens: 40 },
  ] };
  await f.store.recordPrReviewComparison(f.agent, f.job.id, inquiry, jev);
  const data = await f.store.backend.read() as BrokerData;
  const logs = data.audits.filter(event => event.prReviewDecision?.inquiryId === inquiry.inquiryId);
  expect(logs[0]?.prReviewDecision?.cost?.estimatedUsd).toBeCloseTo(0.04275, 10);
  expect(logs[1]?.prReviewDecision?.cost).toMatchObject({ usageComplete: false });
  expect(logs[1]?.prReviewDecision?.cost?.estimatedUsd).toBeUndefined();
});

it("records Jev failure through the authenticated comparison route without changing Luna's decision", async () => {
  const f = await fixture();
  const app = Fastify();
  vi.stubEnv("JEV_API_KEY", "test-key");
  const request = vi.fn(async () => new Response("unavailable", { status: 503 }));
  vi.stubGlobal("fetch", request);
  registerPrBabysittingRoutes({ app, store: f.store, broadcast: vi.fn(),
    authenticatedDeveloper: async () => f.agent, requirePortalMutation: () => async () => {},
    portalOrganization: () => f.agent.organizationId, portalAuthor: () => "operator", safeError: () => "failed",
  } as unknown as BrokerRouteContext);
  const payload = { inquiryId: "5cb32f88-3e47-466a-8ebe-14d9c1570002", reviewId: "2", headSha: head,
    input: { latestReview: "Low-only", openThreads: [] },
    luna: { model: "gpt-6-luna", latencyMs: 10, result: { ready: true, high: false, medium: false, manyLow: false } } };
  try {
    expect((await app.inject({ method: "POST", url: "/api/agent/jobs/job_other/pr-review-assessment", payload })).statusCode).toBe(404);
    expect(request).not.toHaveBeenCalled();
    const response = await app.inject({ method: "POST", url: `/api/agent/jobs/${f.job.id}/pr-review-assessment`, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ recorded: true, jev: { error: "Jev readiness returned HTTP 503.", attemptUsage: [{}, {}, {}] } });
    expect(request).toHaveBeenCalledTimes(3);
    const data = await f.store.backend.read() as BrokerData;
    expect(data.audits.filter(event => event.prReviewDecision?.inquiryId === payload.inquiryId).map(event => event.outcome))
      .toEqual(["succeeded", "failed"]);
    expect((await f.get()).state).toBe("complete");
  } finally {
    await app.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  }
});

async function fixture(autoBabysitPr = false, capable = true) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const store = await temporaryTestStore(directories);
  const agent = await activeTestAgent(store);
  const job = await claimedTestJob(store, agent);
  const document = await store.backend.read() as BrokerData;
  document.jobs.find(item => item.id === job.id)!.autoBabysitPr = autoBabysitPr;
  if (capable) (document.agents as unknown as typeof agent[]).find(item => item.id === agent.id)!.capabilities.push({ id: "developer.pr-babysitting", version: 1 });
  await store.backend.write(document);
  await store.updateJob(job.id, { state: "complete", engineId: "codex", engineSessionId: "retained-thread", engineSessionResumable: true,
    engineWorkspace: { status: "retained", stationId: agent.id, retainedAt: new Date().toISOString(), baselineRevision: head },
    providerReferences: [{ organizationId: agent.organizationId, adapterId: "github", kind: "pull-request", externalId: "81", url, status: "OPEN" }] });
  const set = (enabled: boolean) => store.setPrBabysitting(agent.organizationId, job.id, "operator", enabled);
  const get = () => store.getJob(job.id, agent.organizationId) as Promise<InvestigationJob>;
  const claim = () => store.claimPrBabysittingTask(agent);
  const tick = () => vi.setSystemTime(Date.now() + 300_000 + 1);
  return { store, agent, job, set, get, claim, tick };
}

it("does nothing until enabled, then repairs in the retained thread and requests a fresh review", async () => {
  const f = await fixture();
  expect(await f.claim()).toBeUndefined();
  await f.set(true);
  const task = (await f.claim())!;
  expect(task.action).toBe("inspect");
  expect(await f.claim()).toBeUndefined();
  await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: snapshot() });
  let job = await f.get();
  expect(job).toMatchObject({ state: "queued", engineSessionId: "retained-thread", prBabysitting: { enabled: true, phase: "repairing", reviewId: "1" } });
  expect(job.pendingEngineFollowUp?.message).toContain("Copilot review 1");
  expect(job.pendingEngineFollowUp?.message).toContain("Respond directly in each PR review thread.");
  expect(job.pendingEngineFollowUp?.message).toContain("\nPR REVIEW ITEM CONFLICT\n");
  expect(job.pendingVerificationResume).toBeUndefined();
  expect(await f.claim()).toBeUndefined();
  await f.store.updateJob(job.id, { state: "complete", pendingEngineFollowUp: null });
  const request = (await f.claim())!;
  expect(request.action).toBe("request");
  await f.store.reportPrBabysitting(f.agent, { ...request, snapshot: { ...snapshot(), requested: true } });
  f.tick();
  const stale = (await f.claim())!;
  await f.store.reportPrBabysitting(f.agent, { ...stale, snapshot: snapshot(0) });
  expect((await f.get()).prBabysitting?.phase).toBe("waiting");
  f.tick();
  const fresh = (await f.claim())!;
  const clean = snapshot(0); clean.review!.id = "2";
  await f.store.reportPrBabysitting(f.agent, { ...fresh, snapshot: clean });
  job = await f.get();
  expect(job.prBabysitting).toMatchObject({ enabled: false, phase: "clean" });
  expect(await f.claim()).toBeUndefined();
});

it("stops for operator attention when the latest review has at least eight open low findings", async () => {
  const f = await fixture(); await f.set(true);
  const review = snapshot(0);
  review.review!.manyLow = true;
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: review });
  const job = await f.get();
  expect(job).toMatchObject({ state: "complete", prBabysitting: { enabled: false, phase: "attention" } });
  expect(job.prBabysitting?.message).toContain("at least eight open low findings");
  expect(job.pendingEngineFollowUp).toBeUndefined();
});

it("stops after a completed repair reports a review conflict, without failing the run", async () => {
  const f = await fixture(); await f.set(true);
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: snapshot() });
  await f.store.updateJob(f.job.id, { state: "running-engine", pendingEngineFollowUp: null,
    engineSummary: "PR REVIEW ITEM CONFLICT\nThe reviewed behavior is intentional; I replied explaining why." });
  expect(await f.claim()).toBeUndefined();
  expect((await f.get()).prBabysitting?.enabled).toBe(true);
  await f.store.updateJob(f.job.id, { state: "complete" });
  expect(await f.claim()).toBeUndefined();
  const stopped = await f.get();
  expect(stopped).toMatchObject({ state: "complete", prBabysitting: { enabled: false, phase: "attention" } });
  expect(stopped.prBabysitting?.message).toContain("PR REVIEW ITEM CONFLICT");
  expect(stopped.pendingEngineFollowUp).toBeUndefined();
  expect(stopped.prBabysitting?.reviewRequestedAt).toBeUndefined();
  f.tick();
  expect(await f.claim()).toBeUndefined();
});

it("ignores an old conflict summary when starting a new babysitting session", async () => {
  const f = await fixture();
  await f.store.updateJob(f.job.id, { state: "complete", engineSummary: "PR REVIEW ITEM CONFLICT" });
  await f.set(true);
  expect((await f.claim())?.action).toBe("inspect");
});

it("does not interpret an inline mention of the conflict marker as the stop signal", async () => {
  const f = await fixture(); await f.set(true);
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: snapshot() });
  await f.store.updateJob(f.job.id, { state: "complete", pendingEngineFollowUp: null,
    engineSummary: "Fixed the actionable finding, so PR REVIEW ITEM CONFLICT does not apply." });
  expect((await f.claim())?.action).toBe("request");
});

it("switching off cancels a queued repair and rejects an old in-flight result", async () => {
  const f = await fixture(); await f.set(true);
  const task = (await f.claim())!;
  await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: snapshot() });
  await f.set(false);
  expect(await f.get()).toMatchObject({ state: "complete", prBabysitting: { enabled: false, phase: "off" } });
  expect((await f.get()).pendingEngineFollowUp).toBeUndefined();
  await f.set(true);
  expect(await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: snapshot() })).toBeUndefined();
});

it("switching off during repair lets that turn finish without another review request", async () => {
  const f = await fixture(); await f.set(true);
  const task = (await f.claim())!;
  await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: snapshot() });
  await f.store.updateJob(f.job.id, { state: "running-engine", pendingEngineFollowUp: null });
  await f.set(false);
  expect(await f.get()).toMatchObject({ state: "running-engine", prBabysitting: { enabled: false } });
  expect((await f.get()).cancellationRequestedAt).toBeUndefined();
  await f.store.updateJob(f.job.id, { state: "complete" });
  expect(await f.claim()).toBeUndefined();
});

it.each(["no-review", "old-head", "unknown-severity", "closed", "error"])("handles %s without declaring the run clean or failed", async scenario => {
  const f = await fixture(); await f.set(true);
  const task = (await f.claim())!;
  const value = snapshot(0);
  if (scenario === "no-review") value.review = undefined;
  if (scenario === "old-head") value.review!.headSha = "b".repeat(40);
  if (scenario === "unknown-severity") value.review!.unclassified = 1;
  if (scenario === "closed") value.state = "closed";
  await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: value, ...(scenario === "error" ? { error: "GitHub unavailable" } : {}) });
  const job = await f.get();
  expect(job.state).toBe("complete");
  expect(job.prBabysitting?.phase).toBe(["no-review", "old-head"].includes(scenario) ? "requesting" : scenario === "closed" ? "off" : scenario === "error" ? "watching" : "attention");
});

it("does not retry an unconfirmed review request after a station restart", async () => {
  const f = await fixture(); await f.set(true);
  const task = (await f.claim())!;
  await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: { ...snapshot(), review: undefined } });
  expect((await f.claim())?.action).toBe("request");
  vi.setSystemTime(Date.now() + 6 * 60_000);
  expect(await f.claim()).toBeUndefined();
  expect((await f.get()).prBabysitting).toMatchObject({ enabled: false, phase: "attention" });
});

it("requests review of a manual push while waiting for the previous head", async () => {
  const f = await fixture(); await f.set(true);
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: { ...snapshot(), requested: true } });
  f.tick();
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: { ...snapshot(), headSha: "b".repeat(40) } });
  expect((await f.get()).prBabysitting?.phase).toBe("requesting");
  expect((await f.claim())?.action).toBe("request");
});

it.each([false, true])("retries a failed request preparation but parks an ambiguous write (attempted=%s)", async requestAttempted => {
  const f = await fixture(); await f.set(true);
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: { ...snapshot(), review: undefined } });
  const task = (await f.claim())!;
  await f.store.reportPrBabysitting(f.agent, { ...task, error: "GitHub unavailable", requestAttempted });
  expect((await f.get()).prBabysitting).toMatchObject({ enabled: !requestAttempted, phase: requestAttempted ? "attention" : "requesting" });
  f.tick();
  expect(Boolean(await f.claim())).toBe(!requestAttempted);
});

it("scopes claims and reports to the owning station and organization", async () => {
  const f = await fixture(); await f.set(true);
  const wrongOwner = { ...f.agent, id: "dev_other" };
  expect(await f.store.claimPrBabysittingTask(wrongOwner)).toBeUndefined();
  const task = (await f.claim())!;
  expect(await f.store.reportPrBabysitting(wrongOwner, { ...task, snapshot: snapshot() })).toBeUndefined();
  expect(await f.store.setPrBabysitting("org_other", f.job.id, "other", false)).toBeUndefined();
  expect((await f.get()).prBabysitting?.enabled).toBe(true);
});

it.each(["failed", "cancelled", "blocked", "awaiting-operator-submission"] as const)("does not revive a run parked in %s", async state => {
  const f = await fixture(); await f.set(true);
  if (state === "awaiting-operator-submission") {
    const data = await f.store.backend.read() as BrokerData;
    data.jobs.find(job => job.id === f.job.id)!.control = "operator";
    await f.store.backend.write(data);
  }
  await f.store.updateJob(f.job.id, { state, ...(state === "awaiting-operator-submission" ? { control: "operator" as const } : {}) });
  expect(await f.claim()).toBeUndefined();
  expect((await f.get()).prBabysitting?.enabled).toBe(false);
});

it("rejects a repair result after its inspection lease expired", async () => {
  const f = await fixture(); await f.set(true);
  const task = (await f.claim())!;
  vi.setSystemTime(Date.now() + 6 * 60_000);
  expect(await f.store.reportPrBabysitting(f.agent, { ...task, snapshot: snapshot() })).toBeUndefined();
  expect((await f.get()).pendingEngineFollowUp).toBeUndefined();
});

it("repairs known medium findings even when another finding has no severity", async () => {
  const f = await fixture(); await f.set(true);
  const result = snapshot(); result.review!.unclassified = 1;
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: result });
  expect((await f.get()).prBabysitting?.phase).toBe("repairing");
});

it("runs the Hub routes and Developer reconciler through repair, rereview and clean completion", async () => {
  const f = await fixture();
  const app = Fastify();
  registerPrBabysittingRoutes({ app, store: f.store, broadcast: vi.fn(),
    authenticatedDeveloper: async () => f.agent,
    requirePortalMutation: () => async (request: FastifyRequest, reply: FastifyReply) => { if (request.headers["x-deny"]) return reply.code(403).send(); },
    portalOrganization: (request: FastifyRequest) => String(request.headers["x-org"] ?? f.agent.organizationId),
    portalAuthor: () => "operator", safeError: (error: unknown) => String(error),
  } as unknown as BrokerRouteContext);
  app.get<{ Params: { id: string } }>("/api/agent/jobs/:id/investigation-result", async request => ({
    job: await f.store.getJob(request.params.id, f.agent.organizationId),
    incident: await f.store.getIncident(f.job.incidentId, f.agent.organizationId),
  }));
  try {
    const url = `/api/jobs/${f.job.id}/pr-babysitting`;
    expect((await app.inject({ method: "PATCH", url, headers: { "x-deny": "yes" }, payload: { enabled: true } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url, headers: { "x-org": "org_other" }, payload: { enabled: true } })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url, payload: { enabled: true, command: "untrusted" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url, payload: { enabled: true } })).statusCode).toBe(200);
    const policy = RepositoryPolicySchema.parse({ slug: "acme/payments", localPath: "/source/payments",
      scm: { adapterId: "github" }, tracker: { adapterId: "github" }, publication: { mode: "live" } });
    const review = snapshot();
    const requestReview = vi.fn(async () => ({ requested: true }));
    const reconciler = new PrBabysittingReconciler(async (path, init) => {
      const response = await app.inject({ method: init?.method === "POST" ? "POST" : "GET", url: path,
        ...(init?.body ? { payload: String(init.body), headers: { "content-type": "application/json" } } : {}) });
      return new Response(response.body, { status: response.statusCode });
    }, () => policy, async () => structuredClone(review), requestReview);
    await reconciler.reconcile();
    expect((await f.get()).prBabysitting?.phase).toBe("repairing");
    expect(requestReview).not.toHaveBeenCalled();
    await f.store.updateJob(f.job.id, { state: "complete", pendingEngineFollowUp: null });
    f.tick();
    await reconciler.reconcile();
    expect(requestReview).toHaveBeenCalledOnce();
    expect((await f.get()).prBabysitting?.phase).toBe("waiting");
    f.tick();
    review.review = { ...review.review!, id: "2", mediumOrHigher: 0 };
    await reconciler.reconcile();
    expect((await f.get()).prBabysitting).toMatchObject({ enabled: false, phase: "clean" });
  } finally { await app.close(); }
});


it("starts the saved default on publication, persists it, and does not restart after switching off", async () => {
  const f = await fixture(true);
  expect(f.job.autoBabysitPr).toBe(true);
  expect((await f.get()).prBabysitting).toMatchObject({ enabled: true, phase: "watching", requestedBy: "system:pr-publication" });
  expect((await f.claim())?.action).toBe("inspect");
  await f.set(false);
  await f.store.updateJob(f.job.id, { state: "complete" });
  expect(await f.get()).toMatchObject({ autoBabysitPr: false, prBabysitting: { enabled: false, phase: "off" } });
  expect(await f.claim()).toBeUndefined();
});

it("shows attention instead of enabling automatic babysitting on an unsupported station", async () => {
  const f = await fixture(true, false);
  expect((await f.get()).prBabysitting).toMatchObject({ enabled: false, phase: "attention" });
  expect(await f.claim()).toBeUndefined();
});

it("saves the reviewed commit and clears review readiness when new work starts", async () => {
  const f = await fixture(true);
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: snapshot(0) });
  expect((await f.get()).prBabysitting).toMatchObject({ enabled: false, phase: "clean", headSha: head, reviewId: "1" });
  await f.store.updateJob(f.job.id, { state: "running-engine" });
  expect((await f.get()).prBabysitting?.phase).toBe("off");
});

it("can opt out before publication without a loop record", async () => {
  const store = await temporaryTestStore(directories);
  const agent = await activeTestAgent(store);
  const job = await claimedTestJob(store, agent);
  expect(job.autoBabysitPr).toBe(true);
  await store.setPrBabysitting(agent.organizationId, job.id, "operator", false);
  const saved = await store.getJob(job.id, agent.organizationId);
  expect(saved?.autoBabysitPr).toBe(false);
  expect(saved?.prBabysitting).toBeUndefined();
});


it.each([false, true])("projects PR status without loading each run separately (paginated: %s)", async paginated => {
  const f = await fixture(true);
  await f.store.updateJob(f.job.id, { state: "complete", pullRequestUrl: url });
  if (paginated) {
    f.store.backend.listIncidentDocumentPage = async () => ({
      items: [await f.store.getIncident(f.job.incidentId, f.agent.organizationId)] as unknown as Record<string, unknown>[],
      attentionJobs: [await f.get()] as unknown as Record<string, unknown>[], total: 1, linkedDuplicateSummaries: [],
    });
  }
  const list = () => f.store.listIncidents({ organizationId: f.agent.organizationId, page: 1, pageSize: 12, sort: "newest" });
  expect((await list()).items[0]?.prBabysitting).toMatchObject({ jobId: f.job.id, enabled: true, canEnable: true });
  await f.store.reportPrBabysitting(f.agent, { ...(await f.claim())!, snapshot: snapshot(0) });
  expect((await list()).items[0]?.prBabysitting).toMatchObject({ enabled: false, clean: { headSha: head } });
  await f.store.updateJob(f.job.id, { state: "running-engine" });
  expect((await list()).items[0]?.prBabysitting?.clean).toBeUndefined();
  await f.store.updateJob(f.job.id, { state: "complete", pullRequestUrl: "https://github.com/acme/payments/pull/82" });
  expect((await list()).items[0]?.prBabysitting).toBeUndefined();
});

it("names the one thing that keeps babysitting from starting", async () => {
  const f = await fixture();
  expect(babysittingBlockReason(await f.get())).toBeUndefined();
  await f.store.updateJob(f.job.id, { state: "failed" });
  await expect(f.set(true)).rejects.toThrow(/run is failed/);
  const queued = { ...(await f.get()), state: "complete" as const, pendingEngineFollowUp: { id: "followup_1", message: "Continue", requestedAt: "2026-09-27T01:24:59.910Z", requestedBy: "operator" } };
  expect(babysittingBlockReason(queued as InvestigationJob)).toMatch(/follow-up is still queued/);
});
