import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Incident } from "@faultline/contracts";
import { JiraTrackerAdapter } from "./jira.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("Jira CLI process boundary", () => {
  it("uses fixed arguments and description files without shell interpretation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-fake-acli-"));
    temporaryDirectories.push(directory);
    const executable = join(directory, "acli");
    const logPath = join(directory, "calls.ndjson");
    const injectedPath = join(directory, "SHOULD_NOT_EXIST");
    await writeFile(executable, fakeAcliScript(), "utf8");
    await chmod(executable, 0o755);

    const priorPath = process.env.PATH;
    const priorLog = process.env.FAULTLINE_FAKE_ACLI_LOG;
    process.env.PATH = `${directory}${delimiter}${priorPath ?? ""}`;
    process.env.FAULTLINE_FAKE_ACLI_LOG = logPath;
    try {
      const adapter = new JiraTrackerAdapter();
      const binding = {
        adapterId: "jira" as const,
        projectKey: "OPS",
        baseUrl: "https://example.atlassian.net",
      };
      await expect(adapter.probeAuthentication()).resolves.toMatchObject({
        authenticated: true,
      });
      const incident = testIncident(
        `Checkout failure $(touch ${injectedPath})`,
      );
      await expect(adapter.searchDuplicates(incident, binding))
        .resolves.toEqual({ outcome: "none" });
      await expect(adapter.createIssue(incident, binding, "job-process:issue"))
        .resolves.toMatchObject({ externalId: "OPS-88" });
    } finally {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      if (priorLog === undefined) delete process.env.FAULTLINE_FAKE_ACLI_LOG;
      else process.env.FAULTLINE_FAKE_ACLI_LOG = priorLog;
    }

    const calls = (await readFile(logPath, "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual(expect.arrayContaining([
      ["jira", "auth", "status"],
    ]));
    const titleSearch = calls.find((args) =>
      args.includes("search")
      && args[args.indexOf("--jql") + 1]?.includes("summary"));
    const titleQuery = titleSearch?.[titleSearch.indexOf("--jql") + 1] ?? "";
    expect(titleQuery).toContain("checkout");
    expect(titleQuery).toContain("failure");
    expect(titleQuery).toContain("touch");
    expect(titleQuery).not.toContain("$(");
    const create = calls.find((args) => args.includes("create"));
    expect(create).toContain("--description-file");
    expect(create).not.toContain("--description");
    expect(create?.join(" ")).not.toContain("station-secret");
    await expect(stat(injectedPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function fakeAcliScript(): string {
  return `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAULTLINE_FAKE_ACLI_LOG, JSON.stringify(args) + "\\n");
if (args.includes("status")) {
  process.stdout.write("Authenticated fixture Jira account\\n");
} else if (args.includes("create")) {
  process.stdout.write(JSON.stringify({
    key: "OPS-88",
    self: "https://example.atlassian.net/rest/api/3/issue/OPS-88"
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
      stack: "Authorization: Bearer station-secret",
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
