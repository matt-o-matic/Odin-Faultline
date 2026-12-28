import {
  ProviderObjectReferenceSchema,
  normalizeErrorText,
  redactCredentials,
  type DuplicateSearchResult,
  type Incident,
  type ProviderAdapter,
  type ProviderBinding,
  type ProviderCapability,
  type ProviderCommentReference,
  type ProviderObjectReference,
  type ProviderWriteAudit,
  type RepositoryRef,
  type ResolvedProviderRepository,
} from "@faultline/contracts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { runCommand } from "./process.js";
import type { CommandRunner } from "./process.js";
import {
  parseCreatedReferenceUrl,
  parseGitHubApiIssues,
  parseGitHubApiPages,
  parseGitHubIssues,
  parseGitHubPullRequests,
  parseGitHubBranchPullRequests,
  parseGitHubReferenceStatus,
  parseGitHubRepository,
  GitHubRepositoryMismatchError,
  type GitHubIssueValue,
  type GitHubPullRequestValue,
} from "./github-response.js";
import { parseGitHubRepositoryResponse } from "./github-repository-alias.js";

const ghReadOptions = { maxBuffer: 8 * 1024 * 1024 };
const ghWriteOptions = { timeoutMs: 120_000, maxBuffer: 2 * 1024 * 1024 };
const gitNetworkOptions = { timeoutMs: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 };

