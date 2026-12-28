import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { Incident } from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import {
  runCommand,
  type CommandRunner,
} from "./process.js";

const GIT_INSPECTION_TIMEOUT_MS = 15_000;

export interface PreparedWorktree {
  path: string;
  branch: string;
  baselineRevision: string;
  /** The branch head when the worktree was prepared. Equals the baseline for a fresh branch. */
  headRevision?: string;
  instructionFiles: string[];
  repositoryRoot: string;
}

export async function prepareWorktree(
  incident: Incident,
  policy: RepositoryPolicy,
  jobId: string,
  signal?: AbortSignal,
  configuredWorktreeRoot?: string,
  commandRunner: CommandRunner = runCommand,
  requireExisting = false,
): Promise<PreparedWorktree> {
  const repositoryRoot = await ensureRepository(policy, commandRunner);
  const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
  const worktreesRoot = resolve(configuredWorktreeRoot ?? process.env.FAULTLINE_WORKTREES_DIR ?? resolve(projectRoot, "./.faultline/worktrees"));
  const safeJobId = jobId.replace(/[^\w.-]/g, "-");
  const worktreePath = resolve(worktreesRoot, safeJobId);
  assertInside(worktreesRoot, worktreePath);
  await mkdir(dirname(worktreePath), { recursive: true });

  const branch = `faultline/${incident.id.replace(/^inc_/, "").slice(0, 12)}-${safeJobId.replace(/^job_/, "").slice(0, 8)}`;
  signal?.throwIfAborted();
  let cleanupOnFailure = false;
  try {
    await commandRunner("git", ["fetch", "--prune", "origin"], {
      cwd: repositoryRoot,
      signal,
    });
    const reusable = await reusableWorktree(
      worktreePath,
      branch,
      commandRunner,
    );
    if (requireExisting && !reusable) {
      throw new Error(
        "The retained investigation worktree is no longer available.",
      );
    }
    if (!reusable) {
      cleanupOnFailure = true;
      const branchExists = await commandRunner(
        "git",
        ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        { cwd: repositoryRoot, signal },
      ).then(() => true, () => false);
      await commandRunner(
        "git",
        branchExists
          ? ["worktree", "add", worktreePath, branch]
          : [
              "worktree",
              "add",
              "-b",
              branch,
              worktreePath,
              `origin/${policy.defaultBranch}`,
            ],
        { cwd: repositoryRoot, signal },
      );
    }

    const instructionFiles = await discoverInstructionFiles(
      worktreePath,
      policy.setupDocs,
    );
    // The baseline is where the run branch forked from the default branch,
    // not the branch head. A restart after a failed attempt reuses the run
    // branch, and any commits the earlier attempt made must still count as
    // this run's change rather than vanish into the baseline.
    const headRevision = await currentRevision(worktreePath, commandRunner);
    const baselineRevision = await branchBaseline(
      worktreePath,
      headRevision,
      policy.defaultBranch,
      commandRunner,
    );

    return {
      path: worktreePath,
      branch,
      baselineRevision,
      headRevision,
      instructionFiles,
      repositoryRoot,
    };
  } catch (error) {
    // A cancellation can race the point where Git has already registered and
    // materialized the worktree but has not returned to the station. Remove
    // that exact task-owned path without using the cancelled signal.
    if (cleanupOnFailure) {
      await cleanupWorktreePath(
        repositoryRoot,
        worktreePath,
        commandRunner,
      ).catch(() => undefined);
    }
    throw error;
  }
}

export function resumeWorktree(
  incident: Incident,
  policy: RepositoryPolicy,
  jobId: string,
  signal?: AbortSignal,
  configuredWorktreeRoot?: string,
): Promise<PreparedWorktree> {
  return prepareWorktree(
    incident,
    policy,
    jobId,
    signal,
    configuredWorktreeRoot,
    runCommand,
    true,
  );
}

export async function loadRetainedWorktree(
  incident: Incident,
  policy: RepositoryPolicy,
  jobId: string,
  baselineRevision: string,
  configuredWorktreeRoot?: string,
): Promise<PreparedWorktree> {
  const projectRoot = resolve(
    process.env.FAULTLINE_PROJECT_ROOT
      ?? process.env.INIT_CWD
      ?? process.cwd(),
  );
  const worktreesRoot = resolve(
    configuredWorktreeRoot
      ?? process.env.FAULTLINE_WORKTREES_DIR
      ?? resolve(projectRoot, "./.faultline/worktrees"),
  );
  const safeJobId = jobId.replace(/[^\w.-]/g, "-");
  const worktreePath = resolve(worktreesRoot, safeJobId);
  assertInside(worktreesRoot, worktreePath);
  const metadata = await lstat(worktreePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("The retained investigation worktree is no longer available.");
    }
    throw error;
  });
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("The retained investigation worktree is no longer available.");
  }
  if (!policy.localPath) {
    throw new Error(`Checkout required for ${policy.slug}; choose a destination in the hub before running work.`);
  }
  return {
    path: worktreePath,
    branch:
      `faultline/${incident.id.replace(/^inc_/, "").slice(0, 12)}-${safeJobId.replace(/^job_/, "").slice(0, 8)}`,
    baselineRevision,
    instructionFiles: [],
    repositoryRoot: resolve(projectRoot, policy.localPath),
  };
}

