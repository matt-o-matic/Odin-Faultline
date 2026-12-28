import {
  normalizeErrorText,
  redactCredentials,
  type DuplicateSearchResult,
  type Incident,
  type ProviderAdapter,
  type ProviderBinding,
  type ProviderCapability,
  type ProviderObjectReference,
  type ProviderWriteAudit,
  type RepositoryRef,
  type ResolvedProviderRepository,
} from "@faultline/contracts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { titleSimilarity } from "./github.js";
import {
  jiraCreatedReference,
  documentText,
  jiraReference,
  parseJiraCreatedWorkItem,
  parseJiraWorkItems,
  validateJiraBinding,
  validateJiraReference,
  type JiraBindingIdentity,
  type JiraWorkItem,
} from "./jira-response.js";
import { runCommand, type CommandRunner } from "./process.js";

const jiraReadOptions = { maxBuffer: 8 * 1024 * 1024 };
const jiraWriteOptions = { timeoutMs: 120_000, maxBuffer: 2 * 1024 * 1024 };
type JiraCommandOptions = {
  timeoutMs?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
};
type JiraSiteCommand = (
  identity: JiraBindingIdentity,
  args: string[],
  options?: JiraCommandOptions,
) => Promise<{ stdout: string; stderr: string }>;

export class JiraTrackerAdapter implements ProviderAdapter {
  readonly id = "jira" as const;
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "duplicate-search",
    "issue-operations",
    "reference-status",
    "authentication-probe",
  ]);
  private siteOperationTail: Promise<void> = Promise.resolve();

  constructor(private readonly execute: CommandRunner = runCommand) {}

  async probeAuthentication() {
    try {
      const { stdout } = await this.execute(
        "acli",
        ["jira", "auth", "status"],
        { timeoutMs: 15_000, maxBuffer: 64 * 1024 },
      );
      const accountLabel = safeAuthenticationLabel(stdout);
      return {
        authenticated: true,
        accountLabel,
        detail: accountLabel,
      };
    } catch {
      return {
        authenticated: false,
        detail: "Install Atlassian CLI and run acli jira auth login on this station.",
      };
    }
  }

  async resolveRepository(
    _binding: ProviderBinding,
    _repository: RepositoryRef,
  ): Promise<ResolvedProviderRepository> {
    throw new Error("Jira is a tracker adapter and cannot resolve an SCM repository.");
  }

  async materializeCheckout(
    _repository: ResolvedProviderRepository,
    _destination: string,
  ): Promise<string> {
    throw new Error("Jira is a tracker adapter and cannot materialize a checkout.");
  }

  async searchDuplicates(
    incident: Incident,
    binding: ProviderBinding,
  ): Promise<DuplicateSearchResult> {
    const identity = validateJiraBinding(binding);
    const fingerprintMarker = `faultline:${incident.fingerprint}`;
    const markerItems = exactMarkerMatches(
      await searchJira(
        jqlAnd(
          projectClause(identity.project),
          `text ~ ${jqlPhrase(fingerprintMarker)}`,
        ),
        identity,
        this.executeAtSite,
        20,
      ),
      fingerprintMarker,
    );
    if (markerItems.length) {
      const item = mostRecent(markerItems);
      return {
        outcome: "confident",
        reference: jiraReference(incident.organizationId, item),
        confidence: 1,
        rationale: "The Jira work item contains this incident's exact Faultline fingerprint marker.",
      };
    }

    const terms = titleSearchTerms(incident.title);
    if (!terms.length) return { outcome: "none" };
    const summaryQuery = terms
      .map((term) => `summary ~ ${jqlPhrase(term)}`)
      .join(" OR ");
    const candidates = await searchJira(
      jqlAnd(projectClause(identity.project), `(${summaryQuery})`),
      identity,
      this.executeAtSite,
      20,
    );
    const scored = candidates
      .map((candidate) => ({
        candidate,
        score: titleSimilarity(candidate.summary, incident.title),
      }))
      .sort((left, right) =>
        right.score - left.score
        || right.candidate.key.localeCompare(left.candidate.key));
    const confident = scored.find((candidate) => candidate.score >= 0.7);
    if (confident) {
      return {
        outcome: "confident",
        reference: jiraReference(incident.organizationId, confident.candidate),
        confidence: confident.score,
        rationale: "The Jira work-item summary strongly matches the normalized incident title.",
      };
    }
    const possible = scored
      .filter((candidate) => candidate.score >= 0.35)
      .slice(0, 5);
    return possible.length
      ? {
          outcome: "possible",
          candidates: possible.map((candidate) =>
            jiraReference(incident.organizationId, candidate.candidate)),
          confidence: possible[0]!.score,
          rationale: "One or more Jira work items partially match; user review is required before engine work.",
        }
      : { outcome: "none" };
  }

  async findOperationReference(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    kind: "issue" | "change-request",
  ): Promise<ProviderObjectReference | undefined> {
    if (kind === "change-request") return undefined;
    const identity = validateJiraBinding(binding);
    const marker = operationMarker(operationKey);
    const indexed = exactMarkerMatches(
      await searchJira(
        jqlAnd(projectClause(identity.project), `text ~ ${jqlPhrase(marker)}`),
        identity,
        this.executeAtSite,
        20,
      ),
      marker,
    );
    const recent = indexed.length
      ? []
      : exactMarkerMatches(
          await searchJira(
            `${projectClause(identity.project)} ORDER BY updated DESC`,
            identity,
            this.executeAtSite,
            100,
          ),
          marker,
        );
    const matches = uniqueWorkItems([...indexed, ...recent]);
    if (matches.length > 1) {
      throw new Error("Jira operation identity is ambiguous; manual review is required.");
    }
    return matches[0]
      ? jiraReference(incident.organizationId, matches[0])
      : undefined;
  }

  async getReferenceStatus(
    reference: ProviderObjectReference,
    binding: ProviderBinding,
    _repository: RepositoryRef,
  ): Promise<ProviderObjectReference | undefined> {
    const identity = validateJiraBinding(binding);
    if (!validateJiraReference(reference, identity)) return undefined;
    const items = await searchJira(
      jqlAnd(
        projectClause(identity.project),
        `key = ${jqlString(reference.externalId)}`,
      ),
      identity,
      this.executeAtSite,
      2,
    );
    const exact = items.filter((item) => item.key === reference.externalId);
    if (exact.length > 1) {
      throw new Error("Jira returned multiple records for one work-item key.");
    }
    return exact[0]
      ? jiraReference(reference.organizationId, exact[0])
      : undefined;
  }

  async createIssue(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    tags: readonly string[] = [],
  ): Promise<ProviderObjectReference> {
    const identity = validateJiraBinding(binding);
    const existing = await this.findOperationReference(
      incident,
      binding,
      operationKey,
      "issue",
    );
    if (existing) return existing;
    const description = redactCredentials([
      `Service: ${incident.error.service}`,
      `Environment: ${incident.error.environment}`,
      `First observed: ${incident.firstSeenAt}`,
      `Occurrences: ${incident.occurrences}`,
      "",
      incident.error.message,
      incident.error.stack ?? "",
      "",
      `faultline:${incident.fingerprint}`,
      operationMarker(operationKey),
    ].join("\n"));
    const labels = [...new Set(["faultline", ...tags]
      .map((tag) => tag.trim())
      .filter(Boolean))].slice(0, 50);
    const { stdout } = await withTemporaryDescription(
      description,
      (descriptionFile) => this.executeAtSite(
        identity,
        [
          "jira",
          "workitem",
          "create",
          "--project",
          identity.project,
          "--type",
          "Bug",
          "--summary",
          boundedSummary(incident.title),
          "--description-file",
          descriptionFile,
          ...labels.flatMap((label) => ["--label", label]),
          "--json",
        ],
        jiraWriteOptions,
      ),
    );
    const created = parseJiraCreatedWorkItem(stdout, identity);
    return jiraCreatedReference(
      incident.organizationId,
      created,
      boundedSummary(incident.title),
    );
  }

  async closeIssue(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference> {
    const identity = validateJiraBinding(input.binding);
    if (input.reference.organizationId !== input.incident.organizationId
      || !validateJiraReference(input.reference, identity)) {
      throw new Error("Jira closure requires an exact linked work item in the configured tenant, site, and project.");
    }
    const repository = input.incident.error.repository;
    if (!repository) throw new Error("Jira closure requires the investigation repository.");
    const current = await this.getReferenceStatus(input.reference, input.binding, repository);
    if (!current) throw new Error("The linked Jira work item is unavailable.");
    if (current.status === "DONE") return current;
    const closeStatus = input.binding.closeStatus?.trim();
    if (!closeStatus) {
      throw new Error("Configure the Jira completion status for this repository before closing linked tickets.");
    }
    await this.executeAtSite(identity, [
      "jira", "workitem", "transition", "--key", current.externalId,
      "--status", closeStatus, "--yes", "--json",
    ], jiraWriteOptions);
    const closed = await this.getReferenceStatus(current, input.binding, repository);
    if (closed?.status !== "DONE") {
      throw new Error("Jira has not confirmed a completed status category after the configured transition.");
    }
    return closed;
  }

  async upsertIssueComment(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
    body: string;
  }) {
    const identity = validateJiraBinding(input.binding);
    if (input.reference.organizationId !== input.incident.organizationId
      || !validateJiraReference(input.reference, identity)) {
      throw new Error("Jira commenting requires an exact linked work item in the configured tenant, site, and project.");
    }
    const marker = operationMarker(input.operationKey);
    const body = `${redactCredentials(input.body).trim()}\n\n${marker}`;
    const readComment = async () => {
      const { stdout } = await this.executeAtSite(identity, [
        "jira", "workitem", "comment", "list", "--key", input.reference.externalId,
        "--json", "--paginate",
      ], jiraReadOptions);
      const root: unknown = JSON.parse(stdout);
      const comments = Array.isArray(root) ? root
        : root && typeof root === "object" && "comments" in root ? root.comments : undefined;
      if (!Array.isArray(comments) || comments.length > 10_000) {
        throw new Error("Jira returned an unsupported or excessive comment list.");
      }
      const matches = comments.filter((value): value is { id: string; body: unknown } => {
        if (!value || typeof value !== "object" || typeof value.id !== "string" || !/^\d+$/.test(value.id)) {
          throw new Error("Jira returned an invalid comment identity.");
        }
        return documentText(value.body, "Jira comment")?.split(/\s+/u).includes(marker) === true;
      });
      if (matches.length > 1) throw new Error("Jira comment operation identity is ambiguous.");
      return matches[0];
    };
    const existing = await readComment();
    if (!existing || documentText(existing.body, "Jira comment") !== body) {
      await withTemporaryDescription(body, (bodyFile) => this.executeAtSite(identity, [
        "jira", "workitem", "comment", existing ? "update" : "create",
        "--key", input.reference.externalId,
        ...(existing ? ["--id", existing.id] : ["--json"]),
        "--body-file", bodyFile,
      ], jiraWriteOptions));
    }
    const written = await readComment();
    if (!written) throw new Error("Jira did not return the recorded investigation comment after publication.");
    return {
      externalId: written.id,
      url: `${identity.baseUrl}/browse/${input.reference.externalId}?focusedCommentId=${written.id}`,
    };
  }

  async publishChange(_input: {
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
    throw new Error("Jira is a tracker adapter and cannot publish a code change.");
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
    validateJiraBinding(input.binding);
    const checkedAt = new Date().toISOString();
    await Promise.all(input.recordedReferences
      .filter(reference => reference.adapterId === "jira")
      .map(reference => this.getReferenceStatus(reference, input.binding, input.repository)));
    return { passed: true, unexplainedCommits: [], unexplainedReferences: [], checkedAt };
  }

  private readonly executeAtSite: JiraSiteCommand = async (
    identity,
    args,
    options,
  ) => {
    const prior = this.siteOperationTail;
    let release: () => void = () => undefined;
    this.siteOperationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      const site = new URL(identity.baseUrl).hostname;
      await this.execute(
        "acli",
        ["jira", "auth", "switch", "--site", site],
        { timeoutMs: 15_000, maxBuffer: 64 * 1024 },
      );
      return await this.execute("acli", args, options);
    } finally {
      release();
    }
  };
}

