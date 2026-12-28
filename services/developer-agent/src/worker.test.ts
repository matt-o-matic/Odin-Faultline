import { TestProvider, testIncident } from "./worker-test-fixtures.js";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  RepositoryPolicySchema,
  StationPolicySchema,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type JobUpdate,
} from "@faultline/contracts";
import { runCommand } from "./process.js";
import { prepareWorktree } from "./worktree.js";
import { DeveloperWorker } from "./worker.js";
import { StationEngineRouter } from "./engine-router.js";

const WORKER_COMPLETION_TIMEOUT_MS = 25_000;
const TEST_LEASE_EXPIRES_AT = "2099-01-01T00:00:00.000Z";

describe("developer worker acceptance flow", () => {
  it("accepts only the exact broker-pushed investigation", async () => {
    let requested = "";
    const worker = new DeveloperWorker(
      async (path) => {
        requested = path;
        return new Response(null, { status: 204 });
      },
      "dev_station",
      new Map(),
      new TestEngine(),
      [new TestProvider("github")],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    expect(await worker.accept("job_requested")).toBe(false);
    const url = new URL(requested, "https://broker.test");
    expect(url.pathname).toBe("/api/agent/jobs/job_requested/claim");
  });

  it("blocks a claimed repository absent from current desired state before engine or provider work", async () => {
    const incident: Incident = {
      ...testIncident(),
      id: "inc_stale_policy",
      error: {
        ...testIncident().error,
        repository: {
          slug: "attacker/injected",
          defaultBranch: "main",
        },
      },
    };
    const job: InvestigationJob & { incident: Incident } = {
      id: "job_stale_policy",
      organizationId: incident.organizationId,
      correlationId: incident.correlationId,
      traceId: incident.traceId,
      incidentId: incident.id,
      state: "claimed",
      attempts: 1,
      leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
      createdAt: incident.firstSeenAt,
      updatedAt: incident.lastSeenAt,
      providerReferences: [],
      duplicateCandidates: [],
      incident,
    };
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
      if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
        updates.push(
          JSON.parse(String(init.body)) as JobUpdate & {
            claimAttempt: number;
          },
        );
        return Response.json({ ok: true });
      }
      return Response.json(
        { error: `unexpected ${path}` },
        { status: 404 },
      );
    };
    const engine = new TestEngine();
    const provider = new TestProvider("github");
    const observedCapacity: number[] = [];
    const worker = new DeveloperWorker(
      brokerRequest,
      "agt_developer",
      new Map(),
      engine,
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );
    worker.setCapacityChangeHandler(() => {
      observedCapacity.push(worker.health().capacity.active);
    });

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(updates).toEqual([
      expect.objectContaining({
        claimAttempt: 1,
        state: "blocked",
        message:
          "No trusted developer-station policy exists for attacker/injected.",
      }),
    ]);
    expect(engine.runs).toBe(0);
    expect(provider.duplicateSearches).toBe(0);
    expect(provider.issueCreates).toBe(0);
    expect(provider.publications).toBe(0);
    expect(observedCapacity).toEqual([0]);
  });

  it("holds a confident closed GitHub match for a recurrence decision", async () => {
    const incident = testIncident();
    const closedIssue = {
      organizationId: incident.organizationId,
      adapterId: "github" as const,
      kind: "issue" as const,
      externalId: "42",
      url: "https://github.com/acme/api/issues/42",
      status: "CLOSED",
      title: "Previously resolved checkout failure",
    };
    const job: InvestigationJob & { incident: Incident } = {
      id: "job_closed_duplicate",
      organizationId: incident.organizationId,
      correlationId: incident.correlationId,
      traceId: incident.traceId,
      incidentId: incident.id,
      state: "claimed",
      attempts: 1,
      leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
      createdAt: incident.firstSeenAt,
      updatedAt: incident.lastSeenAt,
      providerReferences: [],
      duplicateCandidates: [],
      incident,
    };
    const updates: JobUpdate[] = [];
    let claimAvailable = true;
    const provider = new TestProvider("github", {
      outcome: "confident",
      reference: closedIssue,
      confidence: 1,
      rationale: "Exact fingerprint marker.",
    });
    const policy = RepositoryPolicySchema.parse({
      slug: "acme/api",
      localPath: "/tmp/acme-api-not-needed",
      scm: { adapterId: "github" },
      tracker: { adapterId: "github" },
      publication: { mode: "dry-run" },
    });
    const worker = new DeveloperWorker(
      async (path, init) => {
        if (path === `/api/agent/jobs/${job.id}/claim`) {
          if (!claimAvailable) return new Response(null, { status: 204 });
          claimAvailable = false;
          return Response.json(job);
        }
        if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
          updates.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        return new Response(null, { status: 404 });
      },
      "agt_developer",
      new Map([[policy.slug, policy]]),
      new TestEngine(),
      [provider],
      undefined,
      undefined,
      { jobUpdateIntervalMs: 0 },
    );

    expect(await worker.accept(job.id)).toBe(true);
    await waitUntil(() => worker.health().activeJobs.length === 0);

    expect(updates.at(-1)).toMatchObject({
      state: "awaiting-recurrence-decision",
      duplicateCandidates: [closedIssue],
      recurrenceContext: {
        reference: closedIssue,
        canReopen: false,
      },
    });
    expect(provider.duplicateSearches).toBe(1);
  });

  it("completes a broker-assigned dry-run in an isolated worktree without provider writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-worker-"));
    try {
      const origin = join(root, "origin.git");
      const checkout = join(root, "checkout");
      const worktrees = join(root, "worktrees");
      await runCommand("git", ["init", "--bare", origin]);
      await runCommand("git", ["clone", origin, checkout]);
      await runCommand("git", ["config", "user.email", "faultline@example.invalid"], { cwd: checkout });
      await runCommand("git", ["config", "user.name", "Faultline Test"], { cwd: checkout });
      await writeFile(join(checkout, "README.md"), "before\n", "utf8");
      await runCommand("git", ["add", "README.md"], { cwd: checkout });
      await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
      await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
      await runCommand("git", ["push", "-u", "origin", "main"], { cwd: checkout });

      const incident = testIncident();
      const job: InvestigationJob & { incident: Incident } = {
        id: "job_dry_run",
        organizationId: incident.organizationId,
        correlationId: incident.correlationId,
        traceId: incident.traceId,
        incidentId: incident.id,
        state: "claimed",
        attempts: 1,
        leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
        createdAt: incident.firstSeenAt,
        updatedAt: incident.lastSeenAt,
        preSteeringInstructions: "Inspect the shared worker first.",
        engineRouteOverride: {
          adapterId: "test-engine",
          modelId: "test-spark",
        },
        providerReferences: [],
        duplicateCandidates: [],
        incident,
      };
      const policy = RepositoryPolicySchema.parse({
        slug: "acme/api",
        defaultBranch: "main",
        localPath: checkout,
        scm: { adapterId: "github" },
        tracker: { adapterId: "jira", projectKey: "OPS", baseUrl: "https://jira.example.invalid" },
        publication: { mode: "dry-run" },
        verification: { fullSuite: [[process.execPath, "-e", "process.exit(0)"]] },
      });
      const updates: Array<JobUpdate & { claimAttempt: number }> = [];
      const artifacts: string[] = [];
      const artifactOperationKeys: string[] = [];
      let claimAvailable = true;
      const brokerRequest = async (path: string, init?: RequestInit): Promise<Response> => {
        if (path === `/api/agent/jobs/${job.id}/claim`) {
          if (!claimAvailable) return new Response(null, { status: 204 });
          claimAvailable = false;
          return Response.json(job);
        }
        if (path === "/api/agent/artifacts") {
          const body = JSON.parse(String(init?.body)) as {
            category: string;
            operationKey: string;
          };
          artifacts.push(body.category);
          artifactOperationKeys.push(body.operationKey);
          return Response.json({ id: `art_${body.category}` }, { status: 201 });
        }
        if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
          updates.push(JSON.parse(String(init.body)) as JobUpdate & { claimAttempt: number });
          return Response.json({ ok: true });
        }
        return Response.json({ error: `unexpected ${path}` }, { status: 404 });
      };
      const engine = new TestEngine();
      const engineRouter = new StationEngineRouter([engine]);
      await engineRouter.refreshCatalogs();
      const scmProvider = new TestProvider("github");
      const trackerProvider = new TestProvider("jira");
      const worker = new DeveloperWorker(brokerRequest, "agt_developer", new Map([[policy.slug, policy]]), engine, [scmProvider, trackerProvider], engineRouter, undefined, { jobUpdateIntervalMs: 0 });
      worker.setWorktreeRoot(worktrees);
      worker.setStationPolicy(StationPolicySchema.parse({
        stationId: "dev_developer",
        displayName: "Test station",
        engineSettings: { adapterId: "test-engine" },
      }));

      expect(await worker.accept(job.id)).toBe(true);
      await waitUntil(
        () => worker.health().activeJobs.length === 0,
        WORKER_COMPLETION_TIMEOUT_MS,
      );

      expect(engine.runs).toBe(1);
      expect(engine.lastRequest?.preSteeringInstructions)
        .toBe("Inspect the shared worker first.");
      expect(engine.lastRequest?.settings).toMatchObject({
        adapterId: "test-engine",
        model: "test-spark",
      });
      expect(trackerProvider.duplicateSearches).toBe(1);
      expect(scmProvider.duplicateSearches).toBe(0);
      expect(trackerProvider.issueCreates).toBe(0);
      expect(scmProvider.publications).toBe(0);
      expect(updates.map((update) => update.state)).toEqual(expect.arrayContaining([
        "checking-duplicates", "preparing-worktree", "running-engine", "verifying", "complete",
      ]));
      expect(updates.every((update) => update.claimAttempt === job.attempts)).toBe(true);
      const terminal = updates.at(-1);
      expect(terminal).toMatchObject({ state: "complete", verification: { passed: true }, providerAudits: [{ passed: true }, { passed: true }] });
      expect(updates.find((update) => update.engineRoutes)?.engineRoutes)
        .toEqual([expect.objectContaining({
          kind: "selection",
          runId: job.id,
          selection: expect.objectContaining({ modelId: "test-spark" }),
        })]);
      expect(updates.find((update) => update.engineActivity)?.engineActivity)
        .toEqual([expect.objectContaining({
          kind: "status",
          summary: "Test engine started.",
        })]);
      expect(terminal?.manifest?.files).toEqual([{ path: "fix.txt", state: "untracked" }]);
      expect(artifacts).toEqual(expect.arrayContaining(["worktree-manifest", "patch", "engine-event-stream", "verification-output"]));
      expect(artifactOperationKeys).toEqual(expect.arrayContaining([
        `${job.id}:${job.attempts}:worktree-manifest`,
        `${job.id}:${job.attempts}:patch`,
        `${job.id}:${job.attempts}:engine-event-stream`,
        `${job.id}:${job.attempts}:verification-output`,
      ]));
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }, 45_000);

  it("retains the isolated worktree when the selected engine fails after route selection", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-worker-engine-failure-"));
    try {
      const origin = join(root, "origin.git");
      const checkout = join(root, "checkout");
      const worktrees = join(root, "worktrees");
      await runCommand("git", ["init", "--bare", origin]);
      await runCommand("git", ["clone", origin, checkout]);
      await runCommand("git", ["config", "user.email", "faultline@example.invalid"], { cwd: checkout });
      await runCommand("git", ["config", "user.name", "Faultline Test"], { cwd: checkout });
      await writeFile(join(checkout, "README.md"), "before\n", "utf8");
      await runCommand("git", ["add", "README.md"], { cwd: checkout });
      await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
      await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
      await runCommand("git", ["push", "-u", "origin", "main"], { cwd: checkout });

      const incident = testIncident();
      const job: InvestigationJob & { incident: Incident } = {
        id: "job_engine_failure",
        organizationId: incident.organizationId,
        correlationId: incident.correlationId,
        traceId: incident.traceId,
        incidentId: incident.id,
        state: "claimed",
        attempts: 1,
        leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
        createdAt: incident.firstSeenAt,
        updatedAt: incident.lastSeenAt,
        providerReferences: [],
        duplicateCandidates: [],
        incident,
      };
      const policy = RepositoryPolicySchema.parse({
        slug: "acme/api",
        defaultBranch: "main",
        localPath: checkout,
        scm: { adapterId: "github" },
        tracker: { adapterId: "jira", projectKey: "OPS" },
        publication: { mode: "dry-run" },
      });
      const updates: Array<JobUpdate & { claimAttempt: number }> = [];
      let claimed = false;
      const brokerRequest = async (path: string, init?: RequestInit): Promise<Response> => {
        if (path === `/api/agent/jobs/${job.id}/claim`) {
          if (claimed) return new Response(null, { status: 204 });
          claimed = true;
          return Response.json(job);
        }
        if (path === `/api/agent/jobs/${job.id}` && init?.method === "PATCH") {
          updates.push(JSON.parse(String(init.body)) as JobUpdate & { claimAttempt: number });
          return Response.json({ ok: true });
        }
        return Response.json({ error: `unexpected ${path}` }, { status: 404 });
      };
      const engine = new TestEngine(new Error("selected provider process failed"));
      const router = new StationEngineRouter([engine]);
      await router.refreshCatalogs();
      const worker = new DeveloperWorker(
        brokerRequest,
        "agt_developer",
        new Map([[policy.slug, policy]]),
        engine,
        [new TestProvider("github"), new TestProvider("jira")],
        router,
        undefined,
        { jobUpdateIntervalMs: 0 },
      );
      worker.setWorktreeRoot(worktrees);
      worker.setStationPolicy(StationPolicySchema.parse({
        stationId: "dev_developer",
        displayName: "Test station",
        engineSettings: { adapterId: "test-engine" },
      }));

      expect(await worker.accept(job.id)).toBe(true);
      await waitUntil(() => worker.health().activeJobs.length === 0);

      expect(updates.at(-1)).toMatchObject({
        state: "failed",
        message: "selected provider process failed",
      });
      expect(updates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          engineWorkspace: expect.objectContaining({
            status: "retained",
            stationId: "agt_developer",
          }),
        }),
      ]));
      expect((await readdir(worktrees)).length).toBeGreaterThan(0);
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }, 45_000);

  it.each([false, true])("resumes a retained task with published PR=%s and verifies only before publication", async (published) => {
    const root = await mkdtemp(join(tmpdir(), "faultline-follow-up-"));
    try {
      const origin = join(root, "origin.git");
      const checkout = join(root, "checkout");
      const worktrees = join(root, "worktrees");
      await runCommand("git", ["init", "--bare", origin]);
      await runCommand("git", ["clone", origin, checkout]);
      await runCommand(
        "git",
        ["config", "user.email", "faultline@example.invalid"],
        { cwd: checkout },
      );
      await runCommand(
        "git",
        ["config", "user.name", "Faultline Test"],
        { cwd: checkout },
      );
      await writeFile(join(checkout, "README.md"), "before\n", "utf8");
      await runCommand("git", ["add", "README.md"], { cwd: checkout });
      await runCommand("git", ["commit", "-m", "initial"], {
        cwd: checkout,
      });
      await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
      await runCommand("git", ["push", "-u", "origin", "main"], {
        cwd: checkout,
      });

      const incident = testIncident();
      const jobId = "job_follow_up";
      const policy = RepositoryPolicySchema.parse({
        slug: "acme/api",
        defaultBranch: "main",
        localPath: checkout,
        scm: { adapterId: "github" },
        tracker: { adapterId: "jira", projectKey: "OPS" },
        publication: { mode: published ? "live" : "dry-run" },
        verification: { fullSuite: [[process.execPath, "-e", `require('node:fs').writeFileSync(${JSON.stringify(join(root, "verified"))}, 'ran')`]] },
      });
      const prepared = await prepareWorktree(
        incident,
        policy,
        jobId,
        undefined,
        worktrees,
      );
      if (!published) await runCommand(
        "git",
        ["remote", "set-url", "origin", join(root, "missing-origin.git")],
        { cwd: checkout },
      );
      const job: InvestigationJob & { incident: Incident } = {
        id: jobId,
        organizationId: incident.organizationId,
        correlationId: incident.correlationId,
        traceId: incident.traceId,
        incidentId: incident.id,
        state: "claimed",
        attempts: 2,
        leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
        createdAt: incident.firstSeenAt,
        updatedAt: incident.lastSeenAt,
        engineId: "test-engine",
        engineSessionId: "session_original",
        engineSessionResumable: true,
        t3EventCursor: 17,
        engineWorkspace: {
          status: "retained",
          stationId: "agt_developer",
          retainedAt: incident.lastSeenAt,
          baselineRevision: prepared.baselineRevision,
        },
        pendingEngineFollowUp: {
          id: "followup_fixture01",
          message: "Recheck the retained implementation.",
          requestedBy: "oidc:test:admin",
          requestedAt: incident.lastSeenAt,
          stationId: "agt_developer",
        },
        providerReferences: published ? [{ organizationId: incident.organizationId, adapterId: "github",
          kind: "pull-request", externalId: "8", url: "https://github.com/acme/api/pull/8", status: "OPEN" }] : [],
        duplicateCandidates: [],
        incident,
      };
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
          const body = JSON.parse(String(init?.body)) as { category: string };
          return Response.json(
            { id: `art_${body.category}` },
            { status: 201 },
          );
        }
        if (
          path === `/api/agent/jobs/${job.id}`
          && init?.method === "PATCH"
        ) {
          updates.push(
            JSON.parse(String(init.body)) as JobUpdate & {
              claimAttempt: number;
            },
          );
          return Response.json({ ok: true });
        }
        return Response.json(
          { error: `unexpected ${path}` },
          { status: 404 },
        );
      };
      const engine = new TestEngine();
      const scmProvider = new TestProvider("github");
      const trackerProvider = new TestProvider("jira");
      const worker = new DeveloperWorker(
        brokerRequest,
        "agt_developer",
        new Map([[policy.slug, policy]]),
        engine,
        [scmProvider, trackerProvider],
        undefined,
        undefined,
        { jobUpdateIntervalMs: 0 },
      );
      worker.setWorktreeRoot(worktrees);

      expect(await worker.accept(job.id)).toBe(true);
      await waitUntil(
        () => worker.health().activeJobs.length === 0,
        WORKER_COMPLETION_TIMEOUT_MS,
      );

      expect(engine.runs).toBe(0);
      expect(engine.resumes).toBe(1);
      expect(engine.lastResumeInput).toEqual({
        sessionId: "session_original",
        message: "Recheck the retained implementation.",
        cursor: 17,
      });
      expect(trackerProvider.duplicateSearches).toBe(0);
      expect(scmProvider.duplicateSearches).toBe(0);
      expect(trackerProvider.referenceLookups).toBe(0);
      expect(scmProvider.referenceLookups).toBe(0);
      expect(trackerProvider.issueCreates).toBe(0);
      expect(updates.map((update) => update.state).filter(Boolean))
        .not.toContain("checking-duplicates");
      expect(updates.map((update) => update.state).filter(Boolean))
        .not.toContain("preparing-worktree");
      expect(updates[0]).toMatchObject({
        state: "running-engine",
        message: "Resuming test-engine on the retained engine task.",
      });
      expect(updates.at(-1)).toMatchObject({
        state: "complete",
        engineSessionId: "session_original",
      });
      expect(await readFile(join(prepared.path, "follow-up.txt"), "utf8"))
        .toBe("Recheck the retained implementation.\n");
      expect((await readdir(root)).includes("verified")).toBe(!published);
      if (published) {
        expect(updates.some(update => update.verification || update.verificationAttempts)).toBe(false);
        expect(updates.at(-1)?.providerReferences).toEqual(job.providerReferences);
        const head = (await runCommand("git", ["rev-parse", "HEAD"], { cwd: prepared.path })).stdout.trim();
        const remote = (await runCommand("git", ["ls-remote", "origin", `refs/heads/${prepared.branch}`], { cwd: prepared.path })).stdout;
        expect(remote).toContain(head);
        expect(updates.at(-1)?.publicationCommit).toBe(head);
      }
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }, 45_000);

  it.each(["run", "accept"] as const)(
    "continues the exact retained worktree in verification mode %s without duplicate search or a new engine turn",
    async (mode) => {
    const root = await mkdtemp(join(tmpdir(), `faultline-revalidate-${mode}-`));
    try {
      const origin = join(root, "origin.git");
      const checkout = join(root, "checkout");
      const worktrees = join(root, "worktrees");
      await runCommand("git", ["init", "--bare", origin]);
      await runCommand("git", ["clone", origin, checkout]);
      await runCommand(
        "git",
        ["config", "user.email", "faultline@example.invalid"],
        { cwd: checkout },
      );
      await runCommand(
        "git",
        ["config", "user.name", "Faultline Test"],
        { cwd: checkout },
      );
      await writeFile(join(checkout, "README.md"), "before\n", "utf8");
      await runCommand("git", ["add", "README.md"], { cwd: checkout });
      await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
      await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
      await runCommand("git", ["push", "-u", "origin", "main"], {
        cwd: checkout,
      });

      const incident = testIncident();
      const jobId = `job_revalidate_${mode}`;
      const policy = RepositoryPolicySchema.parse({
        slug: "acme/api",
        defaultBranch: "main",
        localPath: checkout,
        scm: { adapterId: "github" },
        tracker: {
          adapterId: "jira",
          projectKey: "OPS",
          baseUrl: "https://jira.example.invalid",
        },
        publication: { mode: "dry-run" },
        verification: {
          fullSuite: [[
            process.execPath,
            "-e",
            "process.exit(require('fs').existsSync('repair.ok') ? 0 : 1)",
          ]],
        },
      });
      const prepared = await prepareWorktree(
        incident,
        policy,
        jobId,
        undefined,
        worktrees,
      );
      await writeFile(join(prepared.path, "fix.txt"), "manual fix\n", "utf8");
      if (mode === "run") {
        await writeFile(join(prepared.path, "repair.ok"), "ready\n", "utf8");
      }
      const job: InvestigationJob & { incident: Incident } = {
        id: jobId,
        organizationId: incident.organizationId,
        correlationId: incident.correlationId,
        traceId: incident.traceId,
        incidentId: incident.id,
        state: "claimed",
        attempts: 2,
        leaseExpiresAt: TEST_LEASE_EXPIRES_AT,
        createdAt: incident.firstSeenAt,
        updatedAt: incident.lastSeenAt,
        engineId: "test-engine",
        engineSessionId: "session_original",
        engineSessionResumable: true,
        engineSummary: "Original final response.",
        engineActivity: [{
          id: "eng_evt_original01",
          occurredAt: incident.lastSeenAt,
          kind: "assistant",
          summary: "Original final response.",
          threadId: "session_original",
          turnId: "turn_original",
        }],
        engineWorkspace: {
          status: "retained",
          stationId: "agt_developer",
          retainedAt: incident.lastSeenAt,
          baselineRevision: prepared.baselineRevision,
        },
        pendingVerificationResume: {
          id: "revalidate_fixture01",
          requestedBy: "oidc:test:admin",
          requestedAt: incident.lastSeenAt,
          stationId: "agt_developer",
          mode,
        },
        failureCheckpoint: {
          stage: "verification",
          recoverableFrom: "verification",
          failedAt: incident.lastSeenAt,
          detail: "npm ci failed",
        },
        verificationAttempts: [{
          id: "verify_fixture01",
          source: mode === "accept"
            ? "operator-override"
            : "manual-revalidation",
          status: "queued",
          stationId: "agt_developer",
          requestedBy: "oidc:test:admin",
          requestedAt: incident.lastSeenAt,
        }],
        providerReferences: [],
        duplicateCandidates: [],
        incident,
      };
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
          const body = JSON.parse(String(init?.body)) as {
            category: string;
          };
          artifacts.push(body.category);
          return Response.json(
            { id: `art_${body.category}` },
            { status: 201 },
          );
        }
        if (
          path === `/api/agent/jobs/${job.id}`
          && init?.method === "PATCH"
        ) {
          updates.push(
            JSON.parse(String(init.body)) as JobUpdate & {
              claimAttempt: number;
            },
          );
          return Response.json({ ok: true });
        }
        return Response.json(
          { error: `unexpected ${path}` },
          { status: 404 },
        );
      };
      const engine = new TestEngine();
      const scmProvider = new TestProvider("github");
      const trackerProvider = new TestProvider("jira");
      const worker = new DeveloperWorker(
        brokerRequest,
        "agt_developer",
        new Map([[policy.slug, policy]]),
        engine,
        [scmProvider, trackerProvider],
        undefined,
        undefined,
        { jobUpdateIntervalMs: 0 },
      );
      worker.setWorktreeRoot(worktrees);

      expect(await worker.revalidate(job.id, mode)).toBe(true);
      await waitUntil(
        () => worker.health().activeJobs.length === 0,
        WORKER_COMPLETION_TIMEOUT_MS,
      );

      expect(engine.runs).toBe(0);
      expect(trackerProvider.duplicateSearches).toBe(0);
      expect(scmProvider.duplicateSearches).toBe(0);
      expect(updates.map((update) => update.state)).toEqual([
        "preparing-worktree",
        "verifying",
        "verifying",
        "verifying",
        "complete",
      ]);
      expect(
        updates.slice(0, -1).every(
          (update) => update.pendingVerificationResume === undefined,
        ),
      ).toBe(true);
      expect(updates.at(-1)).toMatchObject({
        state: "complete",
        engineSessionId: "session_original",
        pendingVerificationResume: null,
        verification: {
          passed: true,
          tier: mode === "accept"
            ? "operator-override"
            : "full-suite",
        },
      });
      expect(artifacts).toEqual([
        "worktree-manifest",
        "patch",
        "verification-output",
      ]);
      expect(await readFile(join(prepared.path, "fix.txt"), "utf8"))
        .toBe("manual fix\n");
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }, 45_000);
});

