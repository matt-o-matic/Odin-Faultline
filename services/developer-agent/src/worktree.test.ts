import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorktreeManifest, captureWorktreePatch } from "./verification.js";
import {
  RepositoryPolicySchema,
  type Incident,
} from "@faultline/contracts";
import {
  runCommand,
  type CommandRunner,
} from "./process.js";
import {
  assertPreparedWorktree,
  cleanupRetainedWorktree,
  discoverInstructionFiles,
  prepareWorktree,
  reopenRetainedWorktree,
  resumeWorktree,
} from "./worktree.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((directory) =>
  rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  }))));

describe("worktree instruction boundaries", () => {
  it("excludes merged source changes while preserving feature commits and uncommitted work", async () => {
    const fixture = await repositoryFixture();
    const prepared = await prepareWorktree(incident(), policy(fixture.checkout), "job_source-merge", undefined, fixture.worktrees);
    const originalBaseline = prepared.baselineRevision;
    await writeFile(join(prepared.path, "feature.txt"), "feature commit\n");
    await runCommand("git", ["add", "feature.txt"], { cwd: prepared.path });
    await runCommand("git", ["commit", "-m", "feature"], { cwd: prepared.path });
    await writeFile(join(fixture.checkout, "upstream.txt"), "already merged upstream\n");
    await runCommand("git", ["add", "upstream.txt"], { cwd: fixture.checkout });
    await runCommand("git", ["commit", "-m", "upstream change"], { cwd: fixture.checkout });
    await runCommand("git", ["push", "origin", "main"], { cwd: fixture.checkout });
    await assertPreparedWorktree(prepared, "main");
    expect(prepared.baselineRevision).toBe(originalBaseline);
    await runCommand("git", ["merge", "--no-edit", "origin/main"], { cwd: prepared.path });
    await writeFile(join(prepared.path, "README.md"), "uncommitted feature edit\n");
    await writeFile(join(prepared.path, "notes.txt"), "new feature notes\n");
    await assertPreparedWorktree(prepared, "main");
    const mainHead = (await runCommand("git", ["rev-parse", "origin/main"], { cwd: prepared.path })).stdout.trim();
    expect(prepared.baselineRevision).toBe(mainHead);
    const manifest = await captureWorktreeManifest(prepared.path, prepared.baselineRevision);
    expect(manifest.files.map(file => file.path)).toEqual(["feature.txt", "notes.txt", "README.md"]);
    const patch = await captureWorktreePatch(prepared.path, prepared.baselineRevision, manifest);
    expect(patch).toContain("feature commit");
    expect(patch).toContain("uncommitted feature edit");
    expect(patch).not.toContain("already merged upstream");
  });
  it("accepts repository files but rejects absolute and parent-traversing instruction candidates", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-worktree-"));
    const outside = await mkdtemp(join(tmpdir(), "faultline-outside-"));
    directories.push(root, outside);
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "AGENTS.md"), "trusted", "utf8");
    await writeFile(join(root, "docs", "setup.md"), "trusted", "utf8");
    const external = join(outside, "secret.md");
    await writeFile(external, "secret", "utf8");

    expect(await discoverInstructionFiles(root, ["AGENTS.md", "docs/setup.md", "../secret.md", external])).toEqual(["AGENTS.md", "docs/setup.md"]);
  });

  it("does not follow an instruction-file symlink outside the worktree when the platform permits symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-worktree-"));
    const outside = await mkdtemp(join(tmpdir(), "faultline-outside-"));
    directories.push(root, outside);
    const external = join(outside, "secret.md");
    await writeFile(external, "secret", "utf8");
    try {
      await symlink(external, join(root, "AGENTS.md"), "file");
    } catch {
      return;
    }
    expect(await discoverInstructionFiles(root, ["AGENTS.md"])).toEqual([]);
  });

  it("repairs an engine-created branch back to the assigned branch", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-worktree-"));
    directories.push(root);
    await runCommand("git", ["init"], { cwd: root });
    await runCommand("git", ["config", "user.email", "fixture@example.invalid"], {
      cwd: root,
    });
    await runCommand("git", ["config", "user.name", "Fixture"], { cwd: root });
    await writeFile(join(root, "README.md"), "baseline\n");
    await runCommand("git", ["add", "README.md"], { cwd: root });
    await runCommand("git", ["commit", "-m", "baseline"], { cwd: root });
    await runCommand("git", ["branch", "-M", "faultline/assigned"], {
      cwd: root,
    });
    const baselineRevision = (await runCommand(
      "git",
      ["rev-parse", "HEAD"],
      { cwd: root },
    )).stdout.trim();
    const prepared = {
      path: root,
      branch: "faultline/assigned",
      baselineRevision,
      instructionFiles: [],
      repositoryRoot: root,
    };
    await expect(assertPreparedWorktree(prepared)).resolves.toBeUndefined();

    await runCommand("git", ["switch", "-c", "engine/other"], { cwd: root });

    await expect(assertPreparedWorktree(prepared)).resolves.toBeUndefined();
    expect((await runCommand(
      "git",
      ["branch", "--show-current"],
      { cwd: root },
    )).stdout.trim()).toBe(prepared.branch);
  });

  it("removes a worktree when cancellation lands after Git materializes it", async () => {
    const fixture = await repositoryFixture();
    const controller = new AbortController();
    let injected = false;
    const commandRunner: CommandRunner = async (
      command,
      args,
      options,
    ) => {
      const result = await runCommand(command, args, options);
      if (
        !injected
        && command === "git"
        && args[0] === "worktree"
        && args[1] === "add"
      ) {
        injected = true;
        controller.abort(
          new Error("Injected cancellation after worktree mutation."),
        );
        controller.signal.throwIfAborted();
      }
      return result;
    };
    const jobId = "job_cancel-worktree";
    const worktreePath = join(fixture.worktrees, jobId);

    await expect(prepareWorktree(
      incident(),
      policy(fixture.checkout),
      jobId,
      controller.signal,
      fixture.worktrees,
      commandRunner,
    )).rejects.toThrow(/injected cancellation/i);

    expect(injected).toBe(true);
    await expect(access(worktreePath)).rejects.toThrow();
    const registered = (await runCommand(
      "git",
      ["worktree", "list", "--porcelain"],
      { cwd: fixture.checkout },
    )).stdout;
    expect(registered).not.toContain(worktreePath);
  });

  it("resumes the exact retained worktree and removes it only explicitly", async () => {
    const fixture = await repositoryFixture();
    const jobId = "job_retained-worktree";
    const input = incident();
    const repositoryPolicy = policy(fixture.checkout);
    const prepared = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    await writeFile(
      join(prepared.path, "follow-up.txt"),
      "uncommitted context\n",
      "utf8",
    );

    const resumed = await resumeWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );

    expect(resumed.path).toBe(prepared.path);
    await expect(readFile(
      join(resumed.path, "follow-up.txt"),
      "utf8",
    )).resolves.toBe("uncommitted context\n");
    await cleanupRetainedWorktree(
      input,
      repositoryPolicy,
      jobId,
      fixture.worktrees,
    );
    await expect(access(resumed.path)).rejects.toThrow();
  });

  it("never removes an existing retained worktree when reopen inspection fails", async () => {
    const fixture = await repositoryFixture();
    const jobId = "job_reopen-failure";
    const input = incident();
    const repositoryPolicy = policy(fixture.checkout);
    const prepared = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    const repairPath = join(prepared.path, "repair.txt");
    await writeFile(repairPath, "preserve me\n", "utf8");
    const commandRunner: CommandRunner = async (command, args, options) => {
      if (command === "git" && args[0] === "cat-file") {
        throw new Error("Injected retained-worktree inspection failure.");
      }
      return runCommand(command, args, options);
    };

    await expect(reopenRetainedWorktree(
      input,
      repositoryPolicy,
      jobId,
      prepared.baselineRevision,
      undefined,
      fixture.worktrees,
      commandRunner,
    )).rejects.toThrow(/injected retained-worktree/i);

    await expect(readFile(repairPath, "utf8")).resolves.toBe("preserve me\n");
    const registered = (await runCommand(
      "git",
      ["worktree", "list", "--porcelain"],
      { cwd: fixture.checkout },
    )).stdout;
    expect(registered).toContain(prepared.path);
  });

  it("keeps an earlier attempt's commits inside the run when the branch is reused", async () => {
    const fixture = await repositoryFixture();
    const jobId = "job_restart-keeps-work";
    const input = incident();
    const repositoryPolicy = policy(fixture.checkout);
    const first = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    const mainHead = (await runCommand("git", ["rev-parse", "origin/main"], {
      cwd: first.path,
    })).stdout.trim();
    expect(first.baselineRevision).toBe(mainHead);
    await writeFile(join(first.path, "feature.txt"), "implemented\n", "utf8");
    await runCommand("git", ["add", "feature.txt"], { cwd: first.path });
    await runCommand("git", ["commit", "-m", "feat: implement everything"], {
      cwd: first.path,
    });

    // A restart on the retained worktree must not treat that commit as baseline.
    const reused = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    expect(reused.path).toBe(first.path);
    expect(reused.baselineRevision).toBe(mainHead);

    // Nor may a restart that recreates the worktree from the surviving branch.
    await runCommand("git", ["worktree", "remove", "--force", first.path], {
      cwd: fixture.checkout,
    });
    const recreated = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    expect(recreated.baselineRevision).toBe(mainHead);
    const changed = (await runCommand(
      "git",
      ["diff", "--name-only", `${recreated.baselineRevision}..HEAD`],
      { cwd: recreated.path },
    )).stdout.trim();
    expect(changed).toBe("feature.txt");
  });

  it("reopens committed and uncommitted repairs against the original baseline", async () => {
    const fixture = await repositoryFixture();
    const jobId = "job_reopen-committed";
    const input = incident();
    const repositoryPolicy = policy(fixture.checkout);
    const prepared = await prepareWorktree(
      input,
      repositoryPolicy,
      jobId,
      undefined,
      fixture.worktrees,
    );
    await writeFile(join(prepared.path, "committed.txt"), "committed\n", "utf8");
    await runCommand("git", ["add", "committed.txt"], { cwd: prepared.path });
    await runCommand("git", ["commit", "-m", "manual repair"], {
      cwd: prepared.path,
    });
    await writeFile(
      join(prepared.path, "uncommitted.txt"),
      "uncommitted\n",
      "utf8",
    );

    const reopened = await reopenRetainedWorktree(
      input,
      repositoryPolicy,
      jobId,
      prepared.baselineRevision,
      undefined,
      fixture.worktrees,
    );

    expect(reopened.path).toBe(prepared.path);
    expect(reopened.baselineRevision).toBe(prepared.baselineRevision);
    await expect(readFile(
      join(reopened.path, "uncommitted.txt"),
      "utf8",
    )).resolves.toBe("uncommitted\n");
  });
});

