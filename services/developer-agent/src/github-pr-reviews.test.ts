import { describe, expect, it, vi } from "vitest";
import { readGitHubPrReviews, requestGitHubPrReview } from "./github-pr-reviews.js";
import type { CommandRunner } from "./process.js";

const target = { repositorySlug: "owner/repo", referenceUrl: "https://github.com/owner/repo/pull/84" };
const headSha = "a".repeat(40);
const reviewer = { login: "copilot-pull-request-reviewer[bot]" };
const requests = (requested = false) => ({
  nodes: requested ? [{ requestedReviewer: reviewer }] : [], pageInfo: { hasNextPage: false },
});
const badge = (level: string) => `<picture><source srcset="https://github.githubassets.com/static/images/icons/copilot-code-review/${level}-v2-dark.svg"><img src="https://github.githubassets.com/static/images/icons/copilot-code-review/${level}-v2-light.png"></picture>`;
const review = (overrides: Record<string, unknown> = {}) => ({
  databaseId: 123, body: `<!-- ccr-overview-v2 -->\n**Findings:** 1 ${badge("medium")}\n- ${badge("medium")} [Fix](#discussion_r456) · New`,
  state: "COMMENTED", submittedAt: "2026-09-22T12:00:00Z", author: reviewer, commit: { oid: headSha }, ...overrides,
});
const pr = (overrides: Record<string, unknown> = {}) => ({
  id: "PR_84", number: 84, url: target.referenceUrl, state: "OPEN", headRefOid: headSha,
  reviewRequests: requests(), reviews: { nodes: [review()], pageInfo: { hasPreviousPage: false } }, ...overrides,
});
const response = (pullRequest: unknown) => ({ data: { repository: { pullRequest } } });
const repo = (id: number) => ({ id, full_name: "moved/repo", html_url: "https://github.com/moved/repo" });
const mutationResponse = (pullRequest: unknown) => ({ data: { requestReviewsByLogin: { pullRequest } } });

function runner(results: unknown[]) {
  const calls: { command: string; args: string[]; options: unknown }[] = [];
  const execute: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, options });
    if (results.length === 0) throw new Error("Unexpected extra API call");
    const result = results.shift();
    if (result instanceof Error) throw result;
    return { stdout: JSON.stringify(result), stderr: "" };
  };
  return { calls, execute };
}

const threads = (nodes: unknown[], hasNextPage = false, endCursor: string | null = null) => response({
  reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } },
});
const thread = (id: string, body: string, isResolved = false) => ({
  id, path: "docs/notes.md", isResolved,
  comments: { nodes: [{ body, author: reviewer }], pageInfo: { hasNextPage: false, endCursor: null } },
});

