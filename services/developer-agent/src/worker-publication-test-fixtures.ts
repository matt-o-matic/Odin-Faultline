import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RepositoryPolicySchema,
  type ApprovalRecord,
  type ApprovalType,
  type EngineAdapter,
  type Incident,
  type InvestigationJob,
  type ProviderAdapter,
  type ProviderAdapterId,
  type ProviderCapability,
  type ProviderObjectReference,
  type ProviderWriteAudit,
  type RepositoryPolicy,
} from "@faultline/contracts";
import { runCommand } from "./process.js";

export const temporaryDirectories: string[] = [];
export const WORKER_COMPLETION_TIMEOUT_MS = 45_000;
export const TEST_LEASE_EXPIRES_AT = "2099-01-01T00:00:00.000Z";

export class CommittingEngine implements EngineAdapter {
  readonly id = "test-engine";
  readonly classification = { nanoClass: true, miniClass: true };
  accountReport() {
    return {
      adapterId: this.id,
      adapterLabel: "Test",
      supportsLimitReporting: false,
      accounts: [],
      observedAt: new Date().toISOString(),
    };
  }
  async refreshAccounts() { return this.accountReport(); }
  async classify(): Promise<any> {
    throw new Error("Classification is outside this flow.");
  }
  async run(request: Parameters<EngineAdapter["run"]>[0]) {
    await writeFile(
      join(request.workingDirectory, "engine-committed.txt"),
      "committed by engine\n",
    );
    await runCommand("git", ["add", "engine-committed.txt"], {
      cwd: request.workingDirectory,
    });
    await runCommand("git", ["commit", "-m", "engine local commit"], {
      cwd: request.workingDirectory,
    });
    await writeFile(
      join(request.workingDirectory, "engine-dirty.txt"),
      "left dirty by engine\n",
    );
    return {
      finalResponse: "The root cause was fixed.",
      eventStream: '{"event":"done"}\n',
      sessionId: "session_publish",
    };
  }
}

export class NoChangeEngine extends CommittingEngine {
  runs = 0;
  override async run() {
    this.runs += 1;
    return {
      finalResponse: "The previously verified fix remains present.",
      eventStream: '{"event":"done"}\n',
      sessionId: "session_resume",
    };
  }
}