class TestEngine implements EngineAdapter {
  readonly id = "test-engine";
  readonly classification = { nanoClass: true, miniClass: true };
  readonly supportsSessionResume = true;
  runs = 0;
  resumes = 0;
  lastRequest?: Parameters<EngineAdapter["run"]>[0];
  lastResumeInput?: { sessionId: string; message: string; cursor?: number };
  constructor(private readonly failure?: Error) {}
  accountReport() {
    const observedAt = new Date().toISOString();
    return {
      adapterId: this.id,
      adapterLabel: "Test",
      supportsLimitReporting: false,
      accounts: [{
        id: "acct_test-engine",
        provider: this.id,
        label: "Test",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable" as const,
          source: "unavailable" as const,
          collectedAt: observedAt,
          windows: [] as [],
          reason: "Not exposed.",
        },
      }],
      observedAt,
    };
  }
  async refreshAccounts() { return this.accountReport(); }
  modelCatalog() {
    return {
      adapterId: this.id,
      accountId: "acct_test-engine",
      observedAt: new Date().toISOString(),
      availability: "available" as const,
      models: [{
        adapterId: this.id,
        accountId: "acct_test-engine",
        modelId: "test-spark",
        available: true,
        inputModalities: ["text" as const],
        tools: ["repository.read", "repository.edit", "shell"],
        plugins: [],
        maximumComplexity: "standard" as const,
        costClass: "lowest" as const,
        latencyClass: "instant" as const,
        reasoningEfforts: ["low"],
        automaticTaskKinds: [
          "nano-triage" as const,
          "mini-triage" as const,
          "simple-fix" as const,
        ],
      }],
    };
  }
  async refreshModelCatalog() { return this.modelCatalog(); }
  async classify(): Promise<any> { throw new Error("Classification is outside this worker flow."); }
  async run(request: Parameters<EngineAdapter["run"]>[0]) {
    this.runs += 1;
    this.lastRequest = request;
    await request.onActivity?.({
      id: "eng_evt_activity_test",
      kind: "status",
      summary: "Test engine started.",
      occurredAt: new Date().toISOString(),
    });
    if (this.failure) throw this.failure;
    await writeFile(join(request.workingDirectory, "fix.txt"), "verified fix\n", "utf8");
    return { finalResponse: "Root cause fixed.", eventStream: '{"event":"done"}\n', sessionId: "session_test" };
  }
  async resume(
    request: Parameters<NonNullable<EngineAdapter["resume"]>>[0],
    input: Parameters<NonNullable<EngineAdapter["resume"]>>[1],
  ) {
    this.resumes += 1;
    this.lastRequest = request;
    this.lastResumeInput = input;
    await request.onActivity?.({
      id: "eng_evt_follow_up_test",
      kind: "status",
      summary: "Test engine resumed.",
      occurredAt: new Date().toISOString(),
      threadId: input.sessionId,
    });
    await writeFile(
      join(request.workingDirectory, "follow-up.txt"),
      `${input.message}\n`,
      "utf8",
    );
    return {
      finalResponse: "Follow-up complete.",
      eventStream: '{"event":"done"}\n',
      sessionId: input.sessionId,
    };
  }
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMilliseconds = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for worker completion.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
