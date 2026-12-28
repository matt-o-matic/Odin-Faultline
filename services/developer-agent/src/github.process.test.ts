import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Incident } from "@faultline/contracts";
import { GitHubProviderAdapter } from "./github.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("GitHub CLI process boundary", () => {
  it("uses fixed argument arrays through an executable without shell interpretation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-fake-gh-"));
    temporaryDirectories.push(directory);
    const executable = join(directory, "gh");
    const logPath = join(directory, "calls.ndjson");
    const injectedPath = join(directory, "SHOULD_NOT_EXIST");
    await writeFile(executable, fakeGhScript(), "utf8");
    await chmod(executable, 0o755);

    const priorPath = process.env.PATH;
    const priorLog = process.env.FAULTLINE_FAKE_GH_LOG;
    process.env.PATH = `${directory}${delimiter}${priorPath ?? ""}`;
    process.env.FAULTLINE_FAKE_GH_LOG = logPath;
    try {
      const adapter = new GitHubProviderAdapter();
      await expect(adapter.probeAuthentication()).resolves.toMatchObject({
        authenticated: true,
        accountLabel: "fixture-user",
      });
      await expect(adapter.resolveRepository(
        { adapterId: "github" },
        { slug: "acme/api" },
      )).resolves.toMatchObject({ slug: "acme/api", defaultBranch: "main" });
      await expect(adapter.searchDuplicates(
        testIncident(`Checkout failure $(touch ${injectedPath})`),
        { adapterId: "github" },
      )).resolves.toEqual({ outcome: "none" });
      await expect(adapter.upsertIssueComment({
        incident: testIncident("Checkout failure"),
        binding: { adapterId: "github" },
        reference: {
          organizationId: "org_test",
          adapterId: "github",
          kind: "issue",
          externalId: "42",
          url: "https://github.com/acme/api/issues/42",
          status: "OPEN",
        },
        operationKey: "job:investigation",
        body: "No matching comment exists yet.",
      })).resolves.toMatchObject({ externalId: "441" });
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      if (priorLog === undefined) delete process.env.FAULTLINE_FAKE_GH_LOG;
      else process.env.FAULTLINE_FAKE_GH_LOG = priorLog;
    }

    const calls = (await readFile(logPath, "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual(expect.arrayContaining([
      ["api", "--method", "GET", "user", "--jq", ".login"],
      ["repo", "view", "acme/api", "--json", "nameWithOwner,url,sshUrl,defaultBranchRef"],
    ]));
    const titleSearch = calls.find((args) =>
      args[0] === "issue" && args.includes("--search") && args.some((value) => value.endsWith("in:title")));
    expect(titleSearch?.join(" ")).toContain("checkout failure touch");
    expect(titleSearch?.join(" ")).not.toContain("$(");
    const paginatedApi = calls.find((args) =>
      args[0] === "api" && args.includes("repos/acme/api/issues/42/comments"));
    expect(paginatedApi).toEqual(expect.arrayContaining(["--paginate", "--jq", "."]));
    expect(paginatedApi).not.toContain("--slurp");
    await expect(stat(injectedPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function fakeGhScript(): string {
  return `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAULTLINE_FAKE_GH_LOG, JSON.stringify(args) + "\\n");
if (args.includes("--slurp")) {
  process.stderr.write("unknown flag: --slurp\\n");
  process.exit(1);
} else if (args[0] === "api" && args.includes("user")) {
  process.stdout.write("fixture-user\\n");
} else if (args[0] === "api" && args.includes("repos/acme/api/issues/42/comments") && args.includes("--input")) {
  process.stdout.write(JSON.stringify({
    id: 441,
    html_url: "https://github.com/acme/api/issues/42#issuecomment-441"
  }));
} else if (args[0] === "api" && args.includes("repos/acme/api/issues/42/comments")) {
  if (!args.includes("--paginate") || args[args.indexOf("--jq") + 1] !== ".") process.exit(2);
  process.stdout.write("[]\\n[]\\n");
} else if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({
    nameWithOwner: "acme/api",
    url: "https://github.com/acme/api",
    defaultBranchRef: { name: "main" }
  }));
} else {
  process.stdout.write("[]");
}
`;
}

function testIncident(title: string): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_process",
    organizationId: "org_test",
    correlationId: "cor_process",
    traceId: "trace_process",
    fingerprint: "process-fingerprint",
    state: "active",
    status: "investigating",
    severity: "error",
    title,
    error: {
      organizationId: "org_test",
      source: "flat-file",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: title,
      occurredAt,
      repository: { slug: "acme/api" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}
