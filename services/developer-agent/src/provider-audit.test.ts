import { describe, expect, it, vi } from "vitest";
import { RepositoryPolicySchema, type Incident, type ProviderObjectReference } from "@faultline/contracts";
import { GitHubProviderAdapter } from "./github.js";
import { ProviderOperations } from "./provider-operations.js";
import { providerAuditFailureMessage } from "./worker-helpers.js";

const reference: ProviderObjectReference = {
  organizationId: "org_test", adapterId: "github", kind: "pull-request", externalId: "23",
  url: "https://github.com/acme/api/pull/23", status: "OPEN",
};

function fixture() {
  const policy = RepositoryPolicySchema.parse({ slug: "acme/api", localPath: "/tmp/api",
    scm: { adapterId: "github" }, tracker: { adapterId: "github" } });
  const incident = { id: "inc_test", organizationId: "org_test", title: "Original bug",
    fingerprint: "fingerprint", error: { repository: { slug: policy.slug }, message: "Original bug" },
  } as Incident;
  const execute = vi.fn(async (command: string, args: string[]) => {
    if (command === "git") {
      expect(args).toEqual(["ls-remote", "origin", "refs/heads/faultline/test"]);
      return { stdout: "", stderr: "" };
    }
    throw new Error(`Publication audit queried outside its branch: ${command} ${args.join(" ")}`);
  });
  const provider = new GitHubProviderAdapter(execute);
  const operations = new ProviderOperations(new Map([[provider.id, provider]]), () => new Map([[policy.slug, policy]]));
  const input = { jobId: "job_current", incident, policy, branch: "faultline/test",
    workingDirectory: "/tmp/worktree", startedAt: "2026-09-18T18:45:00Z", recordedReferences: [] };
  return { audit: () => operations.audit(input), execute };
}

describe("publication audit worktree isolation", () => {
  it("queries only the run's branch even when the investigation has a start time", async () => {
    const f = fixture();
    expect(await f.audit()).toMatchObject([{ passed: true, unexplainedReferences: [] }]);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("bounds failure messages while retaining the omitted count and first URL", () => {
    const message = providerAuditFailureMessage([{ passed: false, unexplainedCommits: [],
      unexplainedReferences: Array.from({ length: 100 }, (_, index) => ({ ...reference,
        url: `${reference.url}?detail=${"x".repeat(1_000)}&index=${index}` })),
      checkedAt: "2026-09-18T18:50:00Z" }]);
    expect(message.length).toBeLessThanOrEqual(4_000);
    expect(message).toContain(reference.url);
    expect(message).toContain("97 additional item(s)");
  });
});
