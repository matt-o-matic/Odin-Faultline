import { afterEach, describe, expect, it, vi } from "vitest";
import { AzureDevOpsClient } from "./client.js";

describe("Azure DevOps client", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the fixed cloud host, PAT basic auth, targeted fields, and normalized tags", async () => {
    const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      id: 7,
      rev: 1,
      url: "https://dev.azure.com/acme/_apis/wit/workItems/7",
      _links: { html: { href: "https://dev.azure.com/acme/payments/_workitems/edit/7" } },
      fields: {
        "System.Title": "Payment failure",
        "System.Description": "<p>Evidence</p>",
        "System.WorkItemType": "Issue",
        "System.State": "New",
        "System.Tags": "faultline; Payments",
        "System.ChangedDate": "2026-08-13T12:00:00.000Z",
        "System.CreatedDate": "2026-08-13T12:00:00.000Z",
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new AzureDevOpsClient({ organization: "acme", pat: "secret", fetch: request as typeof fetch });
    const item = await client.createWorkItem({
      project: "payments",
      type: "Issue",
      title: "Payment failure",
      description: "Evidence",
      tags: ["faultline", "Payments", "faultline"],
    });

    expect(item.tags).toEqual(["faultline", "Payments"]);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://dev.azure.com/acme/payments/_apis/wit/workitems/$Issue?api-version=7.1");
    expect((init?.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from(":secret").toString("base64")}`);
    expect(String(init?.body)).toContain('"/fields/System.Tags","value":"faultline; Payments"');
  });

  it("merges new tags into an existing work item and skips the write when nothing changes", async () => {
    const workItem = (tags: string) => ({
      id: 70,
      rev: 7,
      url: "https://dev.azure.com/acme/_apis/wit/workItems/70",
      fields: {
        "System.Title": "Portal access",
        "System.WorkItemType": "Issue",
        "System.State": "Doing",
        "System.Tags": tags,
        "System.ChangedDate": "2026-08-13T12:00:00.000Z",
        "System.CreatedDate": "2026-08-13T12:00:00.000Z",
      },
    });
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        value: [workItem("portal")],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(
        workItem("portal; faultline"),
      ), { status: 200 }));
    const client = new AzureDevOpsClient({
      organization: "acme",
      pat: "secret",
      fetch: request as typeof fetch,
    });

    const updated = await client.applyTags("payments", 70, ["faultline", "portal"]);

    expect(updated.tags).toEqual(["portal", "faultline"]);
    expect(request).toHaveBeenCalledTimes(2);
    const [url, init] = request.mock.calls[1]!;
    expect(url).toBe("https://dev.azure.com/acme/payments/_apis/wit/workitems/70?api-version=7.1");
    expect(init?.method).toBe("PATCH");
    expect(String(init?.body)).toContain('"/fields/System.Tags","value":"portal; faultline"');

    const unchanged = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      value: [workItem("portal; faultline")],
    }), { status: 200 }));
    const idempotent = new AzureDevOpsClient({
      organization: "acme",
      pat: "secret",
      fetch: unchanged as typeof fetch,
    });
    expect((await idempotent.applyTags("payments", 70, ["Faultline"])).tags)
      .toEqual(["portal", "faultline"]);
    expect(unchanged).toHaveBeenCalledTimes(1);
  });

  it("does not permit an arbitrary host through the organization value", () => {
    expect(() => new AzureDevOpsClient({ organization: "https://evil.test", pat: "secret" })).toThrow(/organization/i);
  });

  it("queries current work items using server-side list filters", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        workItems: [{ id: 48 }, { id: 64 }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] }), {
        status: 200,
      }));
    const client = new AzureDevOpsClient({
      organization: "acme",
      pat: "secret",
      fetch: request as typeof fetch,
    });

    await client.queryCurrentMatches("Payments", [{
      id: "azure_devops_filter_payments",
      label: "Payments",
      enabled: true,
      environment: "production",
      workItemTypes: ["Issue"],
      states: ["Doing", "To Do"],
      assignees: ["owner@example.com"],
      tags: ["payments", "faultline"],
      target: { kind: "repository", repositorySlug: "acme/payments" },
    }]);

    const query = JSON.parse(String(request.mock.calls[0]![1]?.body)).query;
    expect(query).toContain("[System.WorkItemType] IN ('Issue')");
    expect(query).toContain("[System.State] IN ('Doing', 'To Do')");
    expect(query).toContain("[System.AssignedTo] IN ('owner@example.com')");
    expect(query).toContain("[System.Tags] CONTAINS 'payments' OR [System.Tags] CONTAINS 'faultline'");
    expect(JSON.parse(String(request.mock.calls[1]![1]?.body)).ids)
      .toEqual([48, 64]);
  });

  it("loads valid users and project work item metadata from Azure DevOps", async () => {
    const request = vi.fn(async (url: string) => new Response(JSON.stringify(
      url.includes("vssps.dev.azure.com")
        ? { value: [
          { displayName: "Ada Lovelace", mailAddress: "ada@example.com" },
          { displayName: "Service identity" },
        ] }
        : { value: [
          { name: "Bug", states: [{ name: "New" }, { name: "Active" }] },
          { name: "Disabled type", isDisabled: true, states: [{ name: "New" }] },
        ] },
    ), { status: 200 }));
    const client = new AzureDevOpsClient({ organization: "acme", pat: "secret", fetch: request as typeof fetch });

    await expect(client.listUsers()).resolves.toEqual([
      { displayName: "Ada Lovelace", identity: "ada@example.com" },
    ]);
    await expect(client.listWorkItemTypes("Payments API")).resolves.toEqual([
      { name: "Bug", states: ["New", "Active"] },
    ]);
    expect(request.mock.calls[0]![0]).toBe("https://vssps.dev.azure.com/acme/_apis/graph/users?api-version=7.1-preview.1");
    expect(request.mock.calls[1]![0]).toBe("https://dev.azure.com/acme/Payments%20API/_apis/wit/workitemtypes?api-version=7.1");
  });

  it("updates the existing Faultline comment instead of duplicating it", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        comments: [{ id: 19, url: "https://dev.azure.com/acme/comment/19", text: "Prior result\n\nFaultline comment: job_1:investigation-result" }],
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 19,
        url: "https://dev.azure.com/acme/comment/19",
      }), { status: 200 }));
    const client = new AzureDevOpsClient({ organization: "acme", pat: "secret", fetch: request as typeof fetch });

    const comment = await client.upsertComment(
      "payments",
      7,
      "job_1:investigation-result",
      "Updated result",
    );

    expect(comment.id).toBe("19");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]![0]).toContain("/comments/19?");
    expect(request.mock.calls[1]![1]?.method).toBe("PATCH");
    expect(String(request.mock.calls[1]![1]?.body)).toContain("Updated result");
  });

  it("honors Retry-After on rate limits with a bounded retry", async () => {
    vi.useFakeTimers();
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "slow down" }), {
        status: 429,
        headers: { "retry-after": "2" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ value: [] }), {
        status: 200,
      }));
    const client = new AzureDevOpsClient({
      organization: "acme",
      pat: "secret",
      fetch: request as typeof fetch,
    });

    const probe = client.probe();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(probe).resolves.toBe("Connected to Azure DevOps.");
    expect(request).toHaveBeenCalledTimes(2);
  });
});