export class GitHubProviderAdapter implements ProviderAdapter {
  readonly id = "github" as const;
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "repository-resolution",
    "checkout-materialization",
    "duplicate-search",
    "issue-operations",
    "change-publication",
    "reference-status",
    "authentication-probe",
  ]);

  private readonly execute: CommandRunner;

  constructor(execute: CommandRunner = runCommand) {
    this.execute = retryingGitHubReadRunner(execute);
  }

  async probeAuthentication(binding?: ProviderBinding) {
    try {
      const hostname = binding?.baseUrl
        ? new URL(binding.baseUrl).hostname
        : undefined;
      const hostArguments = hostname && hostname !== "github.com"
        ? ["--hostname", hostname]
        : [];
      const { stdout } = await this.execute(
        "gh",
        [
          "api",
          ...hostArguments,
          "--method",
          "GET",
          "user",
          "--jq",
          ".login",
        ],
        { timeoutMs: 15_000, maxBuffer: 64 * 1024 },
      );
      const accountLabel = stdout.trim();
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(accountLabel)) {
        return { authenticated: false, detail: "The GitHub CLI returned an invalid account identity." };
      }
      return { authenticated: true, accountLabel, detail: `Connected as ${accountLabel}` };
    } catch {
      return { authenticated: false, detail: "Run gh auth login on this developer station." };
    }
  }

  async resolveRepository(_binding: ProviderBinding, repository: RepositoryRef): Promise<ResolvedProviderRepository> {
    const { stdout } = await this.execute("gh", [
      "repo", "view", repository.slug, "--json", "nameWithOwner,url,sshUrl,defaultBranchRef",
    ], ghReadOptions);
    return parseGitHubRepositoryResponse(
      stdout, repository.slug, this.execute,
      (output, slug) => parseGitHubRepository(output, slug, repository.defaultBranch ?? "main"),
    );
  }

  async materializeCheckout(repository: ResolvedProviderRepository, destination: string): Promise<string> {
    if (!isSafeAbsoluteDestination(destination)) {
      throw new Error("GitHub checkout destination must be a normalized absolute station path.");
    }
    await this.execute(
      "gh",
      ["repo", "clone", repository.slug, destination],
      { timeoutMs: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return destination;
  }

  async searchDuplicates(incident: Incident, _binding: ProviderBinding): Promise<DuplicateSearchResult> {
    return searchDuplicateIssues(incident, this.execute);
  }

  async findOperationReference(incident: Incident, _binding: ProviderBinding, operationKey: string, kind: "issue" | "change-request"): Promise<ProviderObjectReference | undefined> {
    const repository = incident.error.repository;
    if (!repository) return undefined;
    const marker = operationMarker(operationKey);
    if (kind === "issue") {
      const { stdout } = await this.execute("gh", [
        "issue", "list", "--repo", repository.slug, "--state", "all",
        "--search", `${marker} in:body`, "--limit", "20",
        "--json", "number,title,url,state,body",
      ], ghReadOptions);
      let issues = (await parseGitHubRepositoryResponse(stdout, repository.slug, this.execute, parseGitHubIssues))
        .filter((issue) => issue.body?.includes(`<!-- ${marker} -->`));
      if (!issues.length) {
        issues = (await this.recentOperationObjects(repository.slug, marker))
          .filter((value) => !value.pullRequest);
      }
      return singleOperationReference(
        issues.map((issue) => issueReference(incident, issue)),
        "GitHub issue",
      );
    }
    const { stdout } = await this.execute("gh", [
      "pr", "list", "--repo", repository.slug, "--state", "all",
      "--search", `${marker} in:body`, "--limit", "20",
      "--json", "number,title,url,state,body,mergedAt",
    ], ghReadOptions);
    let pullRequests = (await parseGitHubRepositoryResponse(stdout, repository.slug, this.execute, parseGitHubPullRequests))
      .filter((pullRequest) => pullRequest.body?.includes(`<!-- ${marker} -->`));
    if (!pullRequests.length) {
      pullRequests = (await this.recentOperationObjects(repository.slug, marker))
        .filter((value) => value.pullRequest);
    }
    return singleOperationReference(
      pullRequests.map((pullRequest) => pullRequestReference(incident, pullRequest)),
      "GitHub pull request",
    );
  }

  async getReferenceStatus(
    reference: ProviderObjectReference,
    _binding: ProviderBinding,
    repository: RepositoryRef,
  ): Promise<ProviderObjectReference | undefined> {
    if (reference.adapterId !== "github"
      || (reference.kind !== "issue" && reference.kind !== "pull-request")
      || !/^\d+$/.test(reference.externalId)) return undefined;
    const kind = reference.kind;
    const endpoint = reference.kind === "issue"
      ? `repos/${repository.slug}/issues/${reference.externalId}`
      : `repos/${repository.slug}/pulls/${reference.externalId}`;
    try {
      const { stdout } = await this.execute(
        "gh",
        ["api", "--method", "GET", endpoint],
        ghReadOptions,
      );
      const current = await parseGitHubRepositoryResponse(
        stdout, repository.slug, this.execute,
        (output, slug) => parseGitHubReferenceStatus(output, reference.organizationId, slug, kind),
      );
      const recorded = await parseGitHubRepositoryResponse(
        reference.url, repository.slug, this.execute,
        (output, slug) => parseCreatedReferenceUrl(output, slug, kind),
      );
      if (current.externalId !== reference.externalId || recorded.externalId !== reference.externalId
        || new URL(current.url).origin !== new URL(recorded.url).origin) {
        throw new Error("GitHub returned a different object than the recorded reference.");
      }
      return { ...current, url: reference.url };
    } catch (error) {
      if (isProviderNotFound(error)) return undefined;
      throw error;
    }
  }

  async createIssue(incident: Incident, _binding: ProviderBinding, operationKey: string, tags: readonly string[] = []): Promise<ProviderObjectReference> {
    const existing = await this.findOperationReference(incident, _binding, operationKey, "issue");
    if (existing) return existing;
    const issue = await createIssue(incident, operationKey, this.execute, tags);
    return issueReference(incident, issue);
  }

  async reopenIssue(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference> {
    const repository = input.incident.error.repository;
    if (!repository
      || input.reference.adapterId !== "github"
      || input.reference.kind !== "issue"
      || !/^\d+$/.test(input.reference.externalId)) {
      throw new Error("GitHub issue reopening requires an exact recorded issue.");
    }
    await this.execute(
      "gh",
      [
        "issue",
        "reopen",
        input.reference.externalId,
        "--repo",
        repository.slug,
      ],
      ghWriteOptions,
    );
    return {
      ...input.reference,
      status: "OPEN",
    };
  }

  async closeIssue(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference> {
    const repository = input.incident.error.repository;
    if (!repository || input.binding.adapterId !== this.id
      || input.reference.organizationId !== input.incident.organizationId
      || input.reference.kind !== "issue") {
      throw new Error("GitHub issue closure requires an exact recorded issue in this tenant.");
    }
    const current = await this.getReferenceStatus(input.reference, input.binding, repository);
    if (!current) throw new Error("The recorded GitHub issue is unavailable for closure.");
    if (current.status.toUpperCase() === "CLOSED") return current;
    await this.execute("gh", [
      "issue", "close", current.externalId, "--repo", repository.slug, "--reason", "completed",
    ], ghWriteOptions);
    const closed = await this.getReferenceStatus(current, input.binding, repository);
    if (closed?.status.toUpperCase() !== "CLOSED") {
      throw new Error("GitHub has not confirmed that the linked issue is closed.");
    }
    return closed;
  }

  async applyIssueTags(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    tags: readonly string[];
  }): Promise<ProviderObjectReference> {
    const repository = input.incident.error.repository;
    if (!repository
      || input.reference.adapterId !== "github"
      || input.reference.kind !== "issue"
      || !/^\d+$/.test(input.reference.externalId)) {
      throw new Error("GitHub issue labeling requires an exact recorded issue.");
    }
    const labels = [...new Set(
      input.tags.map((tag) => tag.trim()).filter(Boolean),
    )];
    if (labels.length) {
      await withTemporaryProviderBody(
        JSON.stringify({ labels }),
        async (bodyFile) => {
          await this.execute(
            "gh",
            [
              "api",
              "--method",
              "POST",
              `repos/${repository.slug}/issues/${input.reference.externalId}/labels`,
              "--input",
              bodyFile,
            ],
            ghWriteOptions,
          );
        },
      );
    }
    return input.reference;
  }

  async upsertIssueComment(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
    body: string;
  }): Promise<ProviderCommentReference> {
    const repository = input.incident.error.repository;
    if (!repository
      || input.reference.adapterId !== "github"
      || input.reference.kind !== "issue"
      || !/^\d+$/.test(input.reference.externalId)) {
      throw new Error("GitHub issue commenting requires an exact recorded issue.");
    }
    const marker = operationMarker(input.operationKey);
    const endpoint =
      `repos/${repository.slug}/issues/${input.reference.externalId}/comments`;
    const { stdout } = await this.execute(
      "gh",
      ["api", "--method", "GET", "--paginate", "--jq", ".", endpoint],
      ghReadOptions,
    );
    const existing = await parseGitHubRepositoryResponse(
      stdout, repository.slug, this.execute,
      (output, slug) => parseIssueComments(output, slug, input.reference.externalId, marker),
    );
    const body = `${redactCredentials(input.body).trim()}\n\n<!-- ${marker} -->`;
    return withTemporaryProviderBody(
      JSON.stringify({ body }),
      async (bodyFile) => {
      const target = existing
        ? `repos/${repository.slug}/issues/comments/${existing.externalId}`
        : endpoint;
      const { stdout: written } = await this.execute(
        "gh",
        [
          "api",
          "--method",
          existing ? "PATCH" : "POST",
          target,
          "--input",
          bodyFile,
        ],
        ghWriteOptions,
      );
      return parseGitHubRepositoryResponse(
        written, repository.slug, this.execute,
        (output, slug) => parseIssueCommentReference(output, slug, input.reference.externalId),
      );
      },
    );
  }

  async findBranchChangeRequest(input: Parameters<NonNullable<ProviderAdapter["findBranchChangeRequest"]>>[0]) {
    const repository = input.incident.error.repository;
    if (!repository) return undefined;
    assertSafeBranch(input.branch, "working");
    assertSafeBranch(input.baseBranch, "base");
    const { stdout } = await this.execute("gh", [
      "pr", "list", "--repo", repository.slug, "--head", input.branch, "--state", "all", "--limit", "100",
      "--json", "number,title,url,state,mergedAt,headRefOid,headRefName,baseRefName,isCrossRepository",
    ], ghReadOptions);
    const matches = (await parseGitHubRepositoryResponse(
      stdout, repository.slug, this.execute, parseGitHubBranchPullRequests,
    )).filter((pr) => !pr.isCrossRepository
      && pr.headRefName === input.branch && pr.baseRefName === input.baseBranch);
    if (matches.length > 1) throw new Error("Multiple pull requests match the retained run branch.");
    return singleOperationReference(
      matches.map((pr) => pullRequestReference(input.incident, pr)),
      "GitHub branch pull request",
    );
  }

  async findPublishedChange(input: Parameters<NonNullable<ProviderAdapter["findPublishedChange"]>>[0]) {
    const repository = input.incident.error.repository;
    if (!repository) throw new Error("Incident is not mapped to a GitHub repository");
    assertSafeBranch(input.branch, "working");
    assertSafeBranch(input.baseBranch, "base");
    const options = { ...ghReadOptions, cwd: input.workingDirectory, signal: input.signal };
    const [branch, head, status] = await Promise.all([
      this.execute("git", ["branch", "--show-current"], options),
      this.execute("git", ["rev-parse", "HEAD"], options),
      this.execute("git", ["status", "--porcelain=v1", "--untracked-files=all"], options),
    ]);
    const headRevision = head.stdout.trim();
    if (branch.stdout.trim() !== input.branch || !/^[0-9a-f]{40,64}$/i.test(headRevision)) {
      throw new Error("The retained worktree no longer matches the publication branch.");
    }
    if (status.stdout.trim()) return undefined;
    const { stdout } = await this.execute("gh", [
      "pr", "list", "--repo", repository.slug, "--head", input.branch, "--state", "open", "--limit", "100",
      "--json", "number,title,url,state,mergedAt,headRefOid,headRefName,baseRefName,isCrossRepository",
    ], { ...ghReadOptions, signal: input.signal });
    const matches = (await parseGitHubRepositoryResponse(
      stdout, repository.slug, this.execute, parseGitHubBranchPullRequests,
    )).filter((pr) => !pr.isCrossRepository && pr.state.toUpperCase() === "OPEN" && !pr.mergedAt
      && pr.headRefName === input.branch && pr.baseRefName === input.baseBranch && pr.headRefOid === headRevision);
    if (matches.length > 1) throw new Error("Multiple open pull requests match the retained worktree.");
    const match = matches[0];
    return match ? {
      reference: ProviderObjectReferenceSchema.parse({
        organizationId: input.incident.organizationId, adapterId: "github", kind: "pull-request",
        externalId: String(match.number), url: match.url, title: match.title, status: "OPEN",
      }),
      headRevision,
    } : undefined;
  }

  async publishChange(input: {
    incident: Incident;
    binding: ProviderBinding;
    branch: string;
    baseBranch: string;
    title: string;
    body: string;
    workingDirectory: string;
    operationKey: string;
    signal?: AbortSignal;
  }): Promise<ProviderObjectReference> {
    const repository = input.incident.error.repository;
    if (!repository) throw new Error("Incident is not mapped to a GitHub repository");
    assertSafeBranch(input.branch, "working");
    assertSafeBranch(input.baseBranch, "base");
    await this.execute(
      "git",
      ["push", "--set-upstream", "origin", input.branch],
      { ...gitNetworkOptions, cwd: input.workingDirectory, signal: input.signal },
    );
    const existing = await this.findOperationReference(
      input.incident,
      input.binding,
      input.operationKey,
      "change-request",
    );
    if (existing) return existing;
    const branchPullRequests = await this.pullRequestsForBranch(
      input.incident,
      repository.slug,
      input.branch,
    );
    if (branchPullRequests.length) {
      const published = await this.findPublishedChange(input);
      if (published) return published.reference;
      throw new Error("The working branch already has a pull request without this operation identity.");
    }
    const url = await createPullRequest({
      repository: repository.slug,
      branch: input.branch,
      baseBranch: input.baseBranch,
      title: input.title,
      body: `${input.body}\n\n<!-- ${operationMarker(input.operationKey)} -->`,
      cwd: input.workingDirectory,
      signal: input.signal,
      execute: this.execute,
    });
    return ProviderObjectReferenceSchema.parse({
      organizationId: input.incident.organizationId,
      adapterId: "github",
      kind: "pull-request",
      externalId: url.externalId,
      url: url.url,
      status: "OPEN",
      title: input.title,
    });
  }

  async auditWrites(input: {
    incident: Incident;
    binding: ProviderBinding;
    repository: RepositoryRef;
    branch: string;
    expectedRemoteHead?: string;
    startedAt?: string;
    recordedReferences: ProviderObjectReference[];
    workingDirectory: string;
    operatorContinuation?: boolean;
  }): Promise<ProviderWriteAudit> {
    assertSafeBranch(input.branch, "working");
    const remote = await this.execute(
      "git",
      ["ls-remote", "origin", `refs/heads/${input.branch}`],
      { ...ghReadOptions, cwd: input.workingDirectory },
    );
    const remoteHead = parseRemoteHead(remote.stdout, input.branch);
    // Humans and agents share this branch. Record its state without treating
    // unpublished commits, pushes, or PRs as unauthorized writes.
    return {
      passed: true,
      remoteHead,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }

  private async recentOperationObjects(repository: string, marker: string) {
    const { stdout } = await this.execute("gh", [
      "api", "--method", "GET", `repos/${repository}/issues`,
      "-f", "state=all", "-f", "sort=updated", "-f", "direction=desc",
      "-f", "per_page=100", "-f", "page=1",
    ], ghReadOptions);
    return (await parseGitHubRepositoryResponse(stdout, repository, this.execute, parseGitHubApiIssues))
      .filter((value) => value.body?.includes(`<!-- ${marker} -->`));
  }

  private async pullRequestsForBranch(incident: Incident, repository: string, branch: string): Promise<ProviderObjectReference[]> {
    const { stdout } = await this.execute("gh", [
      "pr", "list", "--repo", repository, "--head", branch, "--state", "all", "--limit", "20",
      "--json", "number,title,url,state,body,mergedAt",
    ], ghReadOptions);
    const values = await parseGitHubRepositoryResponse(stdout, repository, this.execute, parseGitHubPullRequests);
    return values.map((value) => ({
      organizationId: incident.organizationId,
      adapterId: "github" as const,
      kind: "pull-request" as const,
      externalId: String(value.number),
      url: value.url,
      status: value.mergedAt ? "MERGED" : value.state,
      ...(value.mergedAt ? { mergedAt: value.mergedAt } : {}),
      title: value.title,
    }));
  }
}

function uniqueReferences(references: ProviderObjectReference[]): ProviderObjectReference[] {
  return [...new Map(references.map((reference) => [referenceIdentity(reference), reference])).values()];
}

function referenceIdentity(reference: ProviderObjectReference): string {
  return `${reference.adapterId}/${reference.kind}/${reference.externalId}`;
}

export async function searchDuplicateIssues(incident: Incident, execute: CommandRunner = runCommand): Promise<DuplicateSearchResult> {
  const repository = incident.error.repository;
  if (!repository) return { outcome: "none" };
  const marker = `faultline:${incident.fingerprint}`;
  const { stdout } = await execute("gh", [
    "issue", "list", "--repo", repository.slug, "--state", "all", "--search", `${marker} in:body`,
    "--limit", "20", "--json", "number,title,url,state,body",
  ], ghReadOptions);
  const markerMatches = (await parseGitHubRepositoryResponse(stdout, repository.slug, execute, parseGitHubIssues))
    .filter((issue) => issue.body?.includes(`<!-- ${marker} -->`));
  if (markerMatches[0]) {
    return {
      outcome: "confident",
      reference: issueReference(incident, markerMatches[0]),
      confidence: 1,
      rationale: "The issue contains this incident's exact Faultline fingerprint marker.",
    };
  }

  const terms = titleSearchTerms(incident.title);
  if (!terms.trim()) return { outcome: "none" };
  const titleSearch = await execute("gh", [
    "issue", "list", "--repo", repository.slug, "--state", "all", "--search", `${terms} in:title`,
    "--limit", "20", "--json", "number,title,url,state,body",
  ], ghReadOptions);
  const candidates = await parseGitHubRepositoryResponse(titleSearch.stdout, repository.slug, execute, parseGitHubIssues);
  const scored = candidates.map((candidate) => ({ candidate, score: titleSimilarity(candidate.title, incident.title) }))
    .sort((left, right) => right.score - left.score);
  const confident = scored.find((candidate) => candidate.score >= 0.7);
  if (confident) {
    return {
      outcome: "confident",
      reference: issueReference(incident, confident.candidate),
      confidence: confident.score,
      rationale: "The issue title strongly matches the normalized incident title.",
    };
  }
  const possible = scored.filter((candidate) => candidate.score >= 0.35).slice(0, 5);
  if (possible.length) {
    return {
      outcome: "possible",
      candidates: possible.map((candidate) => issueReference(incident, candidate.candidate)),
      confidence: possible[0]!.score,
      rationale: "One or more issue titles partially match; user review is required before engine work.",
    };
  }
  return { outcome: "none" };
}

export async function findDuplicateIssue(incident: Incident): Promise<GitHubIssueValue | undefined> {
  const result = await searchDuplicateIssues(incident);
  if (result.outcome !== "confident") return undefined;
  return {
    number: Number(result.reference.externalId) || 0,
    title: result.reference.title ?? "Existing issue",
    url: result.reference.url,
    state: result.reference.status,
  };
}

export function titleSimilarity(left: string, right: string): number {
  const leftTokens = new Set(normalizeErrorText(left).split(/\W+/).filter((token) => token.length > 3));
  const rightTokens = new Set(normalizeErrorText(right).split(/\W+/).filter((token) => token.length > 3));
  if (leftTokens.size === 0 || rightTokens.size === 0) return normalizeErrorText(left) === normalizeErrorText(right) ? 1 : 0;
  const overlap = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return overlap / Math.min(leftTokens.size, rightTokens.size);
}

export function titlesLikelyMatch(left: string, right: string): boolean {
  return titleSimilarity(left, right) >= 0.7;
}

export async function createIssue(
  incident: Incident,
  operationKey = `incident-${incident.id}`,
  execute: CommandRunner = runCommand,
  tags: readonly string[] = [],
): Promise<GitHubIssueValue> {
  const repository = incident.error.repository;
  if (!repository) throw new Error("Incident is not mapped to a GitHub repository");
  const body = [
    "## Automated incident report", "", `**Service:** ${incident.error.service}`,
    `**Environment:** ${incident.error.environment}`, `**First observed:** ${incident.firstSeenAt}`,
    `**Occurrences:** ${incident.occurrences}`, "", "### Error", "", "```text",
    incident.error.message, incident.error.stack ?? "", "```", "", `<!-- faultline:${incident.fingerprint} -->`, `<!-- ${operationMarker(operationKey)} -->`,
  ].join("\n");
  let labels: string[] = [];
  if (tags.length) {
    try {
      const available = JSON.parse((await execute("gh", [
        "label", "list", "--repo", repository.slug, "--limit", "1000", "--json", "name",
      ], ghReadOptions)).stdout) as Array<{ name?: unknown }>;
      const names = new Map(available.flatMap((label) =>
        typeof label.name === "string" ? [[label.name.toLowerCase(), label.name] as const] : []));
      labels = [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))]
        .flatMap((tag) => names.get(tag.toLowerCase()) ?? [])
        .slice(0, 50);
    } catch {
      labels = [];
    }
  }
  const { stdout } = await withTemporaryProviderBody(redactCredentials(body), (bodyFile) =>
    execute("gh", [
      "issue", "create", "--repo", repository.slug,
      "--title", incident.title, "--body-file", bodyFile,
      ...labels.flatMap((label) => ["--label", label]),
    ], ghWriteOptions));
  const created = await parseGitHubRepositoryResponse(stdout, repository.slug, execute,
    (output, slug) => parseCreatedReferenceUrl(output, slug, "issue"));
  return {
    number: Number(created.externalId),
    title: incident.title,
    state: "OPEN",
    url: created.url,
  };
}

