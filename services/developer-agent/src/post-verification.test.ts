import {
  RepositoryPolicySchema,
  type Incident,
  type InvestigationJob,
  type JobUpdate,
  type ProviderAdapter,
} from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import { InvestigationExecutionBudget } from "./execution-budget.js";
import { continueAfterVerification, type PostVerificationInput } from "./post-verification.js";
import { resumeRecordedPublication } from "./publication-recovery.js";
import { repositoryPolicyHash } from "./worker-helpers.js";
import type { PreparedWorktree } from "./worktree.js";

const NOW = "2026-08-14T02:21:33.000Z";

describe("post-verification recovery", () => {
  it.each(["failed", "unavailable"])("preserves the push error when the final audit is %s", async (auditResult) => {
    const fixture = publishedFixture();
    const { input, provider } = fixture;
    provider.findPublishedChange.mockResolvedValue(undefined);
    provider.publishChange.mockRejectedValue(new Error("git push failed: connection reset"));
    input.job = { ...input.job, manifest: input.manifest, verification: input.verification,
      publicationCommit: "b".repeat(40), publicationPolicyHash: repositoryPolicyHash(input.policy) };
    input.worktree.headRevision = "b".repeat(40);
    input.manifestSinceHead = { ...input.manifest, files: [] };
    input.awaitApproval = async () => true;
    let audits = 0;
    input.auditProviders = async () => {
      if (++audits === 1) return [{ passed: true, checkedAt: NOW, unexplainedCommits: [], unexplainedReferences: [] }];
      if (auditResult === "unavailable") throw new Error("audit unavailable");
      return [{ passed: false, checkedAt: NOW, unexplainedCommits: ["missing-remote-head"], unexplainedReferences: [] }];
    };
    await continueAfterVerification(input);
    expect(fixture.updates.at(-1)).toMatchObject({
      state: "failed", message: expect.stringContaining("git push failed: connection reset"),
      publicationCommit: "b".repeat(40), verification: { passed: true },
    });
  });

  it("reconciles the branch PR before requesting approval even when the baseline has changes", async () => {
    const fixture = publishedFixture();
    await continueAfterVerification(fixture.input);
    expect(fixture.input.awaitApproval).not.toHaveBeenCalled();
    expect(fixture.provider.publishChange).not.toHaveBeenCalled();
    expect(fixture.input.auditProviders).toHaveBeenCalledWith(expect.objectContaining({
      expectedRemoteHead: "b".repeat(40), recordedReferences: [fixture.reference],
    }));
    expect(fixture.updates.at(-1)).toMatchObject({
      state: "complete", pullRequestUrl: fixture.reference.url,
      providerReferences: [fixture.reference], publicationCommit: "b".repeat(40),
      verification: { passed: true },
    });
    expect(fixture.updates.some((update) => update.state === "awaiting-publication-approval" || update.state === "opening-pr")).toBe(false);
  });

  it("keeps approval for work that is not already in a matching open PR", async () => {
    const fixture = publishedFixture();
    fixture.provider.findPublishedChange.mockResolvedValue(undefined);
    await continueAfterVerification(fixture.input);
    expect(fixture.input.awaitApproval).toHaveBeenCalledOnce();
    expect(fixture.updates.at(-1)?.state).toBe("blocked");
    expect(fixture.provider.publishChange).not.toHaveBeenCalled();
  });

  it("does not bypass a failed provider audit when adopting an existing PR", async () => {
    const fixture = publishedFixture();
    fixture.input.auditProviders = async () => [{
      passed: false, checkedAt: NOW, unexplainedCommits: ["unexpected"], unexplainedReferences: [],
    }];
    await continueAfterVerification(fixture.input);
    expect(fixture.updates.at(-1)?.state).toBe("failed");
    expect(fixture.input.awaitApproval).not.toHaveBeenCalled();
    expect(fixture.provider.publishChange).not.toHaveBeenCalled();
  });

  it("keeps a failed branch lookup recoverable without requesting publication approval", async () => {
    const fixture = publishedFixture();
    fixture.provider.findPublishedChange.mockRejectedValue(new Error("GitHub unavailable"));
    await continueAfterVerification(fixture.input);
    expect(fixture.updates.at(-1)).toMatchObject({ state: "failed", failureCheckpoint: { stage: "provider-audit" } });
    expect(fixture.input.awaitApproval).not.toHaveBeenCalled();
    expect(fixture.provider.publishChange).not.toHaveBeenCalled();
  });

  it("keeps dry-run behavior without adopting a published change", async () => {
    const fixture = publishedFixture();
    fixture.input.liveWrites = false;
    await continueAfterVerification(fixture.input);
    expect(fixture.provider.findPublishedChange).not.toHaveBeenCalled();
    expect(fixture.input.awaitApproval).not.toHaveBeenCalled();
    expect(fixture.updates.at(-1)).toMatchObject({ state: "complete", message: expect.stringContaining("Dry-run") });
  });

  it("finds the branch PR when recovering a recorded publication with no saved reference", async () => {
    const fixture = publishedFixture();
    const { input, provider } = fixture;
    const job = { ...input.job, manifest: input.manifest, verification: input.verification,
      publicationCommit: "b".repeat(40), publicationPolicyHash: repositoryPolicyHash(input.policy), engineSummary: "Verified fix" };
    await resumeRecordedPublication({
      job, policy: input.policy, worktree: input.worktree, scm: provider as unknown as ProviderAdapter,
      signal: input.signal, update: async (update) => { fixture.updates.push(update); },
      awaitApproval: async () => { throw new Error("Must not request creation approval"); },
      auditProviders: input.auditProviders, assertPolicyCurrent: () => undefined,
    });
    expect(fixture.updates.at(-1)).toMatchObject({ state: "complete", pullRequestUrl: fixture.reference.url });
    expect(provider.publishChange).not.toHaveBeenCalled();
  });

  it("persists a recoverable provider-audit checkpoint when the audit command throws", async () => {
    const incident = {
      id: "inc_fixture",
      organizationId: "org_fixture",
      title: "Fixture failure",
      error: { repository: { slug: "acme/api" } },
    } as Incident;
    const job = {
      id: "job_fixture",
      organizationId: incident.organizationId,
      correlationId: "cor_fixture",
      traceId: "trace_fixture",
      incidentId: incident.id,
      state: "verifying",
      attempts: 1,
      createdAt: NOW,
      updatedAt: NOW,
      providerReferences: [],
      duplicateCandidates: [],
      incident,
    } as InvestigationJob & { incident: Incident };
    const policy = RepositoryPolicySchema.parse({
      slug: "acme/api",
      defaultBranch: "main",
      localPath: "/tmp/acme-api",
      scm: { adapterId: "github" },
      tracker: { adapterId: "github" },
      publication: { mode: "dry-run" },
      verification: { fullSuite: [["npm", "test"]] },
    });
    const worktree = {
      path: "/tmp/acme-api-worktree",
      branch: "faultline/job_fixture",
      baselineRevision: "a".repeat(40),
    } as PreparedWorktree;
    const manifest = {
      capturedAt: NOW,
      files: [{ path: "src/fix.ts", state: "modified" as const }],
      preexistingFiles: [],
      diffSummary: "1 file changed",
    };
    const verification = {
      tier: "full-suite" as const,
      commands: [["npm", "test"]],
      commandResults: [],
      startedAt: NOW,
      completedAt: NOW,
      passed: true,
      summary: "Verification passed.",
    };
    const updates: JobUpdate[] = [];
    const controller = new AbortController();

    await continueAfterVerification({
      job,
      policy,
      worktree,
      liveWrites: false,
      engineAuditStartedAt: NOW,
      engineId: "t3",
      engineSummary: "The patch is complete.",
      manifest,
      verification,
      budget: new InvestigationExecutionBudget(controller, 30),
      signal: controller.signal,
      getProvider: () => ({ id: "github" }) as ProviderAdapter,
      assertPolicyCurrent: () => undefined,
      auditProviders: async () => {
        throw new Error("gh api failed: unknown flag: --slurp");
      },
      update: async (_jobId, update) => { updates.push(update); },
      awaitApproval: async () => true,
    });

    expect(updates.at(-1)).toMatchObject({
      state: "failed",
      message: "gh api failed: unknown flag: --slurp",
      failureCheckpoint: {
        stage: "provider-audit",
        recoverableFrom: "provider-audit",
        detail: "gh api failed: unknown flag: --slurp",
      },
      verification: { passed: true },
    });
  });
});

