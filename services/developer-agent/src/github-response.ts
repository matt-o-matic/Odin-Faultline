import {
  GitHubRepositorySummarySchema,
  type GitHubRepositorySummary,
  type ProviderObjectReference,
  type ResolvedProviderRepository,
} from "@faultline/contracts";

const repositorySlugPattern = /^[\w.-]+\/[\w.-]+$/;
const maxJsonBytes = 8 * 1024 * 1024;
const maxBodyCharacters = 500_000;

export class GitHubRepositoryMismatchError extends Error {
  constructor(message: string, readonly actualSlug: string) {
    super(message);
  }
}

export interface GitHubIssueValue {
  number: number;
  title: string;
  url: string;
  state: string;
  body?: string;
  createdAt?: string;
}

export interface GitHubPullRequestValue extends GitHubIssueValue {
  mergedAt?: string;
}

export interface GitHubRepositoryCatalogPage {
  account: string;
  repositories: GitHubRepositorySummary[];
  nextCursor?: string;
}

export function parseGitHubRepositoryCatalogPage(
  output: string,
): GitHubRepositoryCatalogPage {
  const root = recordRoot(output, "GitHub repository catalog");
  const data = asRecord(root.data, "GitHub repository catalog data");
  const viewer = asRecord(data.viewer, "GitHub repository catalog viewer");
  const account = requiredString(viewer, "login", 240);
  const connection = asRecord(
    viewer.repositories,
    "GitHub repository catalog connection",
  );
  const rawNodes = connection.nodes;
  if (!Array.isArray(rawNodes) || rawNodes.length > 100) {
    throw new Error("GitHub repository catalog returned an invalid page.");
  }
  const repositories = rawNodes.map((node) => {
    const record = asRecord(node, "GitHub repository catalog item");
    const slug = requiredString(record, "nameWithOwner", 260);
    if (!repositorySlugPattern.test(slug)) {
      throw new Error("GitHub repository catalog returned an invalid repository slug.");
    }
    const pushedAt = optionalDate(record.pushedAt)
      ?? optionalDate(record.createdAt);
    if (!pushedAt) {
      throw new Error("GitHub repository catalog returned no repository timestamp.");
    }
    return GitHubRepositorySummarySchema.parse({
      slug,
      description: nullableString(record.description, 10_000) ?? "",
      isPrivate: requiredBoolean(record.isPrivate),
      url: repositoryWebUrl(requiredString(record, "url", 2_048), slug),
      defaultBranch: optionalNestedString(
        record,
        "defaultBranchRef",
        "name",
        255,
      ) ?? "main",
      pushedAt,
      viewerPermission: requiredString(record, "viewerPermission", 80),
    });
  });
  const pageInfo = asRecord(
    connection.pageInfo,
    "GitHub repository catalog page info",
  );
  const hasNextPage = requiredBoolean(pageInfo.hasNextPage);
  const nextCursor = nullableString(pageInfo.endCursor, 1_000);
  if (hasNextPage && !nextCursor) {
    throw new Error("GitHub repository catalog omitted its next-page cursor.");
  }
  return { account, repositories, nextCursor: hasNextPage ? nextCursor : undefined };
}

export function parseGitHubRepository(
  output: string,
  expectedSlug: string,
  fallbackDefaultBranch = "main",
): ResolvedProviderRepository {
  const value = recordRoot(output, "GitHub repository");
  const slug = requiredString(value, "nameWithOwner", 260);
  if (!repositorySlugPattern.test(slug)
    || slug.toLowerCase() !== expectedSlug.toLowerCase()) {
    if (value.url !== `https://github.com/${slug}`) {
      throw new Error("GitHub returned a different repository than the broker-authorized repository.");
    }
    throw new GitHubRepositoryMismatchError("GitHub returned a different repository than the broker-authorized repository.", slug);
  }
  const webUrl = repositoryWebUrl(requiredString(value, "url", 2_048), slug);
  const defaultBranch = optionalNestedString(value, "defaultBranchRef", "name", 255);
  return {
    slug,
    cloneUrl: `${webUrl.replace(/\/$/, "")}.git`,
    webUrl,
    defaultBranch: defaultBranch ?? fallbackDefaultBranch,
    providerProjectId: slug,
  };
}

export function parseGitHubIssues(
  output: string,
  repositorySlug: string,
  label = "GitHub issue list",
): GitHubIssueValue[] {
  return arrayRoot(output, label, 100).map((value) =>
    parseIssueRecord(asRecord(value, label), repositorySlug, label));
}