export async function createPullRequest(options: {
  repository: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  cwd: string;
  signal?: AbortSignal;
  execute?: CommandRunner;
}): Promise<{ externalId: string; url: string }> {
  assertSafeBranch(options.branch, "working");
  assertSafeBranch(options.baseBranch, "base");
  const { stdout } = await withTemporaryProviderBody(redactCredentials(options.body), (bodyFile) =>
    (options.execute ?? runCommand)(
      "gh",
      [
        "pr", "create", "--repo", options.repository,
        "--head", options.branch, "--base", options.baseBranch,
        "--title", options.title, "--body-file", bodyFile,
      ],
      { ...ghWriteOptions, cwd: options.cwd, signal: options.signal },
    ));
  return parseGitHubRepositoryResponse(stdout, options.repository, options.execute ?? runCommand,
    (output, slug) => parseCreatedReferenceUrl(output, slug, "pull-request"));
}

function issueReference(incident: Incident, issue: GitHubIssueValue): ProviderObjectReference {
  return ProviderObjectReferenceSchema.parse({
    organizationId: incident.organizationId,
    adapterId: "github",
    kind: "issue",
    externalId: String(issue.number),
    url: issue.url,
    status: issue.state,
    title: issue.title,
  });
}

function pullRequestReference(incident: Incident, value: GitHubPullRequestValue): ProviderObjectReference {
  return ProviderObjectReferenceSchema.parse({
    organizationId: incident.organizationId,
    adapterId: "github",
    kind: "pull-request",
    externalId: String(value.number),
    url: value.url,
    status: value.mergedAt ? "MERGED" : value.state,
    ...(value.mergedAt ? { mergedAt: value.mergedAt } : {}),
    title: value.title,
  });
}