describe("readGitHubPrReviews", () => {
  it("uses model readiness on open threads and excludes resolved threads regardless of their text", async () => {
    const body = "One open low finding. Resolved since last review: one high finding.";
    const classify = vi.fn(async (_input: import("./codex-classifier.js").PrReviewAssessmentInput) => ({ ready: true, high: false, medium: false, manyLow: false }));
    const { execute } = runner([response(pr({ reviews: { nodes: [review({ body })], pageInfo: { hasPreviousPage: false } } })),
      threads([thread("closed", "HIGH: broken rehire calculation", true), thread("open", "Low: fix the documented test count")])]);
    expect((await readGitHubPrReviews(target, execute, classify)).review).toMatchObject({ mediumOrHigher: 0, unclassified: 0 });
    expect(classify).toHaveBeenCalledWith({ latestReview: body, openThreads: [{ id: "open", path: "docs/notes.md",
      comments: [{ body: "Low: fix the documented test count", author: reviewer.login }] }] }, { reviewId: "123", headSha });
  });

  it("flags open high or medium findings and reuses unchanged assessments", async () => {
    const classify = vi.fn(async (_input: import("./codex-classifier.js").PrReviewAssessmentInput) => ({ ready: false, high: true, medium: true, manyLow: false }));
    const make = () => runner([response(pr({ reviews: { nodes: [review({ databaseId: 200 })], pageInfo: { hasPreviousPage: false } } })),
      threads([thread("unresolved", "Review prose without severity badges")])]);
    for (let i = 0; i < 2; i += 1) {
      expect((await readGitHubPrReviews(target, make().execute, classify)).review?.mediumOrHigher).toBe(1);
    }
    expect(classify).toHaveBeenCalledOnce();
    const changed = runner([response(pr({ reviews: { nodes: [review({ databaseId: 200 })], pageInfo: { hasPreviousPage: false } } })),
      threads([thread("unresolved", "Review prose without severity badges", true)])]);
    await readGitHubPrReviews(target, changed.execute, classify);
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("reads all thread and comment pages before classification", async () => {
    const first = thread("first", "Initial finding");
    first.comments.pageInfo = { hasNextPage: true, endCursor: "comments-next" } as any;
    const classify = vi.fn(async (_input: import("./codex-classifier.js").PrReviewAssessmentInput) => ({ ready: true, high: false, medium: false, manyLow: false }));
    const { execute } = runner([response(pr()), threads([first], true, "threads-next"),
      { data: { node: { comments: { nodes: [{ body: "This is only a low finding", author: reviewer }], pageInfo: { hasNextPage: false, endCursor: null } } } } },
      threads([thread("second", "Resolved", true)])]);
    await readGitHubPrReviews(target, execute, classify);
    expect(classify.mock.calls[0]?.[0]).toMatchObject({ openThreads: [{ id: "first", comments: [{ body: "Initial finding" }, { body: "This is only a low finding" }] }] });
  });

  it.each(["pending", "stale"])("does not call a model for a %s review", async kind => {
    const classify = vi.fn();
    const { execute } = runner([response(pr(kind === "pending" ? { reviewRequests: requests(true) } : { headRefOid: "b".repeat(40) }))]);
    expect((await readGitHubPrReviews(target, execute, classify)).review?.id).toBe("123");
    expect(classify).not.toHaveBeenCalled();
  });

  it("does not turn a model failure into readiness or a repair", async () => {
    const { execute } = runner([response(pr({ reviews: { nodes: [review({ databaseId: 300 })], pageInfo: { hasPreviousPage: false } } })), threads([])]);
    await expect(readGitHubPrReviews(target, execute, async () => { throw new Error("Classifier unavailable"); })).rejects.toThrow("Classifier unavailable");
  });

  it("preserves review identity and selects the latest completed Copilot review", async () => {
    const reviews = [review({ databaseId: 125, commit: { oid: "b".repeat(40) } }), review({ databaseId: 124 }), review({ databaseId: 999, author: { login: "human" } }), review({ databaseId: 1000, state: "PENDING" })];
    const { execute } = runner([response(pr({ reviews: { nodes: reviews, pageInfo: { hasPreviousPage: true } } })), threads([])]);
    expect((await readGitHubPrReviews(target, execute, async () => ({ ready: true, high: false, medium: false, manyLow: false }))).review?.id).toBe("124");
  });

  it("rejects an exhausted review window and GraphQL errors", async () => {
    for (const result of [response(pr({ reviews: { nodes: [], pageInfo: { hasPreviousPage: true } } })), { errors: [{ message: "denied" }] }]) {
      const { execute } = runner([result]);
      await expect(readGitHubPrReviews(target, execute)).rejects.toThrow();
    }
  });

  it.each(["https://evil.example/owner/repo/pull/84", "https://evil.example/moved/repo/pull/84", "https://user@github.com/owner/repo/pull/84", `${target.referenceUrl}?x=1`])("rejects an untrusted PR URL before running gh: %s", async referenceUrl => {
    const { execute, calls } = runner([]);
    await expect(readGitHubPrReviews({ ...target, referenceUrl }, execute)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("reads a PR under a transferred repository's current name once GitHub confirms the alias", async () => {
    const referenceUrl = "https://github.com/moved/repo/pull/84";
    const classify = vi.fn(async () => ({ ready: true, high: false, medium: false, manyLow: false }));
    const { execute, calls } = runner([repo(1), repo(1), response(pr({ url: referenceUrl })), threads([])]);
    expect((await readGitHubPrReviews({ ...target, referenceUrl }, execute, classify)).review?.unclassified).toBe(0);
    expect(calls.slice(0, 2).map(call => call.args[3])).toEqual(["repos/owner/repo", "repos/moved/repo"]);
    expect(calls[2]?.args).toContain("owner=moved");
  });

  it("accepts GitHub's current URL for a PR recorded under the former repository name", async () => {
    const { execute } = runner([response(pr({ url: "https://github.com/moved/repo/pull/84" })), repo(1), repo(1), threads([])]);
    await expect(readGitHubPrReviews(target, execute, async () => ({ ready: true, high: false, medium: false, manyLow: false }))).resolves.toBeDefined();
  });

  it("rejects a PR URL in a different repository without reading the PR", async () => {
    const { execute, calls } = runner([repo(1), { ...repo(2), full_name: "other/repo", html_url: "https://github.com/other/repo" }]);
    await expect(readGitHubPrReviews({ ...target, referenceUrl: "https://github.com/other/repo/pull/84" }, execute))
      .rejects.toThrow("does not match the recorded repository");
    expect(calls).toHaveLength(2);
  });

  it("rejects a different repository returned by GitHub", async () => {
    const { execute } = runner([response(pr({ url: "https://github.com/other/repo/pull/84" })), repo(1),
      { ...repo(2), full_name: "other/repo", html_url: "https://github.com/other/repo" }]);
    await expect(readGitHubPrReviews(target, execute)).rejects.toThrow("different pull request");
  });
});

describe("requestGitHubPrReview", () => {
  const input = { ...target, expectedHeadSha: headSha, writeMode: "live" as const };

  it("does nothing in dry-run mode", async () => {
    const { execute, calls } = runner([]);
    await expect(requestGitHubPrReview({ ...input, writeMode: "dry-run" }, execute)).resolves.toEqual({ requested: false });
    expect(calls).toHaveLength(0);
  });

  it("does not duplicate an in-flight Copilot request", async () => {
    const { execute, calls } = runner([response(pr({ reviewRequests: requests(true) }))]);
    await expect(requestGitHubPrReview(input, execute)).resolves.toEqual({ requested: true });
    expect(calls).toHaveLength(1);
  });

  it("does not submit a review when switched off during provider reads", async () => {
    const { execute, calls } = runner([response(pr()), []]);
    let enabled = true;
    const readThenDisable: CommandRunner = async (...args) => {
      const result = await execute(...args);
      if (calls.length === 2) enabled = false;
      return result;
    };
    await expect(requestGitHubPrReview({ ...input, authorize: async () => enabled }, readThenDisable)).resolves.toEqual({ requested: false });
    expect(calls).toHaveLength(2);
    expect(calls.some(call => call.args.some(arg => arg.includes("mutation(")))).toBe(false);
  });

  it("uses the supported bot mutation and confirms the requested reviewer", async () => {
    const { execute, calls } = runner([response(pr()), [], mutationResponse(pr({ reviewRequests: requests(true) }))]);
    await expect(requestGitHubPrReview(input, execute)).resolves.toEqual({ requested: true });
    expect(calls[2]?.args.join(" ")).toContain('requestReviewsByLogin(input:{pullRequestId:$pr,botLogins:["copilot-pull-request-reviewer"]})');
    expect(calls[2]?.args).toContain("pr=PR_84");
  });

  it("confirms a fresh work-started event when GitHub omits the bot from requested reviewers", async () => {
    const event = { id: 100, event: "copilot_work_started" };
    const { execute } = runner([response(pr()), [event], mutationResponse(pr()), [event, { ...event, id: 101 }]]);
    await expect(requestGitHubPrReview(input, execute)).resolves.toEqual({ requested: true });
  });

  it("does not treat HTTP success or an old event as proof the request was accepted", async () => {
    const event = { id: 100, event: "copilot_work_started" };
    const { execute } = runner([response(pr()), [event], mutationResponse(pr()), [event]]);
    await expect(requestGitHubPrReview(input, execute)).rejects.toThrow(/did not confirm/);
  });

  it.each([{ state: "MERGED" }, { headRefOid: "b".repeat(40) }])("does not request a review after the target changed: %j", async (overrides) => {
    const { execute, calls } = runner([response(pr(overrides))]);
    await expect(requestGitHubPrReview(input, execute)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it("surfaces provider errors without retrying a potentially submitted mutation", async () => {
    const { execute, calls } = runner([response(pr()), [], new Error("timeout")]);
    await expect(requestGitHubPrReview(input, execute)).rejects.toThrow("timeout");
    expect(calls).toHaveLength(3);
  });
});
