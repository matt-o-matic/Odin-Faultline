import {
  RepositoryPolicySchema,
  type RepositoryPolicy,
} from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { ProviderOperations } from "./provider-operations.js";

describe("ProviderOperations policy guard", () => {
  it("allows non-publication policy drift during a run", () => {
    const expected = policy();
    const current = RepositoryPolicySchema.parse({
      ...expected,
      setupDocs: ["AGENTS.md", "new-runbook.md"],
      testCommands: [["npm", "run", "check"]],
    });
    const operations = new ProviderOperations(
      new Map(),
      () => new Map([[current.slug, current]]),
    );

    expect(() => operations.assertPolicyCurrent(expected)).not.toThrow();
  });

  it("still stops a provider write when publication context changes", () => {
    const expected = policy();
    const current = RepositoryPolicySchema.parse({
      ...expected,
      publication: { ...expected.publication, mode: "dry-run" },
    });
    const operations = new ProviderOperations(
      new Map(),
      () => new Map([[current.slug, current]]),
    );

    expect(() => operations.assertPolicyCurrent(expected))
      .toThrow(/publication was stopped/i);
  });
});

function policy(): RepositoryPolicy {
  return RepositoryPolicySchema.parse({
    slug: "acme/api",
    defaultBranch: "main",
    localPath: "/tmp/acme-api",
    scm: { adapterId: "github" },
    tracker: { adapterId: "github" },
    publication: { mode: "live" },
  });
}