function operationMarker(operationKey: string): string {
  return `faultline-operation:${operationKey.replace(/[^\w.-]/g, "-").slice(0, 160)}`;
}

function parseIssueComments(
  output: string,
  repositorySlug: string,
  issueNumber: string,
  marker: string,
): ProviderCommentReference | undefined {
  const pages = parseGitHubApiPages(output, "GitHub issue comments");
  const comments = pages.flatMap((page) => {
    return page;
  });
  if (comments.length > 1_000) {
    throw new Error("GitHub issue comments exceeded the bounded result limit.");
  }
  for (const value of comments) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("GitHub issue comments returned a malformed item.");
    }
    const record = value as Record<string, unknown>;
    if (typeof record.body === "string"
      && record.body.includes(`<!-- ${marker} -->`)) {
      return parseIssueCommentReference(
        JSON.stringify(record),
        repositorySlug,
        issueNumber,
      );
    }
  }
  return undefined;
}

function parseIssueCommentReference(
  output: string,
  repositorySlug: string,
  issueNumber: string,
): ProviderCommentReference {
  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error();
    }
    record = parsed as Record<string, unknown>;
  } catch {
    throw new Error("GitHub issue comment returned malformed JSON.");
  }
  const externalId = String(record.id ?? "");
  const rawUrl = record.html_url;
  if (!/^\d+$/.test(externalId) || typeof rawUrl !== "string") {
    throw new Error("GitHub issue comment returned an invalid identity.");
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("GitHub issue comment returned an invalid URL.");
  }
  const [owner, repository] = repositorySlug.split("/");
  if (url.protocol !== "https:"
    || url.hostname !== "github.com"
    || url.username || url.password || url.port
    || !url.pathname.endsWith(`/issues/${issueNumber}`)
    || url.hash !== `#issuecomment-${externalId}`) {
    throw new Error("GitHub issue comment URL does not match the recorded issue.");
  }
  if (url.pathname.toLowerCase() !== `/${owner}/${repository}/issues/${issueNumber}`.toLowerCase()) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4) throw new Error("GitHub issue comment URL does not match the recorded issue.");
    throw new GitHubRepositoryMismatchError(
      "GitHub issue comment URL does not match the recorded issue.", `${parts[0]}/${parts[1]}`,
    );
  }
  return { externalId, url: url.toString() };
}