export async function reopenRetainedWorktree(
  incident: Incident,
  policy: RepositoryPolicy,
  jobId: string,
  baselineRevision: string,
  signal?: AbortSignal,
  configuredWorktreeRoot?: string,
  commandRunner: CommandRunner = runCommand,
): Promise<PreparedWorktree> {
  if (!/^[0-9a-f]{40,64}$/i.test(baselineRevision)) {
    throw new Error("The retained worktree baseline revision is invalid.");
  }
  const repositoryRoot = await ensureRepository(policy, commandRunner);
  const projectRoot = resolve(
    process.env.FAULTLINE_PROJECT_ROOT
      ?? process.env.INIT_CWD
      ?? process.cwd(),
  );
  const worktreesRoot = resolve(
    configuredWorktreeRoot
      ?? process.env.FAULTLINE_WORKTREES_DIR
      ?? resolve(projectRoot, "./.faultline/worktrees"),
  );
  const safeJobId = jobId.replace(/[^\w.-]/g, "-");
  const worktreePath = resolve(worktreesRoot, safeJobId);
  assertInside(worktreesRoot, worktreePath);
  const branch =
    `faultline/${incident.id.replace(/^inc_/, "").slice(0, 12)}-${safeJobId.replace(/^job_/, "").slice(0, 8)}`;
  signal?.throwIfAborted();
  if (!(await reusableWorktree(worktreePath, branch, commandRunner))) {
    throw new Error("The retained investigation worktree is no longer available.");
  }
  await commandRunner(
    "git",
    ["cat-file", "-e", `${baselineRevision}^{commit}`],
    {
      cwd: worktreePath,
      signal,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    },
  );
  try {
    await commandRunner(
      "git",
      ["merge-base", "--is-ancestor", baselineRevision, "HEAD"],
      {
        cwd: worktreePath,
        signal,
        timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
      },
    );
  } catch {
    signal?.throwIfAborted();
    throw new Error(
      "The retained worktree branch no longer descends from its recorded baseline.",
    );
  }
  const instructionFiles = await discoverInstructionFiles(
    worktreePath,
    policy.setupDocs,
  );
  return {
    path: worktreePath,
    branch,
    baselineRevision: baselineRevision.toLowerCase(),
    headRevision: await currentRevision(worktreePath, commandRunner),
    instructionFiles,
    repositoryRoot,
  };
}

