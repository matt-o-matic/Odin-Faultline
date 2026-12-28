import {
  access,
  rm,
  writeFile,
} from "node:fs/promises";
import { repositoryPolicyHash } from "./worker-helpers.js";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RepositoryPolicySchema,
  type ApprovalType,
  type JobUpdate,
} from "@faultline/contracts";
import { runCommand } from "./process.js";
import { DeveloperWorker } from "./worker.js";
import {
  CommittingEngine,
  NoChangeEngine,
  PublicationProvider,
  FailingAuditProvider,
  CancellationRaceProvider,
  MissingPublicationBranchProvider,
  repositoryFixture,
  livePolicy,
  approved,
  issueReference,
  priorManifest,
  priorVerification,
  claimedJob,
  testIncident,
  waitUntil,
  temporaryDirectories,
} from "./worker-publication-test-fixtures.js";

const PUBLICATION_TEST_TIMEOUT_MS = 60_000;

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })));
});

describe("developer worker publication boundary", () => {
  it.each([true, false])("creates and verifies an attributed request with approval required: %s", async (approvalRequired) => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const job = claimedJob(incident);
    const policy = livePolicy(fixture.checkout);
    policy.publication.changeRequestApprovalRequired = approvalRequired;
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    const artifacts = new Map<string, string>();
    const approvals: ApprovalType[] = [];
    let consumed = 0;
    let claimAvailable = true;
    const provider = new PublicationProvider();
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        const body = JSON.parse(String(init?.body)) as {
          category: string;
          contentBase64: string;
        };
        artifacts.set(
          body.category,
          Buffer.from(body.contentBase64, "base64").toString("utf8"),
        );
        return Response.json({ id: `art_${body.category}` }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      if (path === `/api/agent/jobs/${job.id}/approvals`
        && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { type: ApprovalType };
        approvals.push(body.type);
        return Response.json(approved(job, body.type), { status: 201 });
      }
      if (path.includes("/approvals/") && path.endsWith("/consume")) {
        consumed += 1;
        return Response.json({ consumed: true });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    };
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      new CommittingEngine(),
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(approvals).toEqual(approvalRequired ? ["change-request-publication"] : []);
    expect(consumed).toBe(approvalRequired ? 1 : 0);
    expect(provider.issueCreates).toBe(1);
    expect(provider.publications).toBe(1);
    expect(provider.auditInputs).toHaveLength(2);
    expect(provider.auditInputs[0]?.expectedRemoteHead).toBeUndefined();
    expect(provider.auditInputs[1]?.expectedRemoteHead)
      .toMatch(/^[0-9a-f]{40}$/);
    expect(provider.body).toContain("## Independent station verification");
    expect(provider.body).toContain("complete published change");
    expect(provider.body).toContain("engine-committed.txt");
    expect(provider.body).toContain("engine-dirty.txt");
    expect(provider.body).toContain("will never merge");
    expect(provider.title).toBe("Fix: Checkout failure");
    const terminal = updates.at(-1);
    expect(terminal).toMatchObject({
      state: "complete",
      verification: {
        tier: "full-suite",
        passed: true,
        commandResults: [{ passed: true }],
      },
      providerAudits: [{ passed: true }, { passed: true }],
    });
    expect(terminal?.manifest?.files.map((file) => file.path)).toEqual([
      "engine-committed.txt",
      "engine-dirty.txt",
    ]);
    expect(terminal?.providerReferences?.map((reference) => reference.kind))
      .toEqual(["issue", "pull-request"]);
    expect(artifacts.get("patch")).toContain("committed by engine");
    expect(artifacts.get("patch")).toContain("left dirty by engine");
    expect(JSON.parse(artifacts.get("verification-output") ?? "{}"))
      .toMatchObject({ commandResults: [{ passed: true }] });
    await expect(access(join(fixture.worktrees, job.id))).resolves.toBeUndefined();
    expect(updates).toContainEqual(expect.objectContaining({
      engineWorkspace: expect.objectContaining({
        status: "retained",
        stationId: "agt_developer",
      }),
    }));
    const branch = "faultline/publish-publish";
    expect((await runCommand("git", [
      "rev-list",
      "--count",
      `main..${branch}`,
    ], { cwd: fixture.checkout })).stdout.trim()).toBe("2");
    const commit = (await runCommand("git", [
      "show",
      "-s",
      "--format=%an%n%B",
      branch,
    ], { cwd: fixture.checkout })).stdout;
    expect(commit).toContain("Faultline Agent");
    expect(commit).toContain("Faultline-Investigation: job_publish");
    expect(commit).not.toContain("engine local commit");
  }, PUBLICATION_TEST_TIMEOUT_MS);

  it("reconciles and audits a provider write when cancellation lands during publication", async () => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const job = claimedJob(incident);
    const policy = livePolicy(fixture.checkout);
    const provider = new CancellationRaceProvider();
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    let claimAvailable = true;
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        return Response.json({ id: "art_cancel" }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      if (
        path === `/api/agent/jobs/${job.id}/cancellation-acceptance`
        && init?.method === "POST"
      ) {
        return Response.json({ state: "cancellation-pending" });
      }
      if (
        path === `/api/agent/jobs/${job.id}/approvals`
        && init?.method === "POST"
      ) {
        const body = JSON.parse(String(init.body)) as {
          type: ApprovalType;
        };
        return Response.json(approved(job, body.type), { status: 201 });
      }
      if (path.includes("/approvals/") && path.endsWith("/consume")) {
        return Response.json({ consumed: true });
      }
      return Response.json(
        { error: `unexpected ${path}` },
        { status: 404 },
      );
    };
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      new CommittingEngine(),
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await provider.publicationStarted;
    expect(await worker.cancel(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(provider.publications).toBe(1);
    expect(provider.remoteReference).toBeDefined();
    expect(provider.reconciledOperation).toBe(true);
    expect(provider.auditedRecordedReference).toBe(true);
    expect(updates.at(-1)).toMatchObject({
      state: "cancelled",
      pullRequestUrl: provider.remoteReference?.url,
      providerAudits: [
        { passed: true },
        { passed: true },
      ],
      providerReferences: [
        { kind: "issue" },
        { kind: "pull-request" },
      ],
    });
    await expect(access(join(fixture.worktrees, job.id))).resolves.toBeUndefined();
    expect(updates).toContainEqual(expect.objectContaining({
      engineWorkspace: expect.objectContaining({
        status: "retained",
        stationId: "agt_developer",
      }),
    }));
  }, PUBLICATION_TEST_TIMEOUT_MS);

  it("stops before change publication when desired repository policy changes during approval", async () => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const job = claimedJob(incident);
    const policy = livePolicy(fixture.checkout);
    const provider = new PublicationProvider();
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    let claimAvailable = true;
    let worker: DeveloperWorker;
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        return Response.json({ id: "art_policy_change" }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      if (path === `/api/agent/jobs/${job.id}/approvals`
        && init?.method === "POST") {
        worker.replacePolicies(new Map([[
          policy.slug,
          RepositoryPolicySchema.parse({
            ...policy,
            publication: {
              ...policy.publication,
              mode: "dry-run",
            },
          }),
        ]]));
        const body = JSON.parse(String(init.body)) as { type: ApprovalType };
        return Response.json(approved(job, body.type), { status: 201 });
      }
      if (path.includes("/approvals/") && path.endsWith("/consume")) {
        return Response.json({ consumed: true });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    };
    worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      new CommittingEngine(),
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(provider.issueCreates).toBe(1);
    expect(provider.publications).toBe(0);
    expect(updates.at(-1)).toMatchObject({
      state: "failed",
    });
    expect(updates.at(-1)?.message).toMatch(/policy changed/i);
  }, PUBLICATION_TEST_TIMEOUT_MS);

  it("refuses publication when a successful engine run fails independent station verification", async () => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const job = {
      ...claimedJob(incident),
      providerReferences: [issueReference(incident)],
    };
    const live = livePolicy(fixture.checkout);
    const policy = RepositoryPolicySchema.parse({
      ...live,
      publication: {
        mode: "live",
        issueApprovalRequired: false,
        changeRequestApprovalRequired: false,
      },
      verification: {
        fullSuite: [[
          process.execPath,
          "-e",
          "console.error('station verification failed'); process.exit(1)",
        ]],
      },
    });
    const provider = new PublicationProvider();
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    const artifacts: string[] = [];
    let claimAvailable = true;
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        const body = JSON.parse(String(init?.body)) as { category: string };
        artifacts.push(body.category);
        return Response.json({ id: `art_${body.category}` }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    };
    const engine = new CommittingEngine();
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      engine,
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(provider.issueCreates).toBe(0);
    expect(provider.publications).toBe(0);
    expect(provider.auditInputs).toHaveLength(0);
    expect(updates.at(-1)).toMatchObject({
      state: "failed",
      engineSummary: "The root cause was fixed.",
      verification: {
        tier: "full-suite",
        passed: false,
        commandResults: [{
          passed: false,
          stderr: expect.stringContaining("station verification failed"),
        }],
      },
    });
    expect(artifacts).toEqual(expect.arrayContaining([
      "worktree-manifest",
      "patch",
      "engine-event-stream",
      "verification-output",
    ]));
    await expect(access(join(fixture.worktrees, job.id))).resolves.toBeUndefined();
    expect(updates).toContainEqual(expect.objectContaining({
      engineWorkspace: expect.objectContaining({
        status: "retained",
        stationId: "agt_developer",
      }),
    }));
  }, PUBLICATION_TEST_TIMEOUT_MS);

  it("persists a failed post-engine provider audit in the terminal run result", async () => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const job = claimedJob(incident);
    const live = livePolicy(fixture.checkout);
    const policy = RepositoryPolicySchema.parse({
      ...live,
      publication: {
        ...live.publication,
        mode: "dry-run",
      },
    });
    const provider = new FailingAuditProvider();
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    let claimAvailable = true;
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        return Response.json({ id: "art_test" }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    };
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      new CommittingEngine(),
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(provider.publications).toBe(0);
    expect(updates.at(-1)).toMatchObject({
      state: "failed",
      providerAudits: [{
        passed: false,
        unexplainedCommits: ["badc0ffee"],
      }],
    });
    expect(updates.at(-1)?.message).toMatch(/provider-write audit failed/i);
  }, PUBLICATION_TEST_TIMEOUT_MS);

  it("resumes a durably recorded publication commit without rerunning or duplicating the commit", async () => {
    const fixture = await repositoryFixture();
    const incident = testIncident();
    const policy = livePolicy(fixture.checkout);
    const branch = "faultline/publish-publish";
    await runCommand("git", ["switch", "-c", branch], {
      cwd: fixture.checkout,
    });
    await writeFile(
      join(fixture.checkout, "engine-committed.txt"),
      "committed by engine\n",
    );
    await writeFile(
      join(fixture.checkout, "engine-dirty.txt"),
      "left dirty by engine\n",
    );
    await runCommand("git", [
      "add",
      "engine-committed.txt",
      "engine-dirty.txt",
    ], { cwd: fixture.checkout });
    await runCommand("git", [
      "-c",
      "user.name=Faultline Agent",
      "-c",
      "user.email=faultline@localhost.invalid",
      "commit",
      "-m",
      "fix: recovered",
    ], { cwd: fixture.checkout });
    const publicationCommit = (await runCommand(
      "git",
      ["rev-parse", "HEAD"],
      { cwd: fixture.checkout },
    )).stdout.trim();
    await runCommand("git", ["switch", "main"], { cwd: fixture.checkout });
    const job = {
      ...claimedJob(incident),
      publicationCommit,
      publicationPolicyHash: repositoryPolicyHash(policy),
      engineSummary: "The original engine identified and fixed the checkout failure.",
      manifest: priorManifest(),
      verification: priorVerification(),
      providerReferences: [issueReference(incident)],
    };
    const provider = new MissingPublicationBranchProvider();
    const updates: Array<JobUpdate & { claimAttempt: number }> = [];
    let claimAvailable = true;
    const brokerRequest = async (
      path: string,
      init?: RequestInit,
    ): Promise<Response> => {
      if (path === `/api/agent/jobs/${job.id}/claim`) {
        if (!claimAvailable) return new Response(null, { status: 204 });
        claimAvailable = false;
        return Response.json(job);
      }
      if (path === "/api/agent/artifacts") {
        return Response.json({ id: "art_resume" }, { status: 201 });
      }
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(JSON.parse(String(init.body)) as JobUpdate & {
          claimAttempt: number;
        });
        return Response.json({ ok: true });
      }
      if (path === `/api/agent/jobs/${job.id}/approvals`
        && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { type: ApprovalType };
        return Response.json(approved(job, body.type), { status: 200 });
      }
      if (path.includes("/approvals/") && path.endsWith("/consume")) {
        return Response.json({ consumed: true });
      }
      return Response.json({ error: `unexpected ${path}` }, { status: 404 });
    };
    const engine = new NoChangeEngine();
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map([[policy.slug, policy]]),
      engine,
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setWorktreeRoot(fixture.worktrees);

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(engine.runs).toBe(0);
    expect(provider.issueCreates).toBe(0);
    expect(provider.publications).toBe(1);
    expect(provider.auditInputs).toHaveLength(4);
    expect(provider.body).toContain("engine-committed.txt");
    expect(provider.body).toContain("original engine identified");
    expect(updates.some((update) =>
      update.message?.includes("publication commit recovered"))).toBe(true);
    expect(updates.at(-1)).toMatchObject({
      state: "complete",
      publicationCommit,
      providerAudits: [{ passed: true }, { passed: true }],
    });
    expect((await runCommand("git", [
      "rev-list",
      "--count",
      `main..${branch}`,
    ], { cwd: fixture.checkout })).stdout.trim()).toBe("1");
  }, PUBLICATION_TEST_TIMEOUT_MS);
});