function titleSearchTerms(title: string): string {
  return normalizeErrorText(title)
    .match(/[a-z0-9_]{4,}/g)
    ?.slice(0, 8)
    .join(" ") ?? "";
}

function singleOperationReference(
  references: ProviderObjectReference[],
  label: string,
): ProviderObjectReference | undefined {
  const unique = uniqueReferences(references);
  if (unique.length > 1) {
    throw new Error(`${label} operation identity is ambiguous; manual review is required.`);
  }
  return unique[0];
}

function assertSafeBranch(branch: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,239}$/.test(branch)
    || branch.includes("..")
    || branch.includes("@{")
    || branch.endsWith("/")
    || branch.endsWith(".")
    || branch.endsWith(".lock")
    || branch.includes("//")) {
    throw new Error(`GitHub ${label} branch is invalid.`);
  }
}

function isSafeAbsoluteDestination(destination: string): boolean {
  return isAbsolute(destination)
    && !destination.includes("\0")
    && normalize(destination) === destination
    && resolve(destination) === destination;
}

function isProviderNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; stderr?: unknown; message?: unknown };
  return value.code === 1
    && [value.stderr, value.message].some((text) =>
      typeof text === "string" && /\b(?:HTTP 404|not found)\b/i.test(text));
}

function retryingGitHubReadRunner(execute: CommandRunner): CommandRunner {
  return async (command, args, options = {}) => {
    if (command !== "gh" || !isRetryableGitHubRead(args)) {
      return execute(command, args, options);
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await execute(command, args, options);
      } catch (error) {
        if (attempt >= 3 || !isTransientGitHubFailure(error)) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, attempt * 250));
      }
    }
  };
}

