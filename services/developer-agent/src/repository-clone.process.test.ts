import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RepositoryPolicySchema,
  type RepositoryPolicy,
} from "@faultline/contracts";
import { GitHubProviderAdapter } from "./github.js";
import { runCommand } from "./process.js";
import { cloneRepositoryCheckout } from "./repository-service.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")(
  "repository clone provider process boundary",
  () => {
    it("materializes the exact selected path through fixed gh arguments and atomic staging", async () => {
      const root = await mkdtemp(join(tmpdir(), "faultline-clone-process-"));
      temporaryDirectories.push(root);
      const sourceRoot = join(root, "source folder");
      const executableRoot = join(root, "bin");
      const remote = await createBareRemote(root);
      const callLog = join(root, "gh-calls.ndjson");
      await mkdir(sourceRoot);
      await mkdir(executableRoot);
      const executable = join(executableRoot, "gh");
      await writeFile(executable, fakeGhScript(), "utf8");
      await chmod(executable, 0o755);
      const target = join(sourceRoot, "api");
      const policy = RepositoryPolicySchema.parse({
        slug: "acme/api",
        checkoutSelections: [{
          stationId: "dev_process",
          path: target,
        }],
      });
      const prior = {
        PATH: process.env.PATH,
        FAULTLINE_FAKE_GH_LOG: process.env.FAULTLINE_FAKE_GH_LOG,
        FAULTLINE_FAKE_GH_REMOTE: process.env.FAULTLINE_FAKE_GH_REMOTE,
      };
      process.env.PATH = `${executableRoot}${delimiter}${prior.PATH ?? ""}`;
      process.env.FAULTLINE_FAKE_GH_LOG = callLog;
      process.env.FAULTLINE_FAKE_GH_REMOTE = remote;
      try {
        const adapter = new GitHubProviderAdapter();
        const checkout = await cloneRepositoryCheckout({
          stationId: "dev_process",
          repositorySlug: "acme/api",
          destinationRoot: sourceRoot,
        }, [policy], "dev_process", [sourceRoot], async (
          selected: RepositoryPolicy,
          destination: string,
        ) => {
          const repository = await adapter.resolveRepository(
            selected.scm,
            { slug: selected.slug, defaultBranch: selected.defaultBranch },
          );
          await adapter.materializeCheckout(repository, destination);
        });

        expect(checkout).toMatchObject({
          status: "available",
          path: target,
        });
        expect(await readFile(join(target, "README.md"), "utf8"))
          .toBe("repository clone fixture\n");
        expect((await readdir(sourceRoot)).filter((name) =>
          name.startsWith(".faultline-clone-"))).toEqual([]);
      } finally {
        restore("PATH", prior.PATH);
        restore("FAULTLINE_FAKE_GH_LOG", prior.FAULTLINE_FAKE_GH_LOG);
        restore("FAULTLINE_FAKE_GH_REMOTE", prior.FAULTLINE_FAKE_GH_REMOTE);
      }

      const calls = (await readFile(callLog, "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(calls[0]).toEqual([
        "repo",
        "view",
        "acme/api",
        "--json",
        "nameWithOwner,url,sshUrl,defaultBranchRef",
      ]);
      expect(calls[1]?.slice(0, 3)).toEqual(["repo", "clone", "acme/api"]);
      expect(calls[1]?.[3]).toMatch(/\.faultline-clone-[a-f0-9]+\/checkout$/);
    });
  },
);

async function createBareRemote(root: string): Promise<string> {
  const seed = join(root, "seed");
  const remote = join(root, "remote.git");
  await runCommand("git", ["init", seed]);
  await runCommand("git", ["config", "user.email", "fixture@example.invalid"], {
    cwd: seed,
  });
  await runCommand("git", ["config", "user.name", "Faultline Fixture"], {
    cwd: seed,
  });
  await writeFile(join(seed, "README.md"), "repository clone fixture\n");
  await runCommand("git", ["add", "README.md"], { cwd: seed });
  await runCommand("git", ["commit", "-m", "fixture"], { cwd: seed });
  await runCommand("git", ["init", "--bare", remote]);
  await runCommand("git", ["remote", "add", "origin", remote], { cwd: seed });
  await runCommand("git", ["push", "origin", "HEAD:main"], { cwd: seed });
  await runCommand("git", ["symbolic-ref", "HEAD", "refs/heads/main"], {
    cwd: remote,
  });
  return remote;
}

function fakeGhScript(): string {
  return `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
appendFileSync(process.env.FAULTLINE_FAKE_GH_LOG, JSON.stringify(args) + "\\n");
if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({
    nameWithOwner: "acme/api",
    url: "https://github.com/acme/api",
    defaultBranchRef: { name: "main" }
  }));
} else if (args[0] === "repo" && args[1] === "clone") {
  const clone = spawnSync("git", ["clone", process.env.FAULTLINE_FAKE_GH_REMOTE, args[3]], {
    stdio: "inherit"
  });
  if (clone.status !== 0) process.exit(clone.status ?? 1);
  const remote = spawnSync("git", [
    "-C",
    args[3],
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/api.git"
  ], { stdio: "inherit" });
  process.exit(remote.status ?? 1);
} else {
  process.stderr.write("unexpected gh invocation");
  process.exit(2);
}
`;
}

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
