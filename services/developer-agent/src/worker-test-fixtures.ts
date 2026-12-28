import type { DuplicateSearchResult, Incident, ProviderAdapter, ProviderAdapterId, ProviderCapability } from "@faultline/contracts";

export class TestProvider implements ProviderAdapter {
  constructor(
    readonly id: ProviderAdapterId,
    private readonly duplicateResult: DuplicateSearchResult = {
      outcome: "none",
    },
  ) {}
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "repository-resolution", "checkout-materialization", "duplicate-search", "issue-operations", "change-publication", "reference-status", "authentication-probe",
  ]);
  duplicateSearches = 0;
  referenceLookups = 0;
  issueCreates = 0;
  publications = 0;
  async probeAuthentication() { return { authenticated: true, detail: "test" }; }
  async resolveRepository(_binding: any, repository: any) { return { slug: repository.slug, cloneUrl: "https://example.invalid/repo.git", webUrl: "https://example.invalid/repo", defaultBranch: "main" }; }
  async materializeCheckout(_repository: any, destination: string) { return destination; }
  async searchDuplicates() {
    this.duplicateSearches += 1;
    return this.duplicateResult;
  }
  async findOperationReference() {
    this.referenceLookups += 1;
    return undefined;
  }
  async getReferenceStatus(reference: any) { return reference; }
  async createIssue(): Promise<any> { this.issueCreates += 1; throw new Error("dry-run must not create an issue"); }
  async publishChange(): Promise<any> { this.publications += 1; throw new Error("dry-run must not publish"); }
  async auditWrites() { return { passed: true, unexplainedCommits: [], unexplainedReferences: [], checkedAt: new Date().toISOString() }; }
}

export function testIncident(): Incident {
  const occurredAt = "2026-07-22T12:00:00.000Z";
  return {
    id: "inc_dry_run",
    organizationId: "org_test",
    correlationId: "cor_test",
    traceId: "trace_test",
    fingerprint: "fingerprint-test",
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
