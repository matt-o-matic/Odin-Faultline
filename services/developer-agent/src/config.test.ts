import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RepositoryDesiredStateSchema,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import {
  applyRepositoryDesiredState,
  loadRepositoryConfiguration,
  loadRepositoryDesiredState,
  removeRepositoryPolicy,
  saveRepositoryDesiredState,
  saveRepositoryPolicy,
} from "./config.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("repository configuration", () => {
  it("persists policies and transfers an exclusive process or log binding", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-repositories-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "repositories.json");
    await saveRepositoryPolicy(path, policy("example/one", "shared-process", "C:\\logs\\shared.log"));
    const transferred = await saveRepositoryPolicy(path, policy("example/two", "shared-process", "c:/logs/shared.log"));

    expect(transferred.repositories).toHaveLength(2);
    expect(transferred.repositories.find((item) => item.slug === "example/one")?.associations).toEqual({
      services: [], processes: [], logPaths: [],
    });
    expect(transferred.repositories.find((item) => item.slug === "example/two")?.associations.processes).toEqual(["shared-process"]);

    await removeRepositoryPolicy(path, "example/two");
    expect((await loadRepositoryConfiguration(path)).repositories.map((item) => item.slug)).toEqual(["example/one"]);
  });

  it("prepares before persistence and rolls persistence back on activation failure", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-desired-state-",
    ));
    temporaryDirectories.push(directory);
    const path = join(directory, "desired-state.json");
    const previous = revision("rev_previous", "2026-07-24T12:00:00.000Z");
    const next = revision("rev_next", "2026-07-24T12:00:01.000Z");
    await saveRepositoryDesiredState(path, previous);

    await expect(applyRepositoryDesiredState(
      path,
      next,
      previous,
      async () => {
        throw new Error("preflight failed");
      },
      () => undefined,
      () => undefined,
    )).rejects.toThrow(/preflight failed/i);
    expect((await loadRepositoryDesiredState(path))?.revisionId)
      .toBe(previous.revisionId);

    let activeRevision = previous.revisionId;
    await expect(applyRepositoryDesiredState(
      path,
      next,
      previous,
      async () => ({ ready: true }),
      (state) => {
        activeRevision = state.revisionId;
        throw new Error("activation failed");
      },
      (state) => {
        activeRevision = state.revisionId;
      },
    )).rejects.toThrow(/activation failed/i);
    expect((await loadRepositoryDesiredState(path))?.revisionId)
      .toBe(previous.revisionId);
    expect(activeRevision).toBe(previous.revisionId);

    await applyRepositoryDesiredState(
      path,
      next,
      previous,
      async () => ({ ready: true }),
      (_state, prepared) => expect(prepared.ready).toBe(true),
      () => undefined,
    );
    expect((await loadRepositoryDesiredState(path))?.revisionId)
      .toBe(next.revisionId);
  });
});

function policy(slug: string, processName: string, logPath: string) {
  return {
    slug,
    defaultBranch: "main",
    testCommands: [],
    setupDocs: ["code-thing.md"],
    associations: { services: [], processes: [processName], logPaths: [logPath] },
  };
}

function revision(
  revisionId: string,
  authoredAt: string,
): RepositoryDesiredState {
  return RepositoryDesiredStateSchema.parse({
    contractVersion: 1,
    organizationId: "org_test",
    revisionId,
    authoredAt,
    authoredBy: "oidc:test:admin",
    auditReason: "Test desired-state application",
    configuration: {},
  });
}