export function parseGitHubPullRequests(
  output: string,
  repositorySlug: string,
  label = "GitHub pull-request list",
): GitHubPullRequestValue[] {
  return arrayRoot(output, label, 100).map((value) =>
    parsePullRequestRecord(asRecord(value, label), repositorySlug, label));
}

export function parseGitHubBranchPullRequests(output: string, repositorySlug: string) {
  return arrayRoot(output, "GitHub branch pull requests", 100).map((value) => {
    const record = asRecord(value, "GitHub branch pull request");
    const headRefOid = requiredString(record, "headRefOid", 64);
    if (!/^[0-9a-f]{40,64}$/i.test(headRefOid)) {
      throw new Error("GitHub pull request returned an invalid head commit.");
    }
    return {
      ...parsePullRequestRecord(record, repositorySlug, "GitHub branch pull request"),
      headRefOid,
      headRefName: requiredString(record, "headRefName", 255),
      baseRefName: requiredString(record, "baseRefName", 255),
      isCrossRepository: requiredBoolean(record.isCrossRepository),
    };
  });
}

export function parseGitHubApiIssues(
  output: string,
  repositorySlug: string,
): Array<GitHubIssueValue & { pullRequest: boolean }> {
  const pages = parseGitHubApiPages(output, "GitHub issue audit");
  const values = pages.flatMap((page) => {
    return page;
  });
  if (values.length > 1_000) {
    throw new Error("GitHub issue audit exceeded the bounded provider result limit.");
  }
  return values.map((value) => {
    const record = asRecord(value, "GitHub issue audit");
    const pullRequest = record.pull_request !== undefined;
    const normalized = pullRequest
      ? parsePullRequestRecord({
          ...record,
          url: record.html_url,
          createdAt: record.created_at,
          mergedAt: record.merged_at,
        }, repositorySlug, "GitHub issue audit")
      : parseIssueRecord({
          ...record,
          url: record.html_url,
          createdAt: record.created_at,
        }, repositorySlug, "GitHub issue audit");
    return { ...normalized, pullRequest };
  });
}

export function parseGitHubApiPages(output: string, label: string): unknown[][] {
  if (Buffer.byteLength(output, "utf8") > maxJsonBytes) {
    throw new Error(`${label} exceeded the bounded JSON response size.`);
  }
  const trimmed = output.trim();
  if (!trimmed) throw new Error(`${label} returned malformed JSON.`);
  let roots: unknown[];
  try {
    roots = [JSON.parse(trimmed) as unknown];
  } catch {
    try {
      roots = trimmed.split(/\r?\n/).map((line) => JSON.parse(line) as unknown);
    } catch {
      throw new Error(`${label} returned malformed JSON.`);
    }
  }
  const pages = roots.length === 1
    && Array.isArray(roots[0])
    && roots[0].every(Array.isArray)
    ? roots[0]
    : roots;
  if (!pages.every(Array.isArray)) {
    throw new Error(`${label} returned a non-array page.`);
  }
  return pages as unknown[][];
}

export function parseGitHubReferenceStatus(
  output: string,
  organizationId: string,
  repositorySlug: string,
  kind: "issue" | "pull-request",
): ProviderObjectReference {
  const record = recordRoot(output, `GitHub ${kind} status`);
  const value = kind === "issue"
    ? parseIssueRecord({ ...record, url: record.html_url }, repositorySlug, "GitHub issue status")
    : parsePullRequestRecord({
        ...record,
        url: record.html_url,
        mergedAt: record.merged_at,
      }, repositorySlug, "GitHub pull-request status");
  const merged = kind === "pull-request"
    && "mergedAt" in value
    && Boolean(value.mergedAt);
  return {
    organizationId,
    adapterId: "github",
    kind,
    externalId: String(value.number),
    url: value.url,
    status: merged
      ? "MERGED"
      : value.state.toUpperCase(),
    ...(merged && "mergedAt" in value && typeof value.mergedAt === "string" ? { mergedAt: value.mergedAt } : {}),
    title: value.title,
  };
}

export function parseCreatedReferenceUrl(
  output: string,
  repositorySlug: string,
  kind: "issue" | "pull-request",
): { externalId: string; url: string } {
  const raw = output.trim();
  if (!raw || raw.includes("\n") || raw.includes("\r")) {
    throw new Error(`GitHub ${kind} creation returned an invalid URL.`);
  }
  const segment = kind === "issue" ? "issues" : "pull";
  const parsed = referenceUrl(raw, repositorySlug, segment);
  const identifier = parsed.pathname.split("/").filter(Boolean).at(-1);
  if (!identifier || !/^\d+$/.test(identifier) || Number(identifier) < 1) {
    throw new Error(`GitHub ${kind} creation returned an invalid object number.`);
  }
  return { externalId: identifier, url: parsed.toString() };
}

