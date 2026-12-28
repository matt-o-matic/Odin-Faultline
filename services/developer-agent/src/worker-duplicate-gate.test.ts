import { describe, expect, it } from "vitest";
import {
  RepositoryPolicySchema,
  type DuplicateSearchResult,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type JobUpdate,
  type ProviderAdapter,
  type ProviderCapability,
  type ProviderObjectReference,
  type ResolvedProviderRepository,
} from "@faultline/contracts";
import { DeveloperWorker } from "./worker.js";
import { duplicateGateUpdate } from "./duplicate-resolution.js";

describe("claim-time tracker duplicate gate", () => {
  it.each([
    ["confident", "duplicate"],
    ["possible", "possible-duplicate"],
  ] as const)(
    "stops a %s tracker match before worktree or engine spend",
    async (outcome, terminalState) => {
      const incident = testIncident();
      const job = claimedJob(incident);
      const reference = candidate();
      const provider = new DuplicateProvider(
        outcome === "confident"
          ? {
              outcome,
              reference,
              confidence: 0.99,
              rationale: "Exact Faultline fingerprint.",
            }
          : {
              outcome,
              candidates: [reference],
              confidence: 0.72,
              rationale: "Similar title and stack.",
            },
      );
      const engine = new CountingEngine();
      const updates: Array<JobUpdate & { claimAttempt: number }> = [];
      let claimAvailable = true;
      const worker = new DeveloperWorker(
        async (path, init) => {
          if (path === `/api/agent/jobs/${job.id}/claim`) {
            if (!claimAvailable) return new Response(null, { status: 204 });
            claimAvailable = false;
            return Response.json(job);
          }
          if (
            path === `/api/agent/jobs/${job.id}`
            && init?.method === "PATCH"
          ) {
            updates.push(JSON.parse(String(init.body)) as JobUpdate & {
              claimAttempt: number;
            });
            return Response.json({ ok: true });
          }
          return Response.json(
            { error: `Unexpected request ${path}` },
            { status: 404 },
          );
        },
        "dev_duplicate-gate",
        new Map([[
          "acme/payments",
          RepositoryPolicySchema.parse({
            slug: "acme/payments",
            localPath: process.cwd(),
            scm: { adapterId: "github" },
            tracker: { adapterId: "github" },
            publication: { mode: "dry-run" },
          }),
        ]]),
        engine,
        [provider],
        undefined,
        undefined,
        { jobUpdateIntervalMs: 0 },
      );

      expect(await worker.accept(job.id)).toBe(true);
      await waitUntil(() => worker.health().activeJobs.length === 0);

      expect(provider.searches).toBe(1);
      expect(engine.runs).toBe(0);
      expect(updates.map((update) => update.state)).toEqual([
        "checking-duplicates",
        terminalState,
      ]);
      expect(updates.every(
        (update) => update.claimAttempt === job.attempts,
      )).toBe(true);
      if (outcome === "possible") {
        expect(updates.at(-1)?.duplicateCandidates).toEqual([reference]);
      }
    },
  );

  it("stops producing possible-duplicate holds once semantic clustering is on", () => {
    const possible: DuplicateSearchResult = {
      outcome: "possible",
      candidates: [candidate()],
      confidence: 0.72,
      rationale: "Similar title and stack.",
    };
    expect(duplicateGateUpdate(possible, undefined, undefined, true, false))
      .toMatchObject({ state: "possible-duplicate" });
    expect(duplicateGateUpdate(possible, undefined, undefined, true, true))
      .toBeUndefined();
    // The exact-marker confident gate is untouched by the switch.
    const confidentOpen: DuplicateSearchResult = {
      outcome: "confident",
      reference: candidate(),
      confidence: 1,
      rationale: "Exact Faultline fingerprint.",
    };
    expect(duplicateGateUpdate(confidentOpen, undefined, undefined, true, true))
      .toMatchObject({ state: "duplicate" });
  });

  it("honors an operator's explicit investigate-anyway override", () => {
    const confident: DuplicateSearchResult = {
      outcome: "confident",
      reference: candidate(),
      confidence: 1,
      rationale: "Exact Faultline fingerprint.",
    };
    expect(duplicateGateUpdate(
      confident,
      {
        decision: "novel",
        actor: "oidc:test:operator",
        decidedAt: "2026-08-08T12:00:00.000Z",
      },
      undefined,
      true,
      true,
    )).toBeUndefined();
  });
});

class CountingEngine implements EngineAdapter {
  readonly id = "test-engine";
  readonly classification = { nanoClass: true, miniClass: true };
  runs = 0;

  accountReport() {
    return {
      adapterId: this.id,
      adapterLabel: "Test",
      supportsLimitReporting: false,
      accounts: [],
      observedAt: new Date().toISOString(),
    };
  }

  async refreshAccounts() {
    return this.accountReport();
  }

  async classify(): Promise<never> {
    throw new Error("Classification is outside the investigation worker.");
  }

  async run(): Promise<never> {
    this.runs += 1;
    throw new Error("The engine must not run for tracker duplicates.");
  }
}

class DuplicateProvider implements ProviderAdapter {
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
  searches = 0;

  constructor(private readonly result: DuplicateSearchResult) {}

  async probeAuthentication() {
    return { authenticated: true, detail: "Test provider." };
  }

  async resolveRepository(): Promise<ResolvedProviderRepository> {
    throw new Error("Repository resolution is outside this gate.");
  }

  async materializeCheckout(): Promise<string> {
    throw new Error("Checkout materialization is outside this gate.");
  }

  async searchDuplicates() {
    this.searches += 1;
    return this.result;
  }

  async findOperationReference() {
    return undefined;
  }

  async getReferenceStatus(reference: ProviderObjectReference) {
    return reference;
  }

  async createIssue(): Promise<never> {
    throw new Error("Issue creation must not run for tracker duplicates.");
  }

  async publishChange(): Promise<never> {
    throw new Error("Publication must not run for tracker duplicates.");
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

function claimedJob(
  incident: Incident,
): InvestigationJob & { incident: Incident } {
  return {
    id: "job_duplicate-gate",
    organizationId: incident.organizationId,
    correlationId: incident.correlationId,
    traceId: incident.traceId,
    incidentId: incident.id,
    state: "claimed",
    attempts: 3,
    createdAt: incident.firstSeenAt,
    updatedAt: incident.lastSeenAt,
    claimedBy: "dev_duplicate-gate",
    leasedAt: new Date().toISOString(),
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    providerReferences: [],
    duplicateCandidates: [],
    incident,
  };
}

function testIncident(): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_duplicate-gate",
    organizationId: "org_test",
    correlationId: "cor_duplicate-gate",
    traceId: "trace_duplicate-gate",
    fingerprint: "fingerprint-duplicate-gate",
    state: "active",
    status: "investigating",
    severity: "error",
    title: "Settlement timed out",
    error: {
      organizationId: "org_test",
      source: "app-insights",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "Settlement timed out",
      occurredAt,
      repository: { slug: "acme/payments" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}

function candidate(): ProviderObjectReference {
  return {
    organizationId: "org_test",
    adapterId: "github",
    kind: "issue",
    externalId: "42",
    url: "https://github.com/acme/payments/issues/42",
    status: "OPEN",
    title: "Settlement timed out",
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for duplicate gate.");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
