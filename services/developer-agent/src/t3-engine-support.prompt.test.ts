import { RepositoryPolicySchema, type Incident } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { investigationPrompt } from "./t3-engine-support.js";

function incident(id: string, title: string): Incident {
  const at = "2026-08-10T00:00:00.000Z";
  return {
    id,
    organizationId: "org_prompt",
    correlationId: `cor_${id}`,
    traceId: `trace_${id}`,
    fingerprint: id,
    state: "active",
    status: "investigating",
    severity: "error",
    title,
    error: {
      organizationId: "org_prompt",
      source: "manual",
      service: "email",
      environment: "email",
      severity: "error",
      message: `${title} for support users`,
      occurredAt: at,
      repository: { slug: "acme/api" },
      attributes: {},
    },
    occurrences: 1,
    firstSeenAt: at,
    lastSeenAt: at,
    timeline: [],
  };
}

describe("T3 investigation prompt", () => {
  const base = {
    incident: incident("inc_one", "Login fails"),
    policy: RepositoryPolicySchema.parse({ slug: "acme/api" }),
    workingDirectory: "/tmp/worktree",
    instructionFiles: ["AGENTS.md"],
  };

  it("names every combined sibling incident as a task the run must address", () => {
    const prompt = investigationPrompt({
      ...base,
      combinedIncidents: [
        incident("inc_two", "Export times out"),
        incident("inc_three", "Invoice totals wrong"),
      ],
    });
    expect(prompt).toContain("This run also covers 2 more incidents from the same source email");
    expect(prompt).toContain("Combined incident 1 (inc_two): Export times out");
    expect(prompt).toContain("Combined incident 2 (inc_three): Invoice totals wrong");
  });
});