async function reusableWorktree(
  path: string,
  branch: string,
  commandRunner: CommandRunner,
): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink()) throw new Error(`Existing worktree path ${path} is a symbolic link.`);
    const current = await commandRunner("git", ["branch", "--show-current"], {
      cwd: path,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    });
    if (current.stdout.trim() !== branch) throw new Error(`Existing worktree at ${path} belongs to a different branch.`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function discoverInstructionFiles(worktreePath: string, candidates: string[]): Promise<string[]> {
  const instructionFiles: string[] = [];
  const canonicalRoot = await realpath(worktreePath);
  for (const candidate of candidates) {
    if (!safeRelative(candidate)) continue;
    try {
      const candidatePath = await realpath(resolve(worktreePath, candidate));
      if (!pathInside(canonicalRoot, candidatePath)) continue;
      const metadata = await stat(candidatePath);
      if (!metadata.isFile()) continue;
      instructionFiles.push(candidate);
    } catch {
      // Optional instruction file.
    }
  }
  return instructionFiles;
}

export async function cleanupWorktree(worktree: PreparedWorktree): Promise<void> {
  await cleanupWorktreePath(
    worktree.repositoryRoot,
    worktree.path,
    runCommand,
  );
}

export async function cleanupRetainedWorktree(
  incident: Incident,
  policy: RepositoryPolicy,
  jobId: string,
  configuredWorktreeRoot?: string,
): Promise<void> {
  const repositoryRoot = await ensureRepository(policy, runCommand);
  const projectRoot = resolve(
    process.env.FAULTLINE_PROJECT_ROOT
      ?? process.env.INIT_CWD
      ?? process.cwd(),
  );
  const worktreesRoot = resolve(
    configuredWorktreeRoot
      ?? process.env.FAULTLINE_WORKTREES_DIR
      ?? resolve(projectRoot, "./.faultline/worktrees"),
  );
  const worktreePath = resolve(
    worktreesRoot,
    jobId.replace(/[^\w.-]/g, "-"),
  );
  assertInside(worktreesRoot, worktreePath);
  const expectedBranch =
    `faultline/${incident.id.replace(/^inc_/, "").slice(0, 12)}-${jobId.replace(/[^\w.-]/g, "-").replace(/^job_/, "").slice(0, 8)}`;
  if (!(await reusableWorktree(worktreePath, expectedBranch, runCommand))) {
    throw new Error("The retained investigation worktree is missing.");
  }
  await cleanupWorktreePath(repositoryRoot, worktreePath, runCommand);
}

export async function assertPreparedWorktree(
  worktree: PreparedWorktree,
  defaultBranch?: string,
): Promise<void> {
  const [canonicalPath, topLevel, branch, baselineType] = await Promise.all([
    realpath(worktree.path),
    runCommand("git", ["rev-parse", "--show-toplevel"], {
      cwd: worktree.path,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    }),
    runCommand("git", ["branch", "--show-current"], {
      cwd: worktree.path,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    }),
    runCommand("git", [
      "cat-file",
      "-t",
      worktree.baselineRevision,
    ], {
      cwd: worktree.path,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    }),
  ]);
  if (!samePath(canonicalPath, await realpath(topLevel.stdout.trim()))) {
    throw new Error("The engine changed the worktree repository boundary.");
  }
  if (branch.stdout.trim() !== worktree.branch) {
    await runCommand("git", ["switch", "-C", worktree.branch], {
      cwd: worktree.path,
      timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
    });
  }
  if (baselineType.stdout.trim() !== "commit") {
    throw new Error("The assigned worktree baseline is no longer a valid commit.");
  }
  if (defaultBranch) {
    const baseline = await branchBaseline(worktree.path, worktree.baselineRevision, defaultBranch, runCommand);
    if (baseline !== worktree.baselineRevision) {
      const advancesBaseline = await runCommand("git", [
        "merge-base", "--is-ancestor", worktree.baselineRevision, baseline,
      ], { cwd: worktree.path, timeoutMs: GIT_INSPECTION_TIMEOUT_MS }).then(() => true, () => false);
      if (advancesBaseline) worktree.baselineRevision = baseline;
    }
  }
}

async function ensureRepository(
  policy: RepositoryPolicy,
  commandRunner: CommandRunner,
): Promise<string> {
  const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
  if (!policy.localPath) throw new Error(`Checkout required for ${policy.slug}; choose a destination in the hub before running work.`);
  const localPath = resolve(projectRoot, policy.localPath);
  await stat(localPath);
  await commandRunner(
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    { cwd: localPath },
  );
  return localPath;
}

async function branchBaseline(
  path: string,
  head: string,
  defaultBranch: string,
  commandRunner: CommandRunner,
): Promise<string> {
  const forkPoint = await commandRunner(
    "git",
    ["merge-base", `origin/${defaultBranch}`, "HEAD"],
    { cwd: path, timeoutMs: GIT_INSPECTION_TIMEOUT_MS },
  ).then((result) => result.stdout.trim(), () => "");
  return /^[0-9a-f]{40,64}$/i.test(forkPoint) ? forkPoint.toLowerCase() : head;
}

async function currentRevision(
  path: string,
  commandRunner: CommandRunner,
): Promise<string> {
  const value = (await commandRunner("git", ["rev-parse", "HEAD"], {
    cwd: path,
    timeoutMs: GIT_INSPECTION_TIMEOUT_MS,
  })).stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(value)) {
    throw new Error("The worktree baseline revision is invalid.");
  }
  return value;
}

async function cleanupWorktreePath(
  repositoryRoot: string,
  worktreePath: string,
  commandRunner: CommandRunner,
): Promise<void> {
  await commandRunner(
    "git",
    ["worktree", "remove", "--force", worktreePath],
    { cwd: repositoryRoot, timeoutMs: 60_000 },
  );
  await commandRunner(
    "git",
    ["worktree", "prune"],
    { cwd: repositoryRoot },
  );
}

function assertInside(root: string, target: string): void {
  if (!pathInside(resolve(root), resolve(target), false)) throw new Error(`Unsafe path outside ${basename(root)}`);
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right);
}

function safeRelative(value: string): boolean {
  return Boolean(value) && !isAbsolute(value) && !value.includes("\0") && !value.replace(/\\/g, "/").split("/").some((part) => part === "..");
}

function pathInside(root: string, target: string, allowRoot = true): boolean {
  const fromRoot = relative(resolve(root), resolve(target));
  if (fromRoot === "") return allowRoot;
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}
