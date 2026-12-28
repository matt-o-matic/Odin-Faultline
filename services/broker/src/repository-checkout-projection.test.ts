import { describe, expect, it } from "vitest";
import {
  CommandRecordSchema,
  CONTRACT_VERSION,
  RepositoryPolicySchema,
  type CommandRecord,
  type RepositoryCheckoutState,
} from "@faultline/contracts";
import { projectRepositoryCheckouts } from "./repository-checkout-projection.js";

describe("repository checkout operation projection", () => {
  it("projects queued and failed clone operations over missing observed state", () => {
    const queued = command("queued", "2026-07-24T12:00:00.000Z");
    const [cloning] = project([queued]);
    expect(cloning).toMatchObject({
      repositorySlug: "acme/api",
      status: "cloning",
      path: "D:\\src\\api",
    });

    const failed = command(
      "failed",
      "2026-07-24T12:01:00.000Z",
      "clone failed with token ghp_not-a-real-token",
    );
    const [failure] = project([queued, failed]);
    expect(failure).toMatchObject({
      repositorySlug: "acme/api",
      status: "failed",
    });
    expect(failure?.detail).not.toContain("ghp_not-a-real-token");
  });

  it("keeps a matching available observation after command success", () => {
    const available: RepositoryCheckoutState = {
      stationId: "dev_test",
      repositorySlug: "acme/api",
      status: "available",
      sourceFolders: ["D:\\src"],
      path: "D:\\src\\api",
      observedAt: "2026-07-24T12:00:00.000Z",
    };
    const [result] = project([
      command("succeeded", "2026-07-24T12:01:00.000Z"),
    ], [available]);
    expect(result).toEqual(available);
  });

  it("ignores stale commands for a superseded destination and unassigned repositories", () => {
    const stale = command("failed", "2026-07-24T12:00:00.000Z");
    const policies = [
      RepositoryPolicySchema.parse({
        ...policy("acme/api"),
        checkoutSelections: [{
          stationId: "dev_test",
          path: "D:\\other\\api",
        }],
      }),
      RepositoryPolicySchema.parse({
        ...policy("acme/other"),
        eligibleStationIds: ["dev_other"],
      }),
    ];
    expect(projectRepositoryCheckouts({
      stationId: "dev_test",
      stationOs: "windows",
      sourceFolders: ["D:\\other"],
      policies,
      observed: [],
      commands: [stale],
    })).toEqual([]);
  });
});

function project(
  commands: CommandRecord[],
  observed: RepositoryCheckoutState[] = [],
) {
  return projectRepositoryCheckouts({
    stationId: "dev_test",
    stationOs: "windows",
    sourceFolders: ["D:\\src"],
    policies: [RepositoryPolicySchema.parse(policy("acme/api"))],
    observed,
    commands,
  });
}

function policy(slug: string) {
  return {
    slug,
    checkoutSelections: [{
      stationId: "dev_test",
      path: `D:\\src\\${slug.split("/").at(-1)}`,
    }],
  };
}

function command(
  state: CommandRecord["state"],
  updatedAt: string,
  message?: string,
): CommandRecord {
  return CommandRecordSchema.parse({
    organizationId: "org_default",
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${state}_${updatedAt.replace(/\W/g, "")}`,
      organizationId: "org_default",
      target: { kind: "agent", agentId: "dev_test" },
      type: "developer.repository.clone",
      payload: {
        type: "developer.repository.clone",
        data: {
          stationId: "dev_test",
          repositorySlug: "acme/api",
          destinationRoot: "D:\\src",
        },
      },
      requestedBy: "oidc:test:admin",
      requestedAt: "2026-07-24T11:59:00.000Z",
      idempotencyKey: `checkout-${state}`,
      correlationId: "checkout_test",
      traceId: "trace_test",
      policyRevisionId: "rev_test",
      approvalIds: [],
    },
    state,
    attempts: state === "queued" ? 0 : 1,
    updatedAt,
    message,
  });
}