export class PublicationProvider implements ProviderAdapter {
  readonly id: ProviderAdapterId = "github";
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "repository-resolution",
    "checkout-materialization",
    "duplicate-search",
    "issue-operations",
    "change-publication",
    "reference-status",
    "authentication-probe",
  ]);
  issueCreates = 0;
  publications = 0;
  body = "";
  title = "";
  auditInputs: Array<Parameters<ProviderAdapter["auditWrites"]>[0]> = [];
  async probeAuthentication() {
    return { authenticated: true, detail: "test" };
  }
  async resolveRepository(_binding: any, repository: any) {
    return {
      slug: repository.slug,
      cloneUrl: "https://example.invalid/repo.git",
      webUrl: "https://example.invalid/repo",
      defaultBranch: "main",
    };
  }
  async materializeCheckout(_repository: any, destination: string) {
    return destination;
  }
  async searchDuplicates() { return { outcome: "none" as const }; }
  async findOperationReference(
    _incident: Incident,
    _binding: Parameters<ProviderAdapter["findOperationReference"]>[1],
    _operationKey: string,
    _kind: "issue" | "change-request",
  ): Promise<ProviderObjectReference | undefined> {
    return undefined;
  }
  async getReferenceStatus(reference: ProviderObjectReference) {
    return reference;
  }
  async createIssue(incident: Incident): Promise<ProviderObjectReference> {
    this.issueCreates += 1;
    return {
      organizationId: incident.organizationId,
      adapterId: "github",
      kind: "issue",
      externalId: "42",
      url: "https://github.com/acme/api/issues/42",
      status: "OPEN",
    };
  }
  async publishChange(
    input: Parameters<ProviderAdapter["publishChange"]>[0],
  ): Promise<ProviderObjectReference> {
    this.publications += 1;
    this.body = input.body;
    this.title = input.title;
    return {
      organizationId: input.incident.organizationId,
      adapterId: "github",
      kind: "pull-request",
      externalId: "77",
      url: "https://github.com/acme/api/pull/77",
      status: "OPEN",
    };
  }
  async auditWrites(
    input: Parameters<ProviderAdapter["auditWrites"]>[0],
  ): Promise<ProviderWriteAudit> {
    this.auditInputs.push(input);
    return {
      passed: true,
      remoteHead: input.expectedRemoteHead,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

export class FailingAuditProvider extends PublicationProvider {
  override async auditWrites(
    input: Parameters<ProviderAdapter["auditWrites"]>[0],
  ): Promise<ProviderWriteAudit> {
    this.auditInputs.push(input);
    return {
      passed: false,
      unexplainedCommits: ["badc0ffee"],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

export class CancellationRaceProvider extends PublicationProvider {
  remoteReference?: ProviderObjectReference;
  reconciledOperation = false;
  auditedRecordedReference = false;
  private readonly publicationStartedResolve: () => void;
  readonly publicationStarted: Promise<void>;

  constructor() {
    super();
    let resolveStarted!: () => void;
    this.publicationStarted = new Promise<void>((resolveStartedPromise) => {
      resolveStarted = resolveStartedPromise;
    });
    this.publicationStartedResolve = resolveStarted;
  }

  override async findOperationReference(
    _incident: Incident,
    _binding: Parameters<ProviderAdapter["findOperationReference"]>[1],
    _operationKey: string,
    kind: "issue" | "change-request",
  ): Promise<ProviderObjectReference | undefined> {
    if (kind !== "change-request" || !this.remoteReference) {
      return undefined;
    }
    this.reconciledOperation = true;
    return this.remoteReference;
  }

  override async publishChange(
    input: Parameters<ProviderAdapter["publishChange"]>[0],
  ): Promise<ProviderObjectReference> {
    this.publications += 1;
    this.remoteReference = {
      organizationId: input.incident.organizationId,
      adapterId: "github",
      kind: "pull-request",
      externalId: "cancelled-publication-77",
      url: "https://github.com/acme/api/pull/77",
      status: "OPEN",
    };
    this.publicationStartedResolve();
    return new Promise<ProviderObjectReference>((_resolve, reject) => {
      const abort = () => reject(
        input.signal?.reason
          ?? new Error("Publication cancelled after remote creation."),
      );
      if (input.signal?.aborted) {
        abort();
        return;
      }
      input.signal?.addEventListener("abort", abort, { once: true });
    });
  }

  override async auditWrites(
    input: Parameters<ProviderAdapter["auditWrites"]>[0],
  ): Promise<ProviderWriteAudit> {
    this.auditInputs.push(input);
    if (this.remoteReference) {
      this.auditedRecordedReference = input.recordedReferences.some(
        (reference) =>
          reference.externalId === this.remoteReference?.externalId,
      );
    }
    return {
      passed: true,
      remoteHead: input.expectedRemoteHead,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

export class MissingPublicationBranchProvider extends PublicationProvider {
  override async auditWrites(
    input: Parameters<ProviderAdapter["auditWrites"]>[0],
  ): Promise<ProviderWriteAudit> {
    this.auditInputs.push(input);
    if (this.auditInputs.length <= 3) {
      return {
        passed: false,
        unexplainedCommits: ["missing-remote-head"],
        unexplainedReferences: [],
        checkedAt: new Date().toISOString(),
      };
    }
    return {
      passed: true,
      remoteHead: input.expectedRemoteHead,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }
}

export async function repositoryFixture(): Promise<{
  checkout: string;
  worktrees: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-worker-publish-"));
  temporaryDirectories.push(root);
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  await runCommand("git", ["init", "--bare", origin]);
  await runCommand("git", ["clone", origin, checkout]);
  await runCommand("git", ["config", "user.email", "engine@example.invalid"], {
    cwd: checkout,
  });
  await runCommand("git", ["config", "user.name", "Engine"], {
    cwd: checkout,
  });
  await writeFile(join(checkout, "README.md"), "before\n");
  await runCommand("git", ["add", "README.md"], { cwd: checkout });
  await runCommand("git", ["commit", "-m", "initial"], { cwd: checkout });
  await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
  await runCommand("git", ["push", "-u", "origin", "main"], { cwd: checkout });
  return { checkout, worktrees: join(root, "worktrees") };
}

export function livePolicy(checkout: string): RepositoryPolicy {
  return RepositoryPolicySchema.parse({
    slug: "acme/api",
    defaultBranch: "main",
    localPath: checkout,
    scm: { adapterId: "github" },
    tracker: { adapterId: "github" },
    publication: {
      mode: "live",
      issueApprovalRequired: true,
      changeRequestApprovalRequired: true,
    },
    verification: {
      fullSuite: [[
        process.execPath,
        "-e",
        "require('node:fs').accessSync('engine-committed.txt'); require('node:fs').accessSync('engine-dirty.txt'); console.log('verified')",
      ]],
    },
  });
}

export function approved(
  job: InvestigationJob & { incident: Incident },
  type: ApprovalType,
): ApprovalRecord {
  return {
    id: `apr_${type}`,
    organizationId: job.organizationId,
    jobId: job.id,
    incidentId: job.incidentId,
    repositorySlug: "acme/api",
    type,
      status: "approved",
      requestedBy: "agt_developer",
      requestedAt: "2026-07-24T12:00:00.000Z",
      summary: `Approve ${type}`,
      decidedBy: "oidc:user",
    decidedAt: "2026-07-24T12:00:01.000Z",
  };
}

export function issueReference(incident: Incident): ProviderObjectReference {
  return {
    organizationId: incident.organizationId,
    adapterId: "github",
    kind: "issue",
    externalId: "42",
    url: "https://github.com/acme/api/issues/42",
    status: "OPEN",
  };
}

export function priorManifest() {
  return {
    capturedAt: "2026-07-24T12:02:00.000Z",
    files: [
      { path: "engine-committed.txt", state: "added" as const },
      { path: "engine-dirty.txt", state: "untracked" as const },
    ],
    preexistingFiles: [],
    diffSummary: "2 files changed",
  };
}

export function priorVerification() {
  const command = [process.execPath, "-e", "process.exit(0)"];
  return {
    tier: "full-suite" as const,
    commands: [command],
    commandResults: [{
      command,
      startedAt: "2026-07-24T12:03:00.000Z",
      completedAt: "2026-07-24T12:03:01.000Z",
      passed: true,
      stdout: "",
      stderr: "",
    }],
    startedAt: "2026-07-24T12:03:00.000Z",
    completedAt: "2026-07-24T12:03:01.000Z",
    passed: true,
    summary: "full-suite verification passed",
  };
}

export function claimedJob(
  incident: Incident,
): InvestigationJob & { incident: Incident } {
  return {
    id: "job_publish",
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
}

export function testIncident(): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_publish",
    organizationId: "org_test",
    correlationId: "cor_publish",
    traceId: "trace_publish",
    fingerprint: "fingerprint-publish",
    state: "active",
    status: "investigating",
    severity: "error",
    title: "Checkout failure",
    error: {
      organizationId: "org_test",
      source: "flat-file",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: "Checkout failure",
      occurredAt,
      repository: { slug: "acme/api", defaultBranch: "main" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}

export async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + WORKER_COMPLETION_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for worker completion.");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
