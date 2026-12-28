import {
  EngineModelCatalogSchema,
  RepositoryPolicySchema,
  StationPolicySchema,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type JobUpdate,
  type ProviderAdapter,
  type ProviderCapability,
} from "@faultline/contracts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCommand } from "./process.js";
import { DeveloperWorker } from "./worker.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) =>
    rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })));
});

describe("developer worker broker outage behavior", () => {
  it("keeps one engine run through a short outage and resumes lease renewal", async () => {
    const fixture = await workerFixture();
    await fixture.worker.accept("job_outage");
    await fixture.engine.waitUntilStarted();
    fixture.broker.offline = true;
    await expect(fixture.worker.renewActiveLeases(
      Date.parse(fixture.job.leaseExpiresAt!) - 1_000,
    )).rejects.toThrow(/offline/i);
    expect(fixture.worker.health().activeJobs).toEqual([fixture.job.id]);
    expect(await fixture.worker.accept("job_outage")).toBe(false);
    expect(fixture.engine.runs).toBe(1);
    expect(fixture.provider.duplicateSearches).toBe(1);

    fixture.broker.offline = false;
    await fixture.worker.renewActiveLeases();
    fixture.engine.complete();
    await waitUntil(() => fixture.worker.health().activeJobs.length === 0);

    expect(fixture.engine.runs).toBe(1);
    expect(fixture.provider.duplicateSearches).toBe(1);
    expect(fixture.provider.writes).toBe(0);
    expect(fixture.broker.claims).toBe(1);
    expect(fixture.broker.updates.at(-1)).toMatchObject({
      state: "complete",
      verification: { passed: true },
    });
  });

  it("aborts an engine run after an unavailable broker outlives the lease", async () => {
    const fixture = await workerFixture();
    await fixture.worker.accept("job_outage");
    await fixture.engine.waitUntilStarted();
    fixture.broker.offline = true;
    await expect(fixture.worker.renewActiveLeases(
      Date.parse(fixture.job.leaseExpiresAt!) + 1,
    )).rejects.toThrow(/offline/i);
    await waitUntil(() => fixture.worker.health().activeJobs.length === 0);

    expect(fixture.engine.runs).toBe(1);
    expect(fixture.engine.aborted).toBe(true);
    expect(fixture.provider.writes).toBe(0);
    expect(fixture.worker.health().lastFailure).toMatch(/lease expired/i);
    expect(fixture.broker.updates.some((update) =>
      ["opening-pr", "complete"].includes(update.state))).toBe(false);
  });
});

async function workerFixture() {
  const root = await mkdtemp(join(tmpdir(), "faultline-worker-outage-"));
  temporaryRoots.push(root);
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const worktrees = join(root, "worktrees");
  await runCommand("git", ["init", "--bare", origin]);
  await runCommand("git", ["clone", origin, checkout]);
  await runCommand("git", ["config", "user.email", "faultline@example.invalid"], {
    cwd: checkout,
  });
  await runCommand("git", ["config", "user.name", "Faultline Test"], {
    cwd: checkout,
  });
  await writeFile(join(checkout, "README.md"), "before\n", "utf8");
  await runCommand("git", ["add", "README.md"], { cwd: checkout });
  await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
  await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
  await runCommand("git", ["push", "-u", "origin", "main"], { cwd: checkout });

  const incident = outageIncident();
  const job: InvestigationJob & { incident: Incident } = {
    id: "job_outage",
    organizationId: incident.organizationId,
    correlationId: incident.correlationId,
    traceId: incident.traceId,
    incidentId: incident.id,
    state: "claimed",
    attempts: 1,
    createdAt: incident.firstSeenAt,
    updatedAt: incident.lastSeenAt,
    claimedBy: "dev_outage",
    leasedAt: new Date().toISOString(),
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    providerReferences: [],
    duplicateCandidates: [],
    incident,
  };
  const policy = RepositoryPolicySchema.parse({
    slug: "acme/outage",
    defaultBranch: "main",
    localPath: checkout,
    scm: { adapterId: "github" },
    tracker: { adapterId: "github" },
    publication: { mode: "dry-run" },
    verification: {
      fullSuite: [[process.execPath, "-e", "process.exit(0)"]],
    },
  });
  const broker = new OutageBroker(job);
  const engine = new BlockingEngine();
  const provider = new CountingProvider();
  const worker = new DeveloperWorker(
    broker.request,
    "dev_outage",
    new Map([[policy.slug, policy]]),
    engine,
    [provider],
    undefined,
    undefined,
    { jobUpdateIntervalMs: 0 },
  );
  worker.setWorktreeRoot(worktrees);
  worker.setStationPolicy(StationPolicySchema.parse({
    stationId: "dev_outage",
    displayName: "Outage station",
    resourceLimits: { minimumFreeDiskMb: 128 },
  }));
  return { broker, engine, provider, worker, job };
}

class OutageBroker {
  offline = false;
  claims = 0;
  updates: JobUpdate[] = [];
  private claimAvailable = true;

  constructor(private readonly job: InvestigationJob & { incident: Incident }) {}

