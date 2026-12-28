import { describe, expect, it } from "vitest";
import type { AzureDevOpsFilter, AzureDevOpsWorkItemSnapshot } from "@faultline/contracts";
import { matchesAzureDevOpsFilter } from "./filters.js";

const item: AzureDevOpsWorkItemSnapshot = {
  id: 42,
  revision: 3,
  url: "https://dev.azure.com/acme/payments/_workitems/edit/42",
  title: "Checkout fails after payment",
  body: "The receipt page returns a blank response.",
  workItemType: "Bug",
  state: "Active",
  assignedTo: "dev@example.com",
  tags: ["Faultline", "Payments"],
  changedAt: "2026-08-13T12:00:00.000Z",
  createdAt: "2026-08-13T11:00:00.000Z",
};

const filter: AzureDevOpsFilter = {
  id: "azure_devops_filter_payments",
  label: "Payments",
  enabled: true,
  environment: "production",
  workItemTypes: ["Bug"],
  states: ["Active"],
  assignees: ["dev@example.com"],
  tags: ["faultline"],
  titlePattern: "checkout",
  bodyPattern: "unrelated",
  target: { kind: "repository", repositorySlug: "acme/payments" },
};

describe("Azure DevOps routing filters", () => {
  it("matches list conditions case-insensitively and title/body patterns with OR semantics", () => {
    expect(matchesAzureDevOpsFilter(filter, item)).toBe(true);
    expect(matchesAzureDevOpsFilter({ ...filter, titlePattern: "missing", bodyPattern: "receipt" }, item)).toBe(true);
    expect(matchesAzureDevOpsFilter({ ...filter, titlePattern: undefined, bodyPattern: undefined }, item)).toBe(true);
  });

  it("rejects a tag mismatch or a disabled filter", () => {
    expect(matchesAzureDevOpsFilter({ ...filter, tags: ["other"] }, item)).toBe(false);
    expect(matchesAzureDevOpsFilter({ ...filter, enabled: false }, item)).toBe(false);
  });
});
