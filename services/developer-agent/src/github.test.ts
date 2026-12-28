import { describe, expect, it } from "vitest";
import type { Incident } from "@faultline/contracts";
import { readFile, stat } from "node:fs/promises";
import type { CommandRunner } from "./process.js";
import { GitHubProviderAdapter, titlesLikelyMatch } from "./github.js";
import { parseGitHubRepositoryCatalogPage } from "./github-response.js";

describe("titlesLikelyMatch", () => {
  it("matches reordered diagnostic titles", () => {
    expect(
      titlesLikelyMatch(
        "Checkout TypeError reading total from undefined order",
        "TypeError: Cannot read total from undefined checkout order",
      ),
    ).toBe(true);
  });

  it("does not match unrelated failures", () => {
    expect(titlesLikelyMatch("Database connection timeout", "Missing checkout total")).toBe(false);
  });
});

describe("GitHubProviderAdapter", () => {
  it.each(["OPEN", "CLOSED", "MERGED"])("discovers an operator-created %s PR without inspecting or publishing local work", async (state) => {
    const { adapter, input, calls } = publishedBranchFixture({ state,
      mergedAt: state === "MERGED" ? "2026-09-27T10:00:00Z" : null }, " M work-in-progress.ts");
    await expect(adapter.findBranchChangeRequest(input)).resolves.toMatchObject({ externalId: "50", status: state,
      ...(state === "MERGED" ? { mergedAt: "2026-09-27T10:00:00.000Z" } : {}) });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "gh", args: expect.arrayContaining(["pr", "list", "--state", "all", "--head", input.branch]) });
  });

  it.each([{ headRefName: "other" }, { baseRefName: "other" }, { isCrossRepository: true }])(
    "does not discover an unrelated branch PR: %j", async (overrides) => {
      const { adapter, input } = publishedBranchFixture(overrides);
      await expect(adapter.findBranchChangeRequest(input)).resolves.toBeUndefined();
    },
  );

  it("rejects ambiguous branch discovery and a different repository", async () => {
    const ambiguous = publishedBranchFixture({}, "", 2);
    await expect(ambiguous.adapter.findBranchChangeRequest(ambiguous.input)).rejects.toThrow();
    const unrelated = publishedBranchFixture({ url: "https://github.com/other/api/pull/50" });
    await expect(unrelated.adapter.findBranchChangeRequest(unrelated.input)).rejects.toThrow();
  });

  it.each([
    {},
    { body: "No Faultline operation marker" },
  ])("finds an already published clean worktree without requiring a marker: %j", async (overrides) => {
    const { adapter, input, calls } = publishedBranchFixture(overrides);
    await expect(adapter.findPublishedChange(input)).resolves.toMatchObject({
      headRevision: "a".repeat(40), reference: { externalId: "50", status: "OPEN" },
    });
    expect(calls.every(({ command, args }) => command === "git"
      ? ["branch", "rev-parse", "status"].includes(args[0]!)
      : args[0] === "pr" && args[1] === "list")).toBe(true);
  });

  it.each([
    { state: "CLOSED" },
    { mergedAt: "2026-09-20T03:00:00Z" },
    { headRefName: "other-branch" },
    { baseRefName: "other-base" },
    { headRefOid: "b".repeat(40) },
    { isCrossRepository: true },
  ])("does not treat another PR or revision as published: %j", async (overrides) => {
    const { adapter, input } = publishedBranchFixture(overrides);
    await expect(adapter.findPublishedChange(input)).resolves.toBeUndefined();
  });

  it("does not reconcile uncommitted or untracked work as already published", async () => {
    for (const status of [" M src/fix.ts", "A  src/fix.ts", "?? notes.txt"]) {
      const { adapter, input, calls } = publishedBranchFixture({}, status);
      await expect(adapter.findPublishedChange(input)).resolves.toBeUndefined();
      expect(calls.some(({ command }) => command === "gh")).toBe(false);
    }
  });

  it("rejects ambiguous matches and malformed head identities", async () => {
    const ambiguous = publishedBranchFixture({}, "", 2);
    await expect(ambiguous.adapter.findPublishedChange(ambiguous.input)).rejects.toThrow(/Multiple open/);
    const malformed = publishedBranchFixture({ headRefOid: "not-a-commit" });
    await expect(malformed.adapter.findPublishedChange(malformed.input)).rejects.toThrow(/invalid head commit/);
  });

  it("does not adopt a PR from a different repository", async () => {
    const { adapter, input } = publishedBranchFixture({ url: "https://github.com/other/api/pull/50" });
    await expect(adapter.findPublishedChange(input)).rejects.toThrow();
  });

  it("links a matching branch PR encountered during publication without creating another", async () => {
    const { adapter, input, calls } = publishedBranchFixture();
    await expect(adapter.publishChange({ ...input, title: "Fix", body: "Verified", operationKey: "job:change" }))
      .resolves.toMatchObject({ externalId: "50" });
    expect(calls.some(({ args }) => args[0] === "pr" && args[1] === "create")).toBe(false);
  });

  it("accepts duplicate-search results from a verified transferred repository", async () => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => ({
      stdout: JSON.stringify(args[0] === "api"
        ? { id: 123, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }
        : [{ number: 42, title: "Checkout failure", url: "https://github.com/new-owner/api/issues/42", state: "OPEN", body: "<!-- faultline:github-fingerprint -->" }]),
      stderr: "",
    }));
    await expect(adapter.searchDuplicates(testIncident(), { adapterId: "github" }))
      .resolves.toMatchObject({ outcome: "confident", reference: { externalId: "42" } });
  });

  it.each(["acme/api", "new-owner/api"])("preserves an old PR link when configured as %s", async (slug) => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => ({
      stdout: JSON.stringify(args.some((arg) => arg.endsWith("/pulls/7"))
        ? { number: 7, title: "Fix", html_url: "https://github.com/new-owner/api/pull/7", state: "closed", merged_at: "2026-09-17T00:00:00Z" }
        : { id: 123, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }),
      stderr: "",
    }));
    await expect(adapter.getReferenceStatus({
      organizationId: "org_test", adapterId: "github", kind: "pull-request",
      externalId: "7", url: "https://github.com/acme/api/pull/7", status: "OPEN",
    }, { adapterId: "github" }, { slug })).resolves.toMatchObject({
      url: "https://github.com/acme/api/pull/7", status: "MERGED", mergedAt: "2026-09-17T00:00:00.000Z",
    });
  });

  it("rejects a former repository name that now belongs to a different repository", async () => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => ({
      stdout: JSON.stringify(args[0] === "api"
        ? args.includes("repos/acme/api")
          ? { id: 123, full_name: "acme/api", html_url: "https://github.com/acme/api" }
          : { id: 456, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }
        : [{ number: 42, title: "Checkout failure", url: "https://github.com/new-owner/api/issues/42", state: "OPEN" }]),
      stderr: "",
    }));
    await expect(adapter.searchDuplicates(testIncident(), { adapterId: "github" }))
      .rejects.toThrow(/authorized repository/);
  });

  it("resolves a transferred checkout repository after verifying both repository IDs", async () => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => ({
      stdout: JSON.stringify(args[0] === "api"
        ? { id: 123, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }
        : { nameWithOwner: "new-owner/api", url: "https://github.com/new-owner/api", defaultBranchRef: { name: "trunk" } }),
      stderr: "",
    }));
    await expect(adapter.resolveRepository({ adapterId: "github" }, { slug: "acme/api" }))
      .resolves.toMatchObject({ slug: "new-owner/api", cloneUrl: "https://github.com/new-owner/api.git" });
  });

  it("updates the existing comment after a transfer instead of creating another", async () => {
    const calls: string[][] = [];
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      calls.push(args);
      const comment = { id: 441, html_url: "https://github.com/new-owner/api/issues/42#issuecomment-441", body: "<!-- faultline-operation:job-investigation -->" };
      return { stdout: JSON.stringify(args.includes("--input") ? comment
        : args.some((arg) => arg.endsWith("/comments")) ? [comment]
        : { id: 123, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }), stderr: "" };
    });
    await expect(adapter.upsertIssueComment({
      incident: testIncident(), binding: { adapterId: "github" },
      reference: { organizationId: "org_test", adapterId: "github", kind: "issue", externalId: "42", url: "https://github.com/acme/api/issues/42", status: "OPEN" },
      operationKey: "job:investigation", body: "Investigation update",
    })).resolves.toMatchObject({ externalId: "441" });
    expect(calls.filter((args) => args.includes("--input"))).toEqual([
      expect.arrayContaining(["PATCH", "repos/acme/api/issues/comments/441"]),
    ]);
  });

  it("still rejects a different PR number after a verified transfer", async () => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => ({
      stdout: JSON.stringify(args.some((arg) => arg.endsWith("/pulls/7"))
        ? { number: 8, title: "Other PR", html_url: "https://github.com/new-owner/api/pull/8", state: "open" }
        : { id: 123, full_name: "new-owner/api", html_url: "https://github.com/new-owner/api" }), stderr: "",
    }));
    await expect(adapter.getReferenceStatus({
      organizationId: "org_test", adapterId: "github", kind: "pull-request", externalId: "7", url: "https://github.com/acme/api/pull/7", status: "OPEN",
    }, { adapterId: "github" }, { slug: "acme/api" })).rejects.toThrow(/different object/);
  });

  it("validates bounded GraphQL repository-catalog pages", () => {
    expect(parseGitHubRepositoryCatalogPage(JSON.stringify({
      data: {
        viewer: {
          login: "fixture-user",
          repositories: {
            nodes: [{
              nameWithOwner: "acme/api",
              description: null,
              isPrivate: true,
              url: "https://github.com/acme/api",
              createdAt: "2026-07-24T12:00:00.000Z",
              pushedAt: null,
              viewerPermission: "ADMIN",
              defaultBranchRef: null,
            }],
            pageInfo: { hasNextPage: true, endCursor: "cursor_2" },
          },
        },
      },
    }))).toMatchObject({
      account: "fixture-user",
      nextCursor: "cursor_2",
      repositories: [{
        slug: "acme/api",
        defaultBranch: "main",
        pushedAt: "2026-07-24T12:00:00.000Z",
      }],
    });
    expect(() => parseGitHubRepositoryCatalogPage(JSON.stringify({
      data: {
        viewer: {
          login: "fixture-user",
          repositories: {
            nodes: [{
              nameWithOwner: "attacker/other",
              description: "",
              isPrivate: false,
              url: "https://github.com/acme/api",
              pushedAt: "2026-07-24T12:00:00.000Z",
              viewerPermission: "READ",
            }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    }))).toThrow(/does not match/i);
  });

  it("validates authenticated identity and broker-authorized repository resolution", async () => {
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      if (args[0] === "api") return { stdout: "example-user\n", stderr: "" };
      return {
        stdout: JSON.stringify({
          nameWithOwner: "acme/api",
          url: "https://github.com/acme/api",
          sshUrl: "git@github.com:acme/api.git",
          defaultBranchRef: { name: "trunk" },
        }),
        stderr: "",
      };
    });
    await expect(adapter.probeAuthentication()).resolves.toMatchObject({
      authenticated: true,
      accountLabel: "example-user",
    });
    await expect(adapter.resolveRepository(
      { adapterId: "github" },
      { slug: "acme/api", defaultBranch: "main" },
    )).resolves.toMatchObject({
      slug: "acme/api",
      cloneUrl: "https://github.com/acme/api.git",
      defaultBranch: "trunk",
    });

    const mismatched = new GitHubProviderAdapter(async () => ({
      stdout: JSON.stringify({
        nameWithOwner: "attacker/other",
        url: "https://github.com/attacker/other",
        defaultBranchRef: { name: "main" },
      }),
      stderr: "",
    }));
    await expect(mismatched.resolveRepository(
      { adapterId: "github" },
      { slug: "acme/api" },
    )).rejects.toThrow(/different repository/i);
  });

  it("recovers an issue operation from the non-indexed API fallback without a duplicate write", async () => {
    const calls: string[][] = [];
    const incident = testIncident();
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      calls.push(args);
      if (args[0] === "issue" && args[1] === "list") {
        return { stdout: "[]", stderr: "" };
      }
      if (args[0] === "api") {
        return {
          stdout: JSON.stringify([{
            number: 42,
            title: incident.title,
            html_url: "https://github.com/acme/api/issues/42",
            state: "open",
            body: "<!-- faultline-operation:job-issue -->",
            created_at: "2026-07-24T12:00:00.000Z",
          }]),
          stderr: "",
        };
      }
      throw new Error(`Unexpected provider write: ${args.join(" ")}`);
    });
    await expect(adapter.createIssue(
      incident,
      { adapterId: "github" },
      "job:issue",
    )).resolves.toMatchObject({ externalId: "42" });
    expect(calls.some((args) => args[0] === "issue" && args[1] === "create")).toBe(false);
  });

  it("creates and then updates the maintained investigation comment", async () => {
    const writes: Array<{ method: string; target: string; body: unknown }> = [];
    let existing = false;
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      if (args[0] === "api" && args.includes("--input")) {
        const bodyFile = args[args.indexOf("--input") + 1]!;
        writes.push({
          method: args[args.indexOf("--method") + 1]!,
          target: args[args.indexOf("--method") + 2]!,
          body: JSON.parse(await readFile(bodyFile, "utf8")),
        });
        existing = true;
        return {
          stdout: JSON.stringify({
            id: 441,
            html_url:
              "https://github.com/acme/api/issues/42#issuecomment-441",
          }),
          stderr: "",
        };
      }
      if (args[0] === "api") {
        return {
          stdout: existing ? `[]\n${JSON.stringify([{
            id: 441,
            html_url:
              "https://github.com/acme/api/issues/42#issuecomment-441",
            body:
              "prior report\n\n<!-- faultline-operation:job-investigation -->",
          }])}` : "[]\n[]",
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });
    const request = {
      incident: testIncident(),
      binding: { adapterId: "github" as const },
      reference: {
        organizationId: "org_test",
        adapterId: "github" as const,
        kind: "issue" as const,
        externalId: "42",
        url: "https://github.com/acme/api/issues/42",
        status: "CLOSED",
      },
      operationKey: "job:investigation",
      body: "## Root cause\n\nConnection refused.",
    };

    await expect(adapter.upsertIssueComment(request)).resolves.toMatchObject({
      externalId: "441",
    });
    await expect(adapter.upsertIssueComment({
      ...request,
      body: "## Root cause\n\nRetry classification was incomplete.",
    })).resolves.toMatchObject({ externalId: "441" });

    expect(writes.map((write) => write.method)).toEqual(["POST", "PATCH"]);
    expect(writes[0]?.body).toEqual({
      body: expect.stringContaining("Connection refused."),
    });
    expect(writes[1]?.target)
      .toBe("repos/acme/api/issues/comments/441");
    expect(JSON.stringify(writes)).toContain(
      "<!-- faultline-operation:job-investigation -->",
    );
    expect(writes).toHaveLength(2);
  });

  it("fails closed when one operation marker resolves to multiple objects", async () => {
    const marker = "<!-- faultline-operation:job-issue -->";
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      if (args[0] === "issue" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            issueValue(41, marker),
            issueValue(42, marker),
          ]),
          stderr: "",
        };
      }
      return { stdout: "[]", stderr: "" };
    });
    await expect(adapter.findOperationReference(
      testIncident(),
      { adapterId: "github" },
      "job:issue",
      "issue",
    )).rejects.toThrow(/ambiguous/i);
  });

  it("publishes an explicitly based pull request and validates the returned object", async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    let publishedBody = "";
    const execute: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (command === "git") return { stdout: "", stderr: "" };
      if (args[0] === "pr" && args[1] === "create") {
        const bodyFile = args[args.indexOf("--body-file") + 1];
        publishedBody = await readFile(bodyFile!, "utf8");
        return { stdout: "https://github.com/acme/api/pull/77\n", stderr: "" };
      }
      return { stdout: "[]", stderr: "" };
    };
    const adapter = new GitHubProviderAdapter(execute);
    await expect(adapter.publishChange({
      incident: testIncident(),
      binding: { adapterId: "github" },
      branch: "faultline/job-77",
      baseBranch: "trunk",
      title: "Fix checkout",
      body: "Verified change with ghp_abcdefghijklmnopqrstuvwxyz123456",
      workingDirectory: process.cwd(),
      operationKey: "job:change",
    })).resolves.toMatchObject({ externalId: "77", status: "OPEN" });
    const create = calls.find((call) =>
      call.command === "gh" && call.args[0] === "pr" && call.args[1] === "create");
    expect(create?.args).toEqual(expect.arrayContaining(["--base", "trunk"]));
    expect(create?.args).toContain("--body-file");
    expect(create?.args).not.toContain("--body");
    expect(publishedBody).toContain("faultline-operation:job-change");
    expect(publishedBody).toContain("[redacted-token]");
    expect(publishedBody).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    const bodyFile = create!.args[create!.args.indexOf("--body-file") + 1]!;
    await expect(stat(bodyFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports merged reference status and rejects unsafe checkout destinations", async () => {
    let invocations = 0;
    const adapter = new GitHubProviderAdapter(async () => {
      invocations += 1;
      return {
        stdout: JSON.stringify({
          number: 7,
          title: "Fix checkout",
          html_url: "https://github.com/acme/api/pull/7",
          state: "closed",
          merged_at: "2026-07-24T12:00:00.000Z",
        }),
        stderr: "",
      };
    });
    await expect(adapter.getReferenceStatus({
      organizationId: "org_test",
      adapterId: "github",
      kind: "pull-request",
      externalId: "7",
      url: "https://github.com/acme/api/pull/7",
      status: "OPEN",
    }, { adapterId: "github" }, { slug: "acme/api" })).resolves.toMatchObject({
      status: "MERGED",
    });
    await expect(adapter.materializeCheckout({
      slug: "acme/api",
      cloneUrl: "https://github.com/acme/api.git",
      webUrl: "https://github.com/acme/api",
      defaultBranch: "main",
    }, "../outside")).rejects.toThrow(/absolute station path/i);
    expect(invocations).toBe(1);
  });

  it("rejects malformed or cross-repository creation output", async () => {
    const incident = testIncident();
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      if (args[0] === "issue" && args[1] === "create") {
        return { stdout: "https://github.com/attacker/other/issues/1\n", stderr: "" };
      }
      return { stdout: "[]", stderr: "" };
    });
    await expect(adapter.createIssue(
      incident,
      { adapterId: "github" },
      "job:new-issue",
    )).rejects.toThrow(/authorized repository/i);
  });

  it.each([undefined, "b".repeat(40)])("accepts an unpublished or externally advanced branch: %s", async (remoteHead) => {
    const adapter = new GitHubProviderAdapter(async (command) => ({
      stdout: command === "git" ? remoteHead ? `${remoteHead}\trefs/heads/faultline/job-1\n` : "" : "[]",
      stderr: "",
    }));
    await expect(adapter.auditWrites({
      incident: testIncident(),
      binding: { adapterId: "github" },
      repository: { slug: "acme/api" },
      branch: "faultline/job-1",
      expectedRemoteHead: "a".repeat(40),
      startedAt: "2026-07-24T12:00:00.000Z",
      recordedReferences: [],
      workingDirectory: process.cwd(),
    })).resolves.toMatchObject({
      passed: true,
      remoteHead,
      unexplainedCommits: [],
    });
  });
});

