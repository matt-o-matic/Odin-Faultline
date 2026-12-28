import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RepositoryPolicySchema, type Incident } from "@faultline/contracts";
import { buildPullRequestBody } from "./publication.js";
import { runCommand } from "./process.js";
import {
  captureWorktreeManifest,
  captureWorktreePatch,
  parseNameStatus,
  selectVerification,
  VerificationFailure,
  verifyChange,
} from "./verification.js";

const temporaryDirectories: string[] = [];
const GIT_FIXTURE_TIMEOUT_MS = 15_000;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    })));
});

describe("configured verification", () => {
  it("uses matching focused commands regardless of changed-file count", () => {
    const policy = repositoryPolicy();
    expect(selectVerification(policy, ["src/math.ts", "src/store.ts"])).toEqual({ tier: "focused", commands: [["npm", "test", "--", "math"]] });
  });

  it("runs an administrator-configured fallback when no focused mapping matches", () => {
    expect(selectVerification(repositoryPolicy(), [])).toEqual({ tier: "full-suite", commands: [["npm", "test"]] });
  });

  it("does not infer browser verification from UI-looking paths", () => {
    const policy = repositoryPolicy();
    expect(selectVerification(policy, ["apps/web/src/App.tsx"])).toEqual({
      tier: "full-suite",
      commands: [["npm", "test"]],
    });
  });

  it("continues when no independent commands are configured", () => {
    const policy = RepositoryPolicySchema.parse({ slug: "example/repo" });
    expect(selectVerification(policy, ["src/App.tsx"])).toEqual({
      tier: "configured",
      commands: [],
    });
  });

  it("captures tracked and renamed file states from zero-delimited git output", () => {
    expect(parseNameStatus("M\0src/a.ts\0A\0src/b.ts\0R100\0old.ts\0new.ts\0")).toEqual([
      { path: "src/a.ts", state: "modified" },
      { path: "src/b.ts", state: "added" },
      { path: "new.ts", state: "renamed" },
    ]);
  });

  it("captures engine commits and untracked content relative to the assigned baseline", async () => {
    const repository = await temporaryRepository();
    const baseline = await revision(repository);
    await writeFile(join(repository, "committed.txt"), "engine commit\n");
    await runCommand("git", ["add", "committed.txt"], { cwd: repository });
    await runCommand("git", ["commit", "-m", "engine commit"], {
      cwd: repository,
    });
    await writeFile(join(repository, "untracked.txt"), "untracked change\n");

    const manifest = await captureWorktreeManifest(repository, baseline);
    const patch = await captureWorktreePatch(repository, baseline, manifest);

    expect(manifest.files).toEqual([
      { path: "committed.txt", state: "added" },
      { path: "untracked.txt", state: "untracked" },
    ]);
    expect(patch).toContain("engine commit");
    expect(patch).toContain("untracked change");
  }, GIT_FIXTURE_TIMEOUT_MS);

  it.each([false, true])("preserves the approved PR body and index across patch captures with split index %s", async (splitIndex) => {
    const repository = await temporaryRepository();
    const baseline = await revision(repository);
    await writeFile(join(repository, "staged.txt"), "Already staged\n");
    await runCommand("git", ["add", "staged.txt"], { cwd: repository });
    if (splitIndex) await runCommand("git", ["update-index", "--split-index"], { cwd: repository });
    await writeFile(join(repository, "sms-terms.txt"), "SMS terms\n");
    const indexBefore = await readFile(join(repository, ".git/index"));
    const manifest = await captureWorktreeManifest(repository, baseline);
    const verification = await verifyChange(
      RepositoryPolicySchema.parse({ slug: "example/repo" }),
      manifest,
      repository,
    );
    const input = {
      incident: {
        title: "Publish SMS terms",
        fingerprint: "sms-terms",
        occurrences: 1,
        error: { service: "website", environment: "production" },
      } as Incident,
      engineSummary: "Added SMS terms.",
      verification,
      providerReferences: [],
    };
    const approvedBody = buildPullRequestBody({ ...input, manifest });
    const patch = await captureWorktreePatch(repository, baseline, manifest);
    const resumedManifest = await captureWorktreeManifest(repository, baseline);
    const resumedPatch = await captureWorktreePatch(repository, baseline, resumedManifest);

    expect(resumedPatch).toBe(patch);
    expect(patch).toContain("Already staged");
    expect(patch).toContain("SMS terms");
    expect(buildPullRequestBody({ ...input, manifest: resumedManifest })).toBe(approvedBody);
    expect(await readFile(join(repository, ".git/index"))).toEqual(indexBefore);
    expect(resumedManifest.files).toEqual(manifest.files);
  }, GIT_FIXTURE_TIMEOUT_MS);

  it("removes the temporary index and preserves staged changes if patch capture fails", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "faultline-patch-cleanup-test-"));
    temporaryDirectories.push(temporaryRoot);
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporaryRoot);
    const repository = await temporaryRepository();
    const baseline = await revision(repository);
    await writeFile(join(repository, "README.md"), "staged change\n");
    await runCommand("git", ["add", "README.md"], { cwd: repository });
    await writeFile(join(repository, "removed.txt"), "temporary file\n");
    const manifest = await captureWorktreeManifest(repository, baseline);
    const indexBefore = await readFile(join(repository, ".git/index"));
    const directoriesBefore = new Set(await readdir(tmpdir()));
    await rm(join(repository, "removed.txt"));

    await expect(captureWorktreePatch(repository, baseline, manifest)).rejects.toThrow();

    expect(await readFile(join(repository, ".git/index"))).toEqual(indexBefore);
    expect((await readdir(tmpdir())).filter((name) =>
      name.startsWith("faultline-patch-index-") && !directoriesBefore.has(name))).toEqual([]);
  }, GIT_FIXTURE_TIMEOUT_MS);

  it("records bounded redacted output for every independent verification command", async () => {
    const repository = await temporaryRepository();
    await writeFile(join(repository, "change.txt"), "change\n");
    const manifest = await captureWorktreeManifest(repository);
    const policy = RepositoryPolicySchema.parse({
      slug: "example/repo",
      verification: {
        focused: [{
          paths: ["change.txt"],
          commands: [[
            process.execPath,
            "-e",
            "console.log('\u001b[32mverified\u001b[0m'); console.error('\u001b[33mwarning\u001b[0m')",
          ]],
        }],
      },
    });

    const result = await verifyChange(policy, manifest, repository);

    expect(result).toMatchObject({
      passed: true,
      tier: "focused",
      commandResults: [{
        passed: true,
        stdout: "verified\n",
        stderr: "warning\n",
      }],
    });
  }, GIT_FIXTURE_TIMEOUT_MS);

  it("persists the failed command output without exposing credentials", async () => {
    const repository = await temporaryRepository();
    await writeFile(join(repository, "change.txt"), "change\n");
    const manifest = await captureWorktreeManifest(repository);
    const policy = RepositoryPolicySchema.parse({
      slug: "example/repo",
      verification: {
        focused: [{
          paths: ["change.txt"],
          commands: [[
            process.execPath,
            "-e",
            "console.error('\u001b[31mTest timed out in 60000ms. password=verification-secret\u001b[0m'); process.exit(3)",
          ]],
        }],
      },
    });

    const failure = await verifyChange(policy, manifest, repository)
      .then(() => undefined, (error) => error as VerificationFailure);

    expect(failure).toBeInstanceOf(VerificationFailure);
    expect(failure?.result.commandResults[0]).toMatchObject({
      passed: false,
    });
    expect(failure?.result.commandResults[0]?.stderr)
      .toContain("password=[redacted]");
    expect(failure?.result.commandResults[0]?.stderr)
      .toContain("Test timed out in 60000ms.");
    expect(failure?.result.summary).toContain("Test timed out in 60000ms.");
    expect(failure?.result.summary).not.toContain("\u001b");
    expect(failure?.result.commandResults[0]?.stderr).not.toContain("\u001b");
    expect(JSON.stringify(failure?.result)).not.toContain(
      "verification-secret",
    );
  }, GIT_FIXTURE_TIMEOUT_MS);
});

function repositoryPolicy() {
  return RepositoryPolicySchema.parse({
    slug: "example/repo",
    verification: {
      focused: [{ paths: ["src/math.ts"], commands: [["npm", "test", "--", "math"]] }],
      fullSuite: [["npm", "test"]],
      uiPaths: ["apps/**"],
      uiCommands: [["npm", "run", "test:browser"]],
    },
  });
}

async function temporaryRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "faultline-verification-"));
  temporaryDirectories.push(repository);
  await runCommand("git", ["init"], { cwd: repository });
  await runCommand("git", ["config", "user.email", "fixture@example.invalid"], {
    cwd: repository,
  });
  await runCommand("git", ["config", "user.name", "Fixture"], {
    cwd: repository,
  });
  await writeFile(join(repository, "README.md"), "baseline\n");
  await runCommand("git", ["add", "README.md"], { cwd: repository });
  await runCommand("git", ["commit", "-m", "baseline"], { cwd: repository });
  return repository;
}

async function revision(repository: string): Promise<string> {
  return (await runCommand("git", ["rev-parse", "HEAD"], {
    cwd: repository,
  })).stdout.trim();
}