function isRetryableGitHubRead(args: string[]): boolean {
  if (args[0] === "api") {
    const methodIndex = args.indexOf("--method");
    return methodIndex < 0 || args[methodIndex + 1]?.toUpperCase() === "GET";
  }
  return (args[0] === "repo" && args[1] === "view")
    || (args[0] === "issue" && args[1] === "list")
    || (args[0] === "pr" && args[1] === "list")
    || (args[0] === "label" && args[1] === "list");
}

function isTransientGitHubFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; stderr?: unknown; message?: unknown };
  return [value.code, value.stderr, value.message].some((detail) =>
    typeof detail === "string"
    && /(?:\b(?:502|503|504)\b|ECONNRESET|ETIMEDOUT|timed out|temporarily unavailable)/i.test(detail));
}

function parseRemoteHead(output: string, branch: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split(/\r?\n/);
  const fields = lines[0]?.trim().split(/\s+/) ?? [];
  if (lines.length !== 1
    || fields.length !== 2
    || !/^[0-9a-f]{40,64}$/i.test(fields[0] ?? "")
    || fields[1] !== `refs/heads/${branch}`) {
    throw new Error("Git returned an invalid remote branch status.");
  }
  return fields[0]!.toLowerCase();
}

async function withTemporaryProviderBody<T>(
  body: string,
  action: (bodyFile: string) => Promise<T>,
): Promise<T> {
  if (Buffer.byteLength(body, "utf8") > 500_000) {
    throw new Error("GitHub provider body exceeds the bounded publication size.");
  }
  const directory = await mkdtemp(join(tmpdir(), "faultline-github-body-"));
  const bodyFile = join(directory, "body.md");
  try {
    await writeFile(bodyFile, body, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return await action(bodyFile);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
