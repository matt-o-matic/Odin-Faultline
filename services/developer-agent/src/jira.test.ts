import { readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { Incident } from "@faultline/contracts";
import {
  parseJiraCreatedWorkItem,
  parseJiraWorkItems,
  validateJiraBinding,
} from "./jira-response.js";
import { JiraTrackerAdapter } from "./jira.js";
import type { CommandRunner } from "./process.js";

const binding = {
  adapterId: "jira" as const,
  projectKey: "OPS",
  baseUrl: "https://example.atlassian.net",
};
const identity = validateJiraBinding(binding);

describe("Jira response boundary", () => {
  it("normalizes bounded Atlassian CLI search output", () => {
    const items = parseJiraWorkItems(JSON.stringify({
      issues: [{
        key: "OPS-42",
        self: "https://example.atlassian.net/rest/api/3/issue/OPS-42",
        fields: {
          summary: "Checkout fails after timeout",
          status: { name: "Open" },
          created: "2026-07-24T12:00:00.000Z",
          description: {
            type: "doc",
            content: [{
              type: "paragraph",
              content: [{ type: "text", text: "faultline:abc" }],
            }],
          },
        },
        future: { tolerated: true },
      }],
      vendorAddition: true,
    }), identity);

    expect(items).toEqual([{
      key: "OPS-42",
      summary: "Checkout fails after timeout",
      status: "Open",
      description: "faultline:abc",
      url: "https://example.atlassian.net/browse/OPS-42",
      createdAt: "2026-07-24T12:00:00.000Z",
    }]);
  });

  it("accepts documented alternate collection wrappers but rejects malformed output", () => {
    expect(parseJiraWorkItems(JSON.stringify({
      values: [{
        key: "OPS-1",
        summary: "One",
        status: "Done",
        extra: {},
      }],
    }), identity)[0]?.key).toBe("OPS-1");
    expect(() => parseJiraWorkItems("not-json", identity)).toThrow("invalid JSON");
    expect(() => parseJiraWorkItems("{}", identity)).toThrow("unsupported JSON shape");
    expect(() => parseJiraWorkItems(JSON.stringify({ issues: [{}] }), identity)).toThrow("omitted or invalidated key");
  });

  it("rejects cross-project and cross-site provider objects", () => {
    expect(() => parseJiraWorkItems(JSON.stringify([{
      key: "OTHER-1",
      summary: "Wrong project",
      status: "Open",
    }]), identity)).toThrow("outside the broker-authorized project");
    expect(() => parseJiraWorkItems(JSON.stringify([{
      key: "OPS-1",
      summary: "Wrong site",
      status: "Open",
      self: "https://attacker.invalid/rest/api/3/issue/OPS-1",
    }]), identity)).toThrow("outside the configured site");
  });

  it("validates the configured Jira project and HTTPS site origin", () => {
    expect(validateJiraBinding(binding)).toEqual({
      project: "OPS",
      baseUrl: "https://example.atlassian.net",
    });
    expect(() => validateJiraBinding({
      ...binding,
      projectKey: "OPS OR project = OTHER",
    })).toThrow("valid project key");
    expect(() => validateJiraBinding({
      ...binding,
      baseUrl: "https://user:secret@example.atlassian.net/path",
    })).toThrow("without credentials or a path");
  });

  it("parses exactly one created work item and validates its identity", () => {
    expect(parseJiraCreatedWorkItem(
      JSON.stringify({
        key: "OPS-55",
        self: "https://example.atlassian.net/rest/api/3/issue/OPS-55",
        future: true,
      }),
      identity,
    )).toEqual({
      key: "OPS-55",
      url: "https://example.atlassian.net/browse/OPS-55",
    });
    expect(() => parseJiraCreatedWorkItem(
      JSON.stringify([{ key: "OPS-1" }, { key: "OPS-2" }]),
      identity,
    )).toThrow("ambiguous");
  });
});

describe("Jira tracker adapter", () => {
  it("finds exact fingerprint markers and sanitizes semantic title terms", async () => {
    const title = "Checkout failure $(touch SHOULD_NOT_EXIST)";
    const searchAdapter = (markerMatch: boolean) => {
      const calls: string[][] = [];
      let search = 0;
      const adapter = new JiraTrackerAdapter(async (command, args) => {
        expect(command).toBe("acli");
        calls.push(args);
        if (args.includes("search")) search += 1;
        return {
          stdout: markerMatch && args.includes("search") && search === 1
            ? jiraItems([jiraItem("OPS-42", "Checkout failure", "faultline:fingerprint-test")])
            : "[]",
          stderr: "",
        };
      });
      return { adapter, calls };
    };

    const marker = searchAdapter(true);
    await expect(marker.adapter.searchDuplicates(testIncident(title), binding)).resolves.toMatchObject({
      outcome: "confident",
      reference: { externalId: "OPS-42" },
      confidence: 1,
    });

    // Without a marker match the adapter falls back to a summary search built from the title.
    const fallback = searchAdapter(false);
    await expect(fallback.adapter.searchDuplicates(testIncident(title), binding))
      .resolves.toEqual({ outcome: "none" });
    const titleSearch = fallback.calls.find((args) =>
      args.includes("search") && args[args.indexOf("--jql") + 1]?.includes("summary ~"));
    const titleQuery = titleSearch?.[titleSearch.indexOf("--jql") + 1] ?? "";
    expect(titleQuery).toContain("project =");
    expect(titleQuery).toContain("checkout");
    expect(titleQuery).toContain("touch");
    expect(titleQuery).not.toContain("$(");
  });

  it("fails closed when one operation identity resolves to multiple work items", async () => {
    const marker = "faultline-operation:job-1-issue";
    const adapter = new JiraTrackerAdapter(async () => ({
      stdout: jiraItems([
        jiraItem("OPS-1", "One", marker),
        jiraItem("OPS-2", "Two", marker),
      ]),
      stderr: "",
    }));
    await expect(adapter.findOperationReference(
      testIncident(),
      binding,
      "job-1:issue",
      "issue",
    )).rejects.toThrow("ambiguous");
  });

  it("uses a restricted temporary description file and removes it after creation", async () => {
    const calls: string[][] = [];
    let descriptionPath = "";
    let descriptionDuringCall = "";
    const adapter = new JiraTrackerAdapter(async (command, args) => {
      expect(command).toBe("acli");
      calls.push(args);
      if (args.includes("create")) {
        descriptionPath = args[args.indexOf("--description-file") + 1]!;
        descriptionDuringCall = await readFile(descriptionPath, "utf8");
        return {
          stdout: JSON.stringify({
            key: "OPS-43",
            self: "https://example.atlassian.net/rest/api/3/issue/OPS-43",
          }),
          stderr: "",
        };
      }
      return { stdout: "[]", stderr: "" };
    });
    const incident = testIncident();
    incident.error.stack = "Authorization: Bearer station-secret";
    const issue = await adapter.createIssue(
      incident,
      binding,
      "job-2:issue",
    );

    expect(issue).toMatchObject({
      adapterId: "jira",
      externalId: "OPS-43",
      url: "https://example.atlassian.net/browse/OPS-43",
    });
    expect(descriptionDuringCall).toContain("faultline-operation:job-2-issue");
    expect(descriptionDuringCall).not.toContain("station-secret");
    const createArgs = calls.find((args) => args.includes("create"))!;
    expect(createArgs).toContain("--description-file");
    expect(createArgs).not.toContain("--description");
    expect(createArgs.join(" ")).not.toContain("station-secret");
    await expect(stat(descriptionPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("recovers a recent operation when indexed search has not caught up", async () => {
    let searches = 0;
    const adapter = new JiraTrackerAdapter(async (_command, args) => {
      if (args.includes("search")) searches += 1;
      return {
        stdout: args.includes("search") && searches === 2
          ? jiraItems([jiraItem(
              "OPS-77",
              "Recovered",
              "faultline-operation:job-7-issue",
            )])
          : "[]",
        stderr: "",
      };
    });
    await expect(adapter.findOperationReference(
      testIncident(),
      binding,
      "job-7:issue",
      "issue",
    )).resolves.toMatchObject({ externalId: "OPS-77" });
    expect(searches).toBe(2);
  });

  it("refreshes reference state and returns unavailable for invalid identities", async () => {
    const adapter = new JiraTrackerAdapter(async () => ({
      stdout: jiraItems([jiraItem("OPS-8", "Current", "", {
        status: "Done",
      })]),
      stderr: "",
    }));
    const repository = testIncident().error.repository!;
    await expect(adapter.getReferenceStatus({
      organizationId: "org_test",
      adapterId: "jira",
      kind: "work-item",
      externalId: "OPS-8",
      url: "https://example.atlassian.net/browse/OPS-8",
      status: "Open",
    }, binding, repository)).resolves.toMatchObject({
      externalId: "OPS-8",
      status: "UNCONFIRMED",
    });
    await expect(adapter.getReferenceStatus({
      organizationId: "org_test",
      adapterId: "jira",
      kind: "work-item",
      externalId: "OTHER-8",
      url: "https://example.atlassian.net/browse/OTHER-8",
      status: "Open",
    }, binding, repository)).resolves.toBeUndefined();
  });

  it("does not search the Jira project during a publication audit", async () => {
    const adapter = new JiraTrackerAdapter(async () => {
      throw new Error("No Jira lookup is needed without a linked work item.");
    });
    const incident = testIncident();
    const audit = await adapter.auditWrites({
      incident,
      binding,
      repository: incident.error.repository!,
      branch: "faultline/test",
      startedAt: "2026-07-24T12:00:00.000Z",
      recordedReferences: [],
      workingDirectory: "C:/worktree",
    });
    expect(audit).toMatchObject({
      passed: true,
      unexplainedReferences: [],
      unexplainedCommits: [],
    });
  });

  it("uses only the Atlassian CLI and bounded fixed arguments", async () => {
    const calls: Array<{
      command: string;
      args: string[];
      options?: { timeoutMs?: number; maxBuffer?: number };
    }> = [];
    const execute: CommandRunner = async (command, args, options) => {
      calls.push({ command, args, options });
      return {
        stdout: args.includes("status")
          ? "Authenticated to example.atlassian.net\n"
          : "[]",
        stderr: "",
      };
    };
    const adapter = new JiraTrackerAdapter(execute);
    await expect(adapter.probeAuthentication()).resolves.toMatchObject({
      authenticated: true,
    });
    await expect(adapter.searchDuplicates(testIncident(), binding))
      .resolves.toEqual({ outcome: "none" });
    expect(calls.every((call) => call.command === "acli")).toBe(true);
    expect(calls.every((call) =>
      (call.options?.maxBuffer ?? 0) <= 8 * 1024 * 1024)).toBe(true);
    expect(calls.some((call) => call.args.join(" ")
      === "jira auth switch --site example.atlassian.net")).toBe(true);
  });

  it("does not treat an empty or negative status response as authenticated", async () => {
    const empty = new JiraTrackerAdapter(async () => ({
      stdout: "",
      stderr: "",
    }));
    const negative = new JiraTrackerAdapter(async () => ({
      stdout: "No accounts are authenticated. Run login.",
      stderr: "",
    }));
    await expect(empty.probeAuthentication()).resolves.toMatchObject({
      authenticated: false,
    });
    await expect(negative.probeAuthentication()).resolves.toMatchObject({
      authenticated: false,
    });
  });
});

function jiraItem(
  key: string,
  summary: string,
  description: string,
  options: { status?: string; created?: string } = {},
) {
  return {
    key,
    self: `https://example.atlassian.net/rest/api/3/issue/${key}`,
    fields: {
      summary,
      status: { name: options.status ?? "Open" },
      description,
      created: options.created,
    },
  };
}

function jiraItems(items: unknown[]): string {
  return JSON.stringify({ issues: items });
}

function testIncident(title = "Checkout failure"): Incident {
  const occurredAt = "2026-07-24T12:00:00.000Z";
  return {
    id: "inc_test",
    organizationId: "org_test",
    correlationId: "cor_test",
    traceId: "trace_test",
    fingerprint: "fingerprint-test",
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
      repository: { slug: "acme/api", defaultBranch: "main" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [],
  };
}
