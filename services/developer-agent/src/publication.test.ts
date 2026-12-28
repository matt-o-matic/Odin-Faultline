import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  IncidentSchema,
  type VerificationResult,
  type WorktreeManifest,
} from "@faultline/contracts";
import {
  buildPullRequestBody,
  commitVerifiedChange,
  publicationTitle,
} from "./publication.js";
import { runCommand } from "./process.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    })));
});

describe("verified change publication", () => {
  it("preserves pushed commits and publishes remaining changes with a normal push", async () => {
    const repository = await temporaryRepository();
    const remote = await mkdtemp(join(tmpdir(), "faultline-publication-remote-"));
    temporaryDirectories.push(remote);
    await runCommand("git", ["init", "--bare", remote]);
    await runCommand("git", ["remote", "add", "origin", remote], { cwd: repository });
    const baselineRevision = await revision(repository);
    await writeFile(join(repository, "engine-commit.txt"), "committed\n");
    await runCommand("git", ["add", "engine-commit.txt"], { cwd: repository });
    await runCommand("git", ["commit", "-m", "engine-created commit"], {
      cwd: repository,
    });
    const existingCommit = await revision(repository);
    await runCommand("git", ["push", "origin", "HEAD"], { cwd: repository });
    await writeFile(join(repository, "engine-dirty.txt"), "dirty\n");

    const published = await commitVerifiedChange({
      path: repository,
      branch: "faultline/test-publication",
      baselineRevision,
      instructionFiles: [],
      repositoryRoot: repository,
    }, incident(), "job_publish");

    expect(published).toBe(await revision(repository));
    expect((await runCommand("git", [
      "rev-list",
      "--count",
      `${baselineRevision}..HEAD`,
    ], { cwd: repository })).stdout.trim()).toBe("2");
    expect((await runCommand("git", ["rev-parse", "HEAD^"], { cwd: repository })).stdout.trim()).toBe(existingCommit);
    await runCommand("git", ["push", "origin", "HEAD"], { cwd: repository });
    const commit = (await runCommand("git", [
      "show",
      "-s",
      "--format=%an%n%ae%n%B",
      "HEAD",
    ], { cwd: repository })).stdout;
    expect(commit).toContain("Faultline Agent");
    expect(commit).toContain("faultline@localhost.invalid");
    expect(commit).toContain("Faultline-Investigation: job_publish");
    expect(commit).toContain("Faultline-Incident: inc_publish");
    expect(commit).not.toContain("engine-created commit");
    expect((await runCommand("git", [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "HEAD",
    ], { cwd: repository })).stdout).toContain("engine-dirty.txt");
  }, 15_000);

  it("publishes existing local commits without rewriting them or requiring dirty files", async () => {
    const repository = await temporaryRepository();
    const baselineRevision = await revision(repository);
    await writeFile(join(repository, "published.txt"), "published\n");
    await runCommand("git", ["add", "published.txt"], { cwd: repository });
    await runCommand("git", ["commit", "-m", "fix: published for review"], {
      cwd: repository,
    });
    const publicationCommit = await revision(repository);
    await writeFile(join(repository, "review-answer.txt"), "answered\n");
    await runCommand("git", ["add", "review-answer.txt"], { cwd: repository });
    await runCommand("git", ["commit", "-m", "Address review comments"], {
      cwd: repository,
    });
    const followUpCommit = await revision(repository);

    const published = await commitVerifiedChange({
      path: repository,
      branch: "faultline/test-publication",
      baselineRevision,
      instructionFiles: [],
      repositoryRoot: repository,
    }, incident(), "job_publish");

    // The already-pushed commits stay reachable, so publishing the answer
    // is a fast-forward rather than a rewrite the remote would reject.
    expect(published).toBe(followUpCommit);
    expect((await runCommand("git", [
      "rev-parse",
      "HEAD^",
    ], { cwd: repository })).stdout.trim()).toBe(publicationCommit);
    expect((await runCommand("git", [
      "rev-list",
      "--count",
      `${baselineRevision}..HEAD`,
    ], { cwd: repository })).stdout.trim()).toBe("2");
  }, 15_000);

  it("builds a standalone redacted request with attribution and exact verification results", () => {
    const body = buildPullRequestBody({
      incident: incident(),
      engineSummary: "Fixed the password=engine-secret path for @ops.",
      manifest: manifest(),
      verification: verification(),
      providerReferences: [{
        organizationId: "org_test",
        adapterId: "github",
        kind: "issue",
        externalId: "42",
        url: "https://github.com/acme/api/issues/42",
        status: "OPEN",
      }],
    });

    expect(body).toContain("## Incident");
    expect(body).toContain("## Material changes");
    expect(body).toContain("dirty in the isolated worktree");
    expect(body).toContain("complete published change");
    expect(body).toContain("PASS");
    expect(body).toContain("https://github.com/acme/api/issues/42");
    expect(body).toContain("will never merge");
    expect(body.toLowerCase()).toContain("password=\\[redacted\\]");
    expect(body).not.toContain("engine-secret");
    expect(body).not.toContain("@ops");
    expect(publicationTitle(incident())).toBe("Fix: Payment failed");
  });
});