async function searchJira(
  jql: string,
  identity: JiraBindingIdentity,
  execute: JiraSiteCommand,
  limit: number,
): Promise<JiraWorkItem[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Jira search requested an invalid result bound.");
  }
  const { stdout } = await execute(
    identity,
    [
      "jira",
      "workitem",
      "search",
      "--jql",
      jql,
      "--fields",
      "key,summary,status,description,created",
      "--limit",
      String(limit),
      "--json",
    ],
    jiraReadOptions,
  );
  return parseJiraWorkItems(stdout, identity, "Jira work-item search", limit);
}

function projectClause(project: string): string {
  return `project = ${jqlString(project)}`;
}

function jqlAnd(...clauses: string[]): string {
  return clauses.join(" AND ");
}

function jqlString(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function jqlPhrase(value: string): string {
  return jqlString(`\\"${value}\\"`);
}

function titleSearchTerms(title: string): string[] {
  return normalizeErrorText(title)
    .match(/[a-z0-9_]{4,}/g)
    ?.slice(0, 6)
    ?? [];
}

function exactMarkerMatches(
  items: JiraWorkItem[],
  marker: string,
): JiraWorkItem[] {
  return items.filter((item) => item.description?.includes(marker));
}

function uniqueWorkItems(items: JiraWorkItem[]): JiraWorkItem[] {
  return [...new Map(items.map((item) => [item.key, item])).values()];
}

function mostRecent(items: JiraWorkItem[]): JiraWorkItem {
  return [...items].sort((left, right) =>
    (right.createdAt ?? "").localeCompare(left.createdAt ?? "")
    || right.key.localeCompare(left.key))[0]!;
}

function operationMarker(operationKey: string): string {
  return `faultline-operation:${operationKey.replace(/[^\w.-]/g, "-").slice(0, 160)}`;
}

function boundedSummary(value: string): string {
  const summary = redactCredentials(value).trim();
  if (!summary || summary.length > 1_000) {
    throw new Error("Jira work-item summary is empty or oversized.");
  }
  return summary;
}

function safeAuthenticationLabel(output: string): string {
  if (Buffer.byteLength(output, "utf8") > 64 * 1024) {
    throw new Error("Atlassian CLI authentication output is oversized.");
  }
  const line = output
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  if (!line || /\b(?:not authenticated|not logged in|no accounts?)\b/i.test(output)) {
    throw new Error("Atlassian CLI did not report an authenticated account.");
  }
  const label = redactCredentials(line)
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .slice(0, 240);
  if (!label) {
    throw new Error("Atlassian CLI returned an invalid account label.");
  }
  return label;
}

async function withTemporaryDescription<T>(
  description: string,
  action: (descriptionFile: string) => Promise<T>,
): Promise<T> {
  if (Buffer.byteLength(description, "utf8") > 500_000) {
    throw new Error("Jira work-item description exceeds the bounded publication size.");
  }
  const directory = await mkdtemp(join(tmpdir(), "faultline-jira-description-"));
  const descriptionFile = join(directory, "description.txt");
  try {
    await writeFile(
      descriptionFile,
      description,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
    return await action(descriptionFile);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