  readonly request = async (
    path: string,
    init?: RequestInit,
  ): Promise<Response> => {
    if (this.offline) throw new Error("Broker is offline.");
    if (path === "/api/agent/jobs/job_outage/claim") {
      this.claims += 1;
      if (!this.claimAvailable) return new Response(null, { status: 204 });
      this.claimAvailable = false;
      return Response.json(this.job);
    }
    if (path === "/api/agent/jobs/leases") {
      return Response.json({
        renewed: [{
          jobId: this.job.id,
          claimAttempt: this.job.attempts,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        }],
        rejected: [],
      });
    }
    if (path === "/api/agent/artifacts") {
      const body = JSON.parse(String(init?.body)) as { category: string };
      return Response.json({ id: `art_${body.category}` }, { status: 201 });
    }
    if (path === `/api/agent/jobs/${this.job.id}`
      && init?.method === "PATCH") {
      this.updates.push(JSON.parse(String(init.body)) as JobUpdate);
      return Response.json({ ok: true });
    }
    return Response.json({ error: `Unexpected ${path}` }, { status: 404 });
  };
}

class BlockingEngine implements EngineAdapter {
  readonly id = "outage-engine";
  readonly classification = { nanoClass: true, miniClass: true };
  runs = 0;
  aborted = false;
  private startedResolve!: () => void;
  private completeResolve!: () => void;
  private readonly started = new Promise<void>((resolveStarted) => {
    this.startedResolve = resolveStarted;
  });
  private readonly completion = new Promise<void>((resolveComplete) => {
    this.completeResolve = resolveComplete;
  });

  accountReport() {
    const observedAt = new Date().toISOString();
    return {
      adapterId: this.id,
      adapterLabel: "Outage engine",
      supportsLimitReporting: false,
      accounts: [{
        id: "acct_outage",
        provider: this.id,
        label: "Outage",
        active: true,
        authenticated: true,
        limits: {
          availability: "unavailable" as const,
          source: "unavailable" as const,
          collectedAt: observedAt,
          windows: [],
          reason: "Not exposed.",
        },
      }],
      observedAt,
    };
  }

  async refreshAccounts() {
    return this.accountReport();
  }

  modelCatalog() {
    return EngineModelCatalogSchema.parse({
      adapterId: this.id,
      accountId: "acct_outage",
      observedAt: new Date().toISOString(),
      availability: "available",
      models: [{
        adapterId: this.id,
        accountId: "acct_outage",
        modelId: "outage-model",
        available: true,
        inputModalities: ["text"],
        tools: ["repository.read", "repository.edit", "shell"],
        plugins: [],
        maximumComplexity: "advanced",
        costClass: "lowest",
        latencyClass: "fast",
        reasoningEfforts: [],
      }],
    });
  }

  async refreshModelCatalog() {
    return this.modelCatalog();
  }

  async classify(): Promise<never> {
    throw new Error("Classification is not used in the outage test.");
  }

  async run(request: Parameters<EngineAdapter["run"]>[0]) {
    const signal = request.signal ?? new AbortController().signal;
    this.runs += 1;
    this.startedResolve();
    try {
      await Promise.race([
        this.completion,
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(signal.reason), { once: true });
        }),
      ]);
      signal.throwIfAborted();
      await writeFile(
        join(request.workingDirectory, "fix.txt"),
        "outage-safe fix\n",
      );
      return {
        finalResponse: "Outage-safe fix completed.",
        eventStream: "{\"event\":\"done\"}\n",
        sessionId: "session_outage",
      };
    } catch (error) {
      this.aborted = signal.aborted;
      throw error;
    }
  }

  waitUntilStarted(): Promise<void> {
    return this.started;
  }

  complete(): void {
    this.completeResolve();
  }
}

class CountingProvider implements ProviderAdapter {
  readonly id = "github";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "repository-resolution",
    "checkout-materialization",
    "duplicate-search",
    "issue-operations",
    "change-publication",
    "reference-status",
    "authentication-probe",
  ]);
  duplicateSearches = 0;
  writes = 0;

  async probeAuthentication() {
    return { authenticated: true, detail: "test" };
  }

  async resolveRepository(_binding: unknown, repository: { slug: string }) {
    return {
      slug: repository.slug,
      cloneUrl: "https://example.invalid/repo.git",
      webUrl: "https://example.invalid/repo",
      defaultBranch: "main",
    };
  }

  async materializeCheckout(
    _repository: unknown,
    destination: string,
  ) {
    return destination;
  }

  async searchDuplicates() {
    this.duplicateSearches += 1;
    return { outcome: "none" as const };
  }

  async findOperationReference() {
    return undefined;
  }

  async getReferenceStatus(reference: never) {
    return reference;
  }

  async createIssue(): Promise<never> {
    this.writes += 1;
    throw new Error("Dry-run must not create an issue.");
  }

  async publishChange(): Promise<never> {
    this.writes += 1;
    throw new Error("Dry-run must not publish a change.");
  }

  async auditWrites() {
    return {
      passed: true,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

function outageIncident(): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_outage",
    organizationId: "org_outage",
    correlationId: "cor_outage",
    traceId: "trace_outage",
    fingerprint: "outage-fingerprint",
    state: "active",
    status: "investigating",
    severity: "error",
    title: "Broker outage",
    error: {
      organizationId: "org_outage",
      source: "flat-file",
      service: "outage",
      environment: "production",
      severity: "error",
      message: "Broker outage",
      occurredAt,
      repository: { slug: "acme/outage", defaultBranch: "main" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for outage worker state.");
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
  }
}
