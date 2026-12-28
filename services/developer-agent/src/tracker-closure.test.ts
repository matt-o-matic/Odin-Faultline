import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { IncidentSchema, type ProviderObjectReference } from "@faultline/contracts";
import { GitHubProviderAdapter } from "./github.js";
import { JiraTrackerAdapter } from "./jira.js";
import { AzureDevOpsTrackerAdapter } from "./azure-devops.js";

const incident = IncidentSchema.parse({
  id: "inc_closure", organizationId: "org_test", correlationId: "cor_test", traceId: "trace_test",
  fingerprint: "closure", state: "active", status: "investigating", severity: "error", title: "Failure",
  error: {
    organizationId: "org_test", source: "flat-file", service: "api", environment: "production",
    severity: "error", message: "Failure", occurredAt: "2026-09-19T00:00:00Z",
    repository: { slug: "acme/api", defaultBranch: "main" }, attributes: {},
  },
  occurrences: 1, firstSeenAt: "2026-09-19T00:00:00Z", lastSeenAt: "2026-09-19T00:00:00Z", timeline: [],
});
const githubReference: ProviderObjectReference = {
  organizationId: "org_test", adapterId: "github", kind: "issue", externalId: "42",
  url: "https://github.com/acme/api/issues/42", status: "OPEN",
};
const jiraBinding = { adapterId: "jira" as const, projectKey: "OPS", baseUrl: "https://example.atlassian.net", closeStatus: "Released" };
const jiraReference: ProviderObjectReference = {
  organizationId: "org_test", adapterId: "jira", kind: "work-item", externalId: "OPS-42",
  url: "https://example.atlassian.net/browse/OPS-42", status: "Open",
};

describe("linked tracker closure", () => {
  it("closes a validated GitHub issue and reads back its state", async () => {
    const calls: string[][] = [];
    let closed = false;
    const adapter = new GitHubProviderAdapter(async (_command, args) => {
      calls.push(args);
      if (args[0] === "issue") closed = true;
      return { stdout: JSON.stringify({ number: 42, title: "Failure", html_url: githubReference.url, state: closed ? "closed" : "open" }), stderr: "" };
    });
    const input = { incident, binding: { adapterId: "github" as const }, reference: githubReference, operationKey: "job:merged" };
    await expect(adapter.closeIssue(input)).resolves.toMatchObject({ status: "CLOSED" });
    await adapter.closeIssue(input);
    expect(calls.filter((args) => args[0] === "issue")).toEqual([
      ["issue", "close", "42", "--repo", "acme/api", "--reason", "completed"],
    ]);
  });

  it("rejects another tenant before any GitHub mutation", async () => {
    const adapter = new GitHubProviderAdapter(async () => { throw new Error("Unexpected command"); });
    await expect(adapter.closeIssue({
      incident, binding: { adapterId: "github" }, reference: { ...githubReference, organizationId: "org_other" }, operationKey: "job:merged",
    })).rejects.toThrow(/tenant/);
  });

  it("uses the configured Jira transition and confirms the done category for custom status names", async () => {
    const calls: string[][] = [];
    let closed = false;
    const adapter = new JiraTrackerAdapter(async (_command, args) => {
      calls.push(args);
      if (args.includes("transition")) closed = true;
      return { stdout: JSON.stringify([{ key: "OPS-42", fields: {
        summary: "Failure", status: { name: closed ? "Released" : "Open", statusCategory: { key: closed ? "done" : "new" } },
      } }]), stderr: "" };
    });
    const input = { incident, binding: jiraBinding, reference: jiraReference, operationKey: "job:merged" };
    await expect(adapter.closeIssue(input)).resolves.toMatchObject({ status: "DONE" });
    await adapter.closeIssue(input);
    expect(calls.filter((args) => args.includes("transition"))).toEqual([
      ["jira", "workitem", "transition", "--key", "OPS-42", "--status", "Released", "--yes", "--json"],
    ]);
  });

  it("does not guess a Jira transition or claim completion from a nonterminal workflow status", async () => {
    const calls: string[][] = [];
    const adapter = new JiraTrackerAdapter(async (_command, args) => {
      calls.push(args);
      return { stdout: JSON.stringify([{ key: "OPS-42", fields: { summary: "Failure", status: { name: "DONE", statusCategory: { key: "new" } } } }]), stderr: "" };
    });
    const input = { incident, reference: jiraReference, operationKey: "job:merged" };
    await expect(adapter.closeIssue({ ...input, binding: { ...jiraBinding, closeStatus: undefined } })).rejects.toThrow(/Configure.*completion status/);
    expect(calls.some((args) => args.includes("transition"))).toBe(false);
    await expect(adapter.closeIssue({ ...input, binding: jiraBinding })).rejects.toThrow(/not confirmed/);
  });

  it("upserts one Jira merge comment across retry using a marker and a temporary body file", async () => {
    let comments: Array<{ id: string; body: string }> = [];
    const writes: string[] = [];
    const adapter = new JiraTrackerAdapter(async (_command, args) => {
      if (args.includes("create") || args.includes("update")) {
        writes.push(args[3]!);
        comments = [{ id: "11", body: await readFile(args[args.indexOf("--body-file") + 1]!, "utf8") }];
      }
      return { stdout: JSON.stringify(comments), stderr: "" };
    });
    const input = { incident, binding: jiraBinding, reference: jiraReference, operationKey: "job:merged", body: "Merged PR https://github.com/acme/api/pull/84" };
    await expect(adapter.upsertIssueComment(input)).resolves.toMatchObject({ externalId: "11" });
    await adapter.upsertIssueComment(input);
    await adapter.upsertIssueComment({ ...input, body: "Updated merge result" });
    expect(writes).toEqual(["create", "update"]);
    expect(comments[0]!.body).toContain("faultline-operation:job-merged");
  });

  it("rejects a Jira item from another site before any provider command", async () => {
    const adapter = new JiraTrackerAdapter(async () => { throw new Error("Unexpected command"); });
    await expect(adapter.closeIssue({
      incident, binding: jiraBinding, reference: { ...jiraReference, url: "https://other.atlassian.net/browse/OPS-42" }, operationKey: "job:merged",
    })).rejects.toThrow(/configured tenant, site, and project/);
  });

  it("passes the job authority to Azure DevOps and rejects substituted work item URLs", async () => {
    const item = { id: 70, revision: 1, url: "https://dev.azure.com/acme/API/_workitems/edit/70", state: "Active", title: "Failure" };
    const calls: Record<string, unknown>[] = [];
    const adapter = new AzureDevOpsTrackerAdapter(async (_path, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      return Response.json({ item: { ...item, state: body.operation === "close" ? "Shipped" : "Active" }, closed: body.operation === "close" });
    });
    const input = {
      jobId: "job_authority", incident, binding: { adapterId: "azure-devops" as const, registrationId: "registration", projectKey: "API" },
      reference: { organizationId: "org_test", adapterId: "azure-devops" as const, kind: "work-item" as const, externalId: "70", url: item.url, status: "Active" }, operationKey: "job:merged",
    };
    await expect(adapter.closeIssue(input)).resolves.toMatchObject({ status: "CLOSED" });
    expect(calls.find((call) => call.operation === "close")).toMatchObject({ jobId: "job_authority", id: 70 });
    await expect(adapter.closeIssue({ ...input, reference: { ...input.reference, url: "https://dev.azure.com/other/API/_workitems/edit/70" } })).rejects.toThrow(/different work item/);
  });
});