function parseIssueRecord(
  record: Record<string, unknown>,
  repositorySlug: string,
  label: string,
): GitHubIssueValue {
  const number = positiveInteger(record.number, `${label} number`);
  return {
    number,
    title: requiredString(record, "title", 1_000),
    url: referenceUrl(
      requiredString(record, "url", 2_048),
      repositorySlug,
      "issues",
      number,
    ).toString(),
    state: requiredString(record, "state", 120),
    body: optionalString(record.body, maxBodyCharacters),
    createdAt: optionalDate(record.createdAt),
  };
}

function parsePullRequestRecord(
  record: Record<string, unknown>,
  repositorySlug: string,
  label: string,
): GitHubPullRequestValue {
  const number = positiveInteger(record.number, `${label} number`);
  return {
    number,
    title: requiredString(record, "title", 1_000),
    url: referenceUrl(
      requiredString(record, "url", 2_048),
      repositorySlug,
      "pull",
      number,
    ).toString(),
    state: requiredString(record, "state", 120),
    body: optionalString(record.body, maxBodyCharacters),
    createdAt: optionalDate(record.createdAt),
    mergedAt: optionalDate(record.mergedAt),
  };
}

function repositoryWebUrl(raw: string, slug: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("GitHub returned an invalid repository URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("GitHub returned an unsafe repository URL.");
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const expected = slug.split("/");
  if (segments.length < 2
    || segments.at(-2)?.toLowerCase() !== expected[0]!.toLowerCase()
    || segments.at(-1)?.replace(/\.git$/i, "").toLowerCase() !== expected[1]!.toLowerCase()) {
    throw new Error("GitHub repository URL does not match the authorized repository.");
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

function referenceUrl(
  raw: string,
  repositorySlug: string,
  segment: "issues" | "pull",
  expectedNumber?: number,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("GitHub returned an invalid provider-object URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error("GitHub returned an unsafe provider-object URL.");
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  const expected = repositorySlug.split("/");
  const number = parts.at(-1);
  if (parts.length < 4
    || parts.at(-2) !== segment
    || !number
    || !/^\d+$/.test(number)
    || (expectedNumber !== undefined && Number(number) !== expectedNumber)) {
    throw new Error("GitHub provider-object URL does not match the authorized repository and object.");
  }
  if (parts.at(-4)?.toLowerCase() !== expected[0]!.toLowerCase()
    || parts.at(-3)?.toLowerCase() !== expected[1]!.toLowerCase()) {
    if (parsed.hostname !== "github.com" || parsed.port || parts.length !== 4) {
      throw new Error("GitHub provider-object URL does not match the authorized repository and object.");
    }
    throw new GitHubRepositoryMismatchError(
      "GitHub provider-object URL does not match the authorized repository and object.",
      `${parts[0]}/${parts[1]}`,
    );
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed;
}

function recordRoot(output: string, label: string): Record<string, unknown> {
  return asRecord(jsonRoot(output, label), label);
}

function arrayRoot(output: string, label: string, maximum: number): unknown[] {
  const root = jsonRoot(output, label);
  if (!Array.isArray(root)) throw new Error(`${label} returned a non-array response.`);
  if (root.length > maximum) throw new Error(`${label} exceeded the bounded result limit.`);
  return root;
}

function jsonRoot(output: string, label: string): unknown {
  if (Buffer.byteLength(output, "utf8") > maxJsonBytes) {
    throw new Error(`${label} exceeded the bounded JSON response size.`);
  }
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error(`${label} returned malformed JSON.`);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} returned a malformed object.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  record: Record<string, unknown>,
  field: string,
  maximum: number,
): string {
  const value = optionalString(record[field], maximum);
  if (!value) throw new Error(`GitHub response is missing ${field}.`);
  return value;
}

function optionalNestedString(
  record: Record<string, unknown>,
  outer: string,
  inner: string,
  maximum: number,
): string | undefined {
  const value = record[outer];
  if (value === undefined || value === null) return undefined;
  return optionalString(asRecord(value, `GitHub ${outer}`)[inner], maximum);
}

function optionalString(value: unknown, maximum: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("GitHub response contains a non-text field.");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum) {
    throw new Error("GitHub response contains an empty or oversized text field.");
  }
  return trimmed;
}

function nullableString(value: unknown, maximum: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return optionalString(value, maximum);
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new Error("GitHub response contains a non-boolean field.");
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) {
    throw new Error(`${label} is invalid.`);
  }
  return Number(value);
}

function optionalDate(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new Error("GitHub response contains an invalid date.");
  }
  return new Date(value).toISOString();
}