async function temporaryRepository(): Promise<string> {
  const repository = await mkdtemp(join(tmpdir(), "faultline-publication-"));
  temporaryDirectories.push(repository);
  await runCommand("git", ["init"], { cwd: repository });
  await runCommand("git", ["config", "user.email", "engine@example.invalid"], {
    cwd: repository,
  });
  await runCommand("git", ["config", "user.name", "Engine"], {
    cwd: repository,
  });
  await writeFile(join(repository, "README.md"), "baseline\n");
  await runCommand("git", ["add", "README.md"], { cwd: repository });
  await runCommand("git", ["commit", "-m", "baseline"], { cwd: repository });
  await runCommand("git", ["branch", "-M", "faultline/test-publication"], {
    cwd: repository,
  });
  return repository;
}

async function revision(repository: string): Promise<string> {
  return (await runCommand("git", ["rev-parse", "HEAD"], {
    cwd: repository,
  })).stdout.trim();
}

function incident() {
  return IncidentSchema.parse({
    id: "inc_publish",
    organizationId: "org_test",
    correlationId: "cor_publish",
    traceId: "trace_publish",
    fingerprint: "fingerprint-publish",
    state: "active",
    status: "investigating",
    severity: "error",
    title: "Payment failed",
    error: {
      organizationId: "org_test",
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "Payment failed",
      occurredAt: "2026-07-24T12:00:00.000Z",
      repository: { slug: "acme/api", defaultBranch: "main" },
      attributes: {},
    },
    occurrences: 2,
    firstSeenAt: "2026-07-24T12:00:00.000Z",
    lastSeenAt: "2026-07-24T12:00:00.000Z",
    timeline: [],
  });
}

function manifest(): WorktreeManifest {
  return {
    capturedAt: "2026-07-24T12:01:00.000Z",
    files: [{ path: "src/payment.ts", state: "modified" }],
    preexistingFiles: [{ path: "notes.txt", state: "untracked" }],
    diffSummary: "src/payment.ts | 2 +-",
  };
}

function verification(): VerificationResult {
  return {
    tier: "focused",
    commands: [["npm", "test", "--", "payment"]],
    commandResults: [{
      command: ["npm", "test", "--", "payment"],
      startedAt: "2026-07-24T12:02:00.000Z",
      completedAt: "2026-07-24T12:02:01.000Z",
      passed: true,
      stdout: "ok\n",
      stderr: "",
    }],
    startedAt: "2026-07-24T12:02:00.000Z",
    completedAt: "2026-07-24T12:02:01.000Z",
    passed: true,
    summary: "focused verification passed",
  };
}