function publishedFixture() {
  const reference = {
    organizationId: "org_fixture", adapterId: "github", kind: "pull-request", externalId: "50",
    url: "https://github.com/acme/api/pull/50", status: "OPEN",
  } as const;
  const provider = {
    findOperationReference: vi.fn().mockResolvedValue(undefined),
    findPublishedChange: vi.fn<NonNullable<ProviderAdapter["findPublishedChange"]>>().mockResolvedValue({ reference, headRevision: "b".repeat(40) }),
    publishChange: vi.fn(),
  };
  const updates: JobUpdate[] = [];
  const controller = new AbortController();
  const input: PostVerificationInput = {
    job: { id: "job_fixture", organizationId: "org_fixture", providerReferences: [], duplicateCandidates: [],
      correlationId: "cor_fixture", traceId: "trace_fixture", incidentId: "inc_fixture", state: "verifying",
      attempts: 1, createdAt: NOW, updatedAt: NOW,
      incident: { id: "inc_fixture", organizationId: "org_fixture", title: "Payroll fix", fingerprint: "payroll", occurrences: 1,
        correlationId: "cor_fixture", traceId: "trace_fixture", state: "active", status: "investigating", severity: "error",
        firstSeenAt: NOW, lastSeenAt: NOW, timeline: [],
        error: { repository: { slug: "acme/api" }, service: "payroll", environment: "test",
          organizationId: "org_fixture", source: "flat-file", severity: "error", message: "Payroll fix", occurredAt: NOW, attributes: {} } },
    },
    policy: RepositoryPolicySchema.parse({ slug: "acme/api", publication: { mode: "live", changeRequestApprovalRequired: true } }),
    worktree: { path: "/tmp/acme-api-worktree", branch: "faultline/payroll", baselineRevision: "a".repeat(40) } as PreparedWorktree,
    liveWrites: true, engineAuditStartedAt: NOW, engineId: "t3", engineSummary: "Verified fix",
    manifest: { capturedAt: NOW, files: [{ path: "src/fix.ts", state: "modified" }], preexistingFiles: [], diffSummary: "1 file changed" },
    verification: { tier: "full-suite", commands: [["npm", "test"]], commandResults: [], startedAt: NOW, completedAt: NOW, passed: true, summary: "Passed" },
    budget: new InvestigationExecutionBudget(controller, 30), signal: controller.signal,
    getProvider: () => provider as unknown as ProviderAdapter, assertPolicyCurrent: () => undefined,
    auditProviders: vi.fn(async () => [{ passed: true, checkedAt: NOW, remoteHead: "b".repeat(40), unexplainedCommits: [], unexplainedReferences: [] }]),
    update: async (_id, update) => { updates.push(update); }, awaitApproval: vi.fn(async () => false),
  };
  return { input, provider, reference, updates };
}