function publishedBranchFixture(overrides: Record<string, unknown> = {}, status = "", count = 1) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const branch = "faultline/payroll";
  const pr = {
    number: 50, title: "Payroll fix", url: "https://github.com/acme/api/pull/50", state: "OPEN",
    headRefOid: "a".repeat(40), headRefName: branch, baseRefName: "main", isCrossRepository: false,
    ...overrides,
  };
  const adapter = new GitHubProviderAdapter(async (command, args) => {
    calls.push({ command, args });
    if (command === "git") return { stdout: args[0] === "branch" ? branch
      : args[0] === "rev-parse" ? "a".repeat(40) : args[0] === "status" ? status : "", stderr: "" };
    return { stdout: JSON.stringify(args.includes("--head") ? Array.from({ length: count }, () => pr) : []), stderr: "" };
  });
  return { adapter, calls, input: {
    incident: testIncident(), binding: { adapterId: "github" as const },
    branch, baseBranch: "main", workingDirectory: process.cwd(),
  } };
}

function issueValue(number: number, body: string) {
  return {
    number,
    title: "Checkout failure",
    url: `https://github.com/acme/api/issues/${number}`,
    state: "OPEN",
    body,
  };
}

function testIncident(): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_github",
    organizationId: "org_test",
    correlationId: "cor_github",
    traceId: "trace_github",
    fingerprint: "github-fingerprint",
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