async function repositoryFixture(): Promise<{
  checkout: string;
  worktrees: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "faultline-worktree-cancel-"));
  directories.push(root);
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  await runCommand("git", ["init", "--bare", origin]);
  await runCommand("git", ["clone", origin, checkout]);
  await runCommand(
    "git",
    ["config", "user.email", "fixture@example.invalid"],
    { cwd: checkout },
  );
  await runCommand(
    "git",
    ["config", "user.name", "Fixture"],
    { cwd: checkout },
  );
  await writeFile(join(checkout, "README.md"), "baseline\n");
  await runCommand("git", ["add", "README.md"], { cwd: checkout });
  await runCommand("git", ["commit", "-m", "baseline"], { cwd: checkout });
  await runCommand("git", ["branch", "-M", "main"], { cwd: checkout });
  await runCommand(
    "git",
    ["push", "-u", "origin", "main"],
    { cwd: checkout },
  );
  return {
    checkout,
    worktrees: join(root, "worktrees"),
  };
}

function policy(checkout: string) {
  return RepositoryPolicySchema.parse({
    slug: "acme/api",
    defaultBranch: "main",
    localPath: checkout,
    scm: { adapterId: "github" },
    tracker: { adapterId: "github" },
    publication: { mode: "dry-run" },
    verification: { focused: [] },
  });
}

function incident(): Incident {
  return {
    id: "inc_cancel-worktree",
    organizationId: "org_test",
    correlationId: "cor_cancel-worktree",
    traceId: "trace_cancel-worktree",
    fingerprint: "cancel-worktree",
    title: "Cancellation during worktree creation",
    state: "open",
    status: "queued",
    severity: "error",
    occurrences: 1,
    firstSeenAt: "2026-07-24T12:00:00.000Z",
    lastSeenAt: "2026-07-24T12:00:00.000Z",
    error: {
      organizationId: "org_test",
      source: "pm2",
      environment: "production",
      service: "api",
      occurredAt: "2026-07-24T12:00:00.000Z",
      severity: "error",
      message: "Cancellation test",
      attributes: {},
      repository: {
        slug: "acme/api",
        defaultBranch: "main",
      },
    },
    timeline: [],
  };
}
