import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryPolicySchema, type PrBabysittingTask, type PrReviewSnapshot } from "@faultline/contracts";
import { PrBabysittingReconciler } from "./pr-babysitting.js";
import type { requestGitHubPrReview } from "./github-pr-reviews.js";

const referenceUrl = "https://github.com/acme/current/pull/84";
const headSha = "a".repeat(40);

function fixture(action: PrBabysittingTask["action"] = "inspect") {
  const task: PrBabysittingTask = { jobId: "job_one", generation: "generation_one", token: "lease_one", referenceUrl, action };
  const loop = { enabled: true, generation: task.generation, referenceUrl,
    lease: { token: task.token, expiresAt: new Date(Date.now() + 600_000).toISOString() } };
  const detail = { job: { id: task.jobId, organizationId: "org_one", state: "complete", repositorySlug: "acme/current",
    engineWorkspace: { status: "retained" }, prBabysitting: loop, providerReferences: [
      { organizationId: "org_one", adapterId: "github", kind: "pull-request", status: "OPEN", url: referenceUrl },
    ] }, incident: { error: { repository: { slug: "acme/original" } } } };
  const snapshot: PrReviewSnapshot = { headSha, state: "open", requested: false,
    review: { id: "123", headSha, submittedAt: "2026-09-22T12:00:00Z", mediumOrHigher: 1, unclassified: 0 } };
  const reports: Record<string, unknown>[] = [];
  const paths: string[] = [];
  let claimPending = true;
  const broker = vi.fn(async (path: string, init?: RequestInit) => {
    paths.push(path);
    if (path === "/api/agent/pr-babysitting/claim") {
      const result = Response.json({ task: claimPending ? task : null });
      claimPending = !claimPending;
      return result;
    }
    if (path.endsWith("/investigation-result")) return Response.json(detail);
    if (path === "/api/agent/pr-babysitting/report") {
      reports.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected broker path: ${path}`);
  });
  const policy = RepositoryPolicySchema.parse({ slug: "acme/current", localPath: "/source/current",
    scm: { adapterId: "github" }, tracker: { adapterId: "github" }, publication: { mode: "live" } });
  const getPolicy = vi.fn(() => policy);
  const read = vi.fn(async () => structuredClone(snapshot));
  const request = vi.fn(async (_input: Parameters<typeof requestGitHubPrReview>[0]) => ({ requested: true }));
  const reconciler = new PrBabysittingReconciler(broker, getPolicy, read, request);
  return { task, detail, loop, snapshot, reports, paths, broker, policy, getPolicy, read, request, reconciler };
}

describe("PrBabysittingReconciler", () => {
  afterEach(() => vi.useRealTimers());
  it("checks multiple due PRs within the same polling cycle", async () => {
    const f = fixture();
    const tasks = [f.task, { ...f.task, jobId: "job_two" }];
    const original = f.broker.getMockImplementation()!;
    f.broker.mockImplementation(async (path, init) => {
      if (path === "/api/agent/pr-babysitting/claim") return Response.json({ task: tasks.shift() ?? null });
      if (path === "/api/agent/jobs/job_two/investigation-result") {
        return Response.json({ ...f.detail, job: { ...f.detail.job, id: "job_two" } });
      }
      return original(path, init);
    });
    await f.reconciler.reconcile();
    expect(f.reports.map(report => report.jobId)).toEqual(["job_one", "job_two"]);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it("claims, checks retained run ownership, reads the recorded PR and reports its review", async () => {
    const f = fixture();
    await f.reconciler.reconcile();
    expect(f.paths).toEqual([
      "/api/agent/pr-babysitting/claim", "/api/agent/jobs/job_one/investigation-result", "/api/agent/pr-babysitting/report", "/api/agent/pr-babysitting/claim",
    ]);
    expect(f.getPolicy).toHaveBeenCalledExactlyOnceWith("acme/current");
    expect(f.read).toHaveBeenCalledExactlyOnceWith({ repositorySlug: "acme/current", referenceUrl }, undefined, expect.any(Function));
    expect(f.reports).toEqual([{ ...f.task, snapshot: f.snapshot }]);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("uses the incident repository only when the job does not override it", async () => {
    const f = fixture();
    Reflect.deleteProperty(f.detail.job, "repositorySlug");
    await f.reconciler.reconcile();
    expect(f.getPolicy).toHaveBeenCalledExactlyOnceWith("acme/original");
    expect(f.read).toHaveBeenCalledExactlyOnceWith({ repositorySlug: "acme/original", referenceUrl }, undefined, expect.any(Function));
  });

  it("rechecks authorization after reading and requests only the current head", async () => {
    const f = fixture("request");
    await f.reconciler.reconcile();
    expect(f.paths.filter(path => path.endsWith("/investigation-result"))).toHaveLength(2);
    expect(f.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repositorySlug: "acme/current", referenceUrl, expectedHeadSha: headSha, writeMode: "live" }));
    expect(f.reports).toEqual([{ ...f.task, snapshot: { ...f.snapshot, requested: true } }]);
  });

  it("does not request or report more work when switched off during the read", async () => {
    const f = fixture("request");
    f.read.mockImplementation(async () => {
      f.loop.enabled = false;
      return f.snapshot;
    });
    await f.reconciler.reconcile();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reports).toEqual([]);
  });

  it("reports dry-run as attention without requesting a review or changing the run", async () => {
    const f = fixture("request");
    f.policy.publication.mode = "dry-run";
    await expect(f.reconciler.reconcile()).resolves.toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reports).toEqual([{ ...f.task, requestAttempted: false, error: expect.stringContaining("dry-run") }]);
    expect(f.paths.every(path => path.includes("pr-babysitting") || path.endsWith("/investigation-result"))).toBe(true);
  });

  it.each(["generation", "token", "expired", "reference", "unrecorded", "other-organization", "disabled", "running", "workspace", "archived", "cancelled", "paused"])("ignores unauthorized or stale task: %s", async (kind) => {
    const f = fixture("request");
    if (kind === "generation") f.loop.generation = "new-generation";
    if (kind === "token") f.loop.lease.token = "new-lease";
    if (kind === "expired") f.loop.lease.expiresAt = "2020-01-01T00:00:00Z";
    if (kind === "reference") f.loop.referenceUrl = "https://github.com/acme/current/pull/85";
    if (kind === "unrecorded") f.detail.job.providerReferences = [];
    if (kind === "other-organization") f.detail.job.providerReferences[0]!.organizationId = "org_other";
    if (kind === "disabled") f.loop.enabled = false;
    if (kind === "running") f.detail.job.state = "running";
    if (kind === "workspace") f.detail.job.engineWorkspace.status = "removed";
    if (kind === "archived") Object.assign(f.detail.job, { archivedAt: "2026-09-22T12:00:00Z" });
    if (kind === "cancelled") Object.assign(f.detail.job, { cancellationRequestedAt: "2026-09-22T12:00:00Z" });
    if (kind === "paused") Object.assign(f.detail.job, { t3Automation: { mode: "paused" } });
    await f.reconciler.reconcile();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.reports).toEqual([]);
  });

  it("does not duplicate a pending request or request reviews on a closed PR", async () => {
    for (const update of [{ requested: true }, { state: "merged" as const }, { state: "closed" as const }]) {
      const f = fixture("request");
      Object.assign(f.snapshot, update);
      await f.reconciler.reconcile();
      expect(f.request).not.toHaveBeenCalled();
      expect(f.reports).toEqual([{ ...f.task, snapshot: f.snapshot }]);
    }
  });

  it.each(["read", "request"])("reports %s exceptions without failing the investigation", async (operation) => {
    const f = fixture("request");
    f[operation as "read" | "request"].mockRejectedValue(new Error("GitHub is unavailable"));
    await expect(f.reconciler.reconcile()).resolves.toBeUndefined();
    expect(f.reports).toEqual([{ ...f.task, requestAttempted: false, error: "GitHub is unavailable" }]);
    expect(f.paths.some(path => /fail|complete|cancel/.test(path))).toBe(false);
  });

  it("does not claim overlapping work and releases its guard after the first reconciliation", async () => {
    const f = fixture();
    let release!: (value: PrReviewSnapshot) => void;
    f.read.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = f.reconciler.reconcile();
    await vi.waitFor(() => expect(f.read).toHaveBeenCalledOnce());
    await f.reconciler.reconcile();
    expect(f.paths.filter(path => path.endsWith("/claim"))).toHaveLength(1);
    release(f.snapshot);
    await first;
    await f.reconciler.reconcile();
    expect(f.paths.filter(path => path.endsWith("/claim"))).toHaveLength(2);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 300_000);
    await f.reconciler.reconcile();
    expect(f.paths.filter(path => path.endsWith("/claim"))).toHaveLength(4);
  });

  it("waits 300 seconds between empty polling cycles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    f.broker.mockImplementation(async () => Response.json({ task: null }));
    await f.reconciler.reconcile();
    for (let elapsed = 60_000; elapsed < 300_000; elapsed += 60_000) {
      vi.setSystemTime(Date.now() + 60_000);
      await f.reconciler.reconcile();
    }
    expect(f.broker).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 60_000);
    await f.reconciler.reconcile();
    expect(f.broker).toHaveBeenCalledTimes(2);
  });

  it("marks uncertainty only after final authorization allowed a mutation", async () => {
    const f = fixture("request");
    f.request.mockImplementationOnce(async input => {
      expect(await input.authorize?.()).toBe(true);
      throw new Error("Connection lost after sending request");
    });
    await f.reconciler.reconcile();
    expect(f.reports[0]).toMatchObject({ requestAttempted: true, error: "Connection lost after sending request" });
  });

  it("rechecks OFF and dry-run immediately before mutation", async () => {
    const f = fixture("request");
    f.request.mockImplementationOnce(async input => {
      f.loop.enabled = false;
      expect(await input.authorize?.()).toBe(false);
      f.loop.enabled = true;
      f.policy.publication.mode = "dry-run";
      expect(await input.authorize?.()).toBe(false);
      return { requested: false };
    });
    await f.reconciler.reconcile();
  });

  it.each([429, 503])("reports transient authorization HTTP %s as a pre-write failure", async status => {
    const f = fixture("request");
    f.broker.mockResolvedValueOnce(Response.json({ task: f.task })).mockResolvedValueOnce(new Response("Unavailable", { status }))
      .mockImplementationOnce(async (_path, init) => { f.reports.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); })
      .mockResolvedValueOnce(Response.json({ task: null }));
    await f.reconciler.reconcile();
    expect(f.reports[0]).toMatchObject({ requestAttempted: false, error: expect.stringContaining(String(status)) });
    expect(f.request).not.toHaveBeenCalled();
  });
});
