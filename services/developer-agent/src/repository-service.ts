import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  redactCredentials,
  type AgentId,
  type RepositoryCatalogResponse,
  type RepositoryCheckoutState,
  type RepositoryCloneRequest,
  type RepositoryDesiredState,
  type RepositoryPolicy,
  type RuntimeLogBinding,
  type RuntimeProcessBinding,
} from "@faultline/contracts";
import { runCommand } from "./process.js";
import { GitHubProviderAdapter } from "./github.js";
import { parseGitHubRepositoryCatalogPage } from "./github-response.js";
import { isSameGitHubRepository } from "./github-repository-alias.js";

interface Pm2Entry {
  name?: unknown;
  pm2_env?: {
    status?: unknown;
    pm_cwd?: unknown;
    pm_out_log_path?: unknown;
    pm_err_log_path?: unknown;
  };
  status?: unknown;
  pm_cwd?: unknown;
  pm_out_log_path?: unknown;
  pm_err_log_path?: unknown;
}

const repositoriesQuery = `
  query RepositoryCatalog($endCursor: String) {
    viewer {
      login
      repositories(
        first: 100
        after: $endCursor
        affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        nodes {
          nameWithOwner
          description
          isPrivate
          url
          createdAt
          pushedAt
          viewerPermission
          defaultBranchRef { name }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`;

export async function repositoryCatalog(
  desiredState: RepositoryDesiredState,
  stationId: AgentId,
  sourceFolders: string[],
  observedCheckouts?: RepositoryCheckoutState[],
): Promise<RepositoryCatalogResponse> {
  const [github, processes, checkouts] = await Promise.all([
    discoverGitHubRepositories(),
    discoverRuntimeProcesses(),
    observedCheckouts ?? discoverRepositoryCheckouts(desiredState.configuration.repositories, stationId, sourceFolders),
  ]);
  return {
    ...github,
    configuration: desiredState.configuration,
    processes,
    desiredState: {
      revisionId: desiredState.revisionId,
      authoredAt: desiredState.authoredAt,
      authoredBy: desiredState.authoredBy,
    },
    station: {
      id: stationId,
      sourceFolders,
      checkouts,
      appliedRevisionId: desiredState.revisionId,
      providerAuthentication: [],
    },
  };
}

export function configuredSourceFolders(projectRoot: string): string[] {
  const configured = (process.env.FAULTLINE_SOURCE_FOLDERS ?? "")
    .split(process.platform === "win32" ? ";" : delimiter)
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => resolve(value));
  return uniquePaths(configured.length ? configured : [dirname(resolve(projectRoot))]);
}

export async function discoverRepositoryCheckouts(
  policies: RepositoryPolicy[],
  stationId: AgentId,
  sourceFolders: string[],
  commandRunner = runCommand,
): Promise<RepositoryCheckoutState[]> {
  const discovered = await discoverGitRepositories(sourceFolders, commandRunner);
  const observedAt = new Date().toISOString();
  const assigned = policies.filter((policy) =>
    policy.eligibleStationIds.length === 0
    || policy.eligibleStationIds.includes(stationId));
  const resolveAssignedPolicy = async (
    policy: RepositoryPolicy,
  ): Promise<RepositoryCheckoutState> => {
    const selectedPath = policy.checkoutSelections
      .find((selection) => selection.stationId === stationId)?.path
      ?? policy.localPath;
    const configuredPath = selectedPath ? resolve(selectedPath) : undefined;
    if (configuredPath && !isInsideAny(sourceFolders, configuredPath)) {
      return {
        stationId,
        repositorySlug: policy.slug,
        status: "failed",
        sourceFolders,
        detail: "The configured checkout is outside this station's source folders.",
        observedAt,
      };
    }

    if (configuredPath) {
      if (await isMatchingCheckout(
        configuredPath,
        policy.slug,
        sourceFolders,
        commandRunner,
      )) {
        return {
          stationId,
          repositorySlug: policy.slug,
          status: "available",
          sourceFolders,
          path: configuredPath,
          detail: "The tenant-selected checkout matches its Git remote.",
          observedAt,
        };
      }
      try {
        await lstat(configuredPath);
        return {
          stationId,
          repositorySlug: policy.slug,
          status: "failed",
          sourceFolders,
          path: configuredPath,
          detail: "The tenant-selected path exists but is not the requested repository checkout.",
          observedAt,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return {
            stationId,
            repositorySlug: policy.slug,
            status: "failed",
            sourceFolders,
            path: configuredPath,
            detail: "The tenant-selected checkout path could not be inspected safely.",
            observedAt,
          };
        }
      }
      return {
        stationId,
        repositorySlug: policy.slug,
        status: "checkout-required",
        sourceFolders,
        path: configuredPath,
        detail: "The tenant-selected checkout has not been materialized yet.",
        observedAt,
      };
    }

    let canonicalSlug = policy.slug;
    if (!discovered.has(canonicalSlug.toLowerCase()) && discovered.size && policy.scm.adapterId === "github") {
      try {
        const repository = await new GitHubProviderAdapter(commandRunner)
          .resolveRepository(policy.scm, { slug: policy.slug });
        canonicalSlug = repository.slug;
      } catch {
        // An unverified rename must never authorize a different checkout.
      }
    }
    const candidates = uniquePaths(discovered.get(canonicalSlug.toLowerCase()) ?? []);
    const matches: string[] = [];
    for (const candidate of candidates) {
      if (await isMatchingCheckout(
        candidate,
        canonicalSlug,
        sourceFolders,
        commandRunner,
      )) matches.push(candidate);
    }
    if (matches.length === 1) {
      return {
        stationId,
        repositorySlug: policy.slug,
        status: "available",
        sourceFolders,
        path: matches[0],
        detail: "Existing checkout discovered from its Git remote.",
        observedAt,
      };
    }
    if (matches.length > 1) {
      return {
        stationId,
        repositorySlug: policy.slug,
        status: "failed",
        sourceFolders,
        detail: "More than one matching checkout was found. Select the intended station path in the Hub.",
        observedAt,
      };
    }

    return {
      stationId,
      repositorySlug: policy.slug,
      status: "checkout-required",
      sourceFolders,
      detail: "No matching Git checkout was found beneath the configured source folders.",
      observedAt,
    };
  };
  const states: RepositoryCheckoutState[] = [];
  for (const policy of assigned) {
    const state = await resolveAssignedPolicy(policy);
    if (state.status === "available" && state.path) {
      try {
        const { stdout } = await commandRunner("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], {
          cwd: state.path, timeoutMs: 5_000, maxBuffer: 4_096,
        });
        const ref = stdout.trim();
        if (ref.startsWith("refs/remotes/origin/")) {
          await commandRunner("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
            cwd: state.path, timeoutMs: 5_000, maxBuffer: 4_096,
          });
          state.defaultBranch = ref.slice("refs/remotes/origin/".length);
        }
      } catch {
        // Older/manual checkouts may not have origin/HEAD; retain the saved policy.
      }
    }
    states.push(state);
  }
  return states;
}

export async function cloneRepositoryCheckout(
  request: RepositoryCloneRequest,
  policies: RepositoryPolicy[],
  stationId: AgentId,
  sourceFolders: string[],
  materialize: (policy: RepositoryPolicy, target: string) => Promise<void> = async () => { throw new Error("No checkout materialization adapter is configured."); },
  requireSelectedDestination = true,
): Promise<RepositoryCheckoutState> {
  if (request.stationId !== stationId) throw new Error("The checkout request targets a different developer station.");
  const policy = policies.find((candidate) => candidate.slug === request.repositorySlug);
  if (!policy) throw new Error("Repository is not authorized by active desired state.");
  if (policy.eligibleStationIds.length
    && !policy.eligibleStationIds.includes(stationId)) {
    throw new Error("Repository is not assigned to this developer station.");
  }
  const destinationRoot = resolve(request.destinationRoot);
  if (!sourceFolders.some((root) => samePath(root, destinationRoot))) {
    throw new Error("The checkout destination is not one of this station's configured source folders.");
  }
  const destination = await lstat(destinationRoot).catch(() => undefined);
  if (!destination?.isDirectory() || destination.isSymbolicLink()) {
    throw new Error("The checkout destination must be an existing non-symlink source folder.");
  }
  const repositoryName = request.repositorySlug.split("/").at(-1);
  if (!repositoryName) throw new Error("Repository name is invalid.");
  const target = resolve(destinationRoot, repositoryName);
  if (!isInside(destinationRoot, target)) throw new Error("The checkout destination is unsafe.");
  const selectedPath = policy.checkoutSelections
    .find((selection) => selection.stationId === stationId)?.path;
  if (requireSelectedDestination
    && (!selectedPath || !samePath(selectedPath, target))) {
    throw new Error("The checkout command does not match the tenant-selected desired-state path.");
  }

  try {
    await stat(target);
    if (await isMatchingCheckout(target, request.repositorySlug, sourceFolders)) {
      return checkoutState(stationId, request.repositorySlug, sourceFolders, target, "Existing checkout selected.");
    }
    throw new Error(`Destination already exists: ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const staging = await prepareCloneStaging(
    destinationRoot,
    target,
    request,
  );
  try {
    await materialize(policy, staging.checkout);
    if (!(await isMatchingCheckout(
      staging.checkout,
      request.repositorySlug,
      sourceFolders,
    ))) {
      throw new Error("Clone completed but the Git remote did not match the requested repository.");
    }
    try {
      await lstat(target);
      if (await isMatchingCheckout(
        target,
        request.repositorySlug,
        sourceFolders,
      )) {
        await removeOwnedCloneStaging(staging);
        return checkoutState(
          stationId,
          request.repositorySlug,
          sourceFolders,
          target,
          "A concurrent matching checkout was selected.",
        );
      }
      throw new Error(`Destination already exists: ${target}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(staging.checkout, target);
    await removeOwnedCloneStaging(staging);
  } catch (error) {
    await removeOwnedCloneStaging(staging);
    throw error;
  }
  if (!(await isMatchingCheckout(target, request.repositorySlug, sourceFolders))) {
    throw new Error("Materialized checkout failed final Git remote validation.");
  }
  return checkoutState(stationId, request.repositorySlug, sourceFolders, target, "Repository cloned after tenant-admin destination selection.");
}

interface CloneStaging {
  root: string;
  checkout: string;
  markerPath: string;
  marker: string;
  destinationRoot: string;
}

async function prepareCloneStaging(
  destinationRoot: string,
  target: string,
  request: RepositoryCloneRequest,
): Promise<CloneStaging> {
  const key = createHash("sha256")
    .update(`${request.stationId}\0${request.repositorySlug}\0${target}`)
    .digest("hex")
    .slice(0, 20);
  const root = resolve(destinationRoot, `.faultline-clone-${key}`);
  if (!isInside(destinationRoot, root)) {
    throw new Error("The clone staging path is unsafe.");
  }
  const markerPath = join(root, ".faultline-owned.json");
  const marker = JSON.stringify({
    schemaVersion: 1,
    nonce: randomUUID(),
    stationId: request.stationId,
    repositorySlug: request.repositorySlug,
    target,
  });
  const existing = await lstat(root).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    const existingMarker = await readCloneMarker(markerPath);
    assertCloneMarker(existingMarker, request, target);
    await removeOwnedCloneStaging({
      root,
      checkout: join(root, "checkout"),
      markerPath,
      marker: existingMarker,
      destinationRoot,
    });
  }
  await mkdir(root, { mode: 0o700 });
  await writeFile(markerPath, marker, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  return {
    root,
    checkout: join(root, "checkout"),
    markerPath,
    marker,
    destinationRoot,
  };
}

async function removeOwnedCloneStaging(staging: CloneStaging): Promise<void> {
  const root = await lstat(staging.root).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!root) return;
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("Refusing to remove an invalid clone staging path.");
  }
  const [canonicalDestination, canonicalRoot, persistedMarker] =
    await Promise.all([
      realpath(staging.destinationRoot),
      realpath(staging.root),
      readCloneMarker(staging.markerPath),
    ]);
  if (dirname(canonicalRoot) !== canonicalDestination
    || persistedMarker !== staging.marker) {
    throw new Error("Refusing to remove clone staging without its exact ownership marker.");
  }
  await rm(staging.root, { recursive: true, force: false });
}

async function readCloneMarker(path: string): Promise<string> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 4_096) {
    throw new Error("Clone staging ownership marker is invalid.");
  }
  return readFile(path, "utf8");
}

function assertCloneMarker(
  serialized: string,
  request: RepositoryCloneRequest,
  target: string,
): void {
  let value: unknown;
  try {
    value = JSON.parse(serialized) as unknown;
  } catch {
    throw new Error("Clone staging ownership marker is malformed.");
  }
  const marker = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;
  if (!marker
    || marker.schemaVersion !== 1
    || marker.stationId !== request.stationId
    || marker.repositorySlug !== request.repositorySlug
    || marker.target !== target
    || typeof marker.nonce !== "string"
    || !/^[0-9a-f-]{36}$/i.test(marker.nonce)) {
    throw new Error("Clone staging ownership marker does not match this checkout operation.");
  }
}

async function discoverGitHubRepositories(): Promise<Pick<RepositoryCatalogResponse, "github" | "repositories">> {
  const authentication = await new GitHubProviderAdapter().probeAuthentication();
  if (!authentication.authenticated) {
    return {
      github: { authenticated: false, detail: authentication.detail },
      repositories: [],
    };
  }

  const repositories: RepositoryCatalogResponse["repositories"] = [];
  let account = authentication.accountLabel;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  try {
    for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
      const args = ["api", "graphql", "-f", `query=${repositoriesQuery}`];
      if (cursor) args.push("-f", `endCursor=${cursor}`);
      const result = await runCommand("gh", args, {
        maxBuffer: 8 * 1024 * 1024,
      });
      const page = parseGitHubRepositoryCatalogPage(result.stdout);
      account = page.account;
      repositories.push(...page.repositories);
      if (!page.nextCursor) {
        cursor = undefined;
        break;
      }
      if (seenCursors.has(page.nextCursor)) {
        throw new Error("GitHub repository discovery repeated a pagination cursor.");
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return {
      github: {
        authenticated: true,
        account,
        detail: `${account ? `Connected as ${account}` : "Connected to GitHub"}${cursor ? "; repository catalog is limited to the 500 most recently pushed repositories." : ""}`,
      },
      repositories,
    };
  } catch (error) {
    return {
      github: {
        authenticated: true,
        account,
        detail: `GitHub is connected, but repository discovery failed: ${commandError(error, "Unknown error")}`,
      },
      repositories: [],
    };
  }
}

async function discoverRuntimeProcesses(): Promise<RuntimeProcessBinding[]> {
  let entries: Pm2Entry[] = [];
  try {
    const result = await runCommand("pm2", ["jlist"], { timeoutMs: 15_000, maxBuffer: 40 * 1024 * 1024 });
    entries = JSON.parse(result.stdout) as Pm2Entry[];
  } catch {
    try {
      entries = JSON.parse(await readFile(join(process.env.PM2_HOME?.trim() || join(homedir(), ".pm2"), "dump.pm2"), "utf8")) as Pm2Entry[];
    } catch {
      entries = [];
    }
  }

  const processes = entries.flatMap((entry): RuntimeProcessBinding[] => {
    if (typeof entry.name !== "string" || !entry.name) return [];
    const environment = entry.pm2_env ?? entry;
    const logs: RuntimeLogBinding[] = [];
    if (typeof environment.pm_out_log_path === "string") logs.push({ path: environment.pm_out_log_path, kind: "out" });
    if (typeof environment.pm_err_log_path === "string") logs.push({ path: environment.pm_err_log_path, kind: "error" });
    return [{
      name: entry.name,
      status: typeof environment.status === "string" ? environment.status : "unknown",
      cwd: typeof environment.pm_cwd === "string" ? environment.pm_cwd : undefined,
      logs,
    }];
  });

  const configuredLogs = (process.env.FLAT_LOG_PATHS ?? "")
    .split(process.platform === "win32" ? ";" : delimiter)
    .map((value) => value.trim())
    .filter(Boolean);
  if (configuredLogs.length) {
    processes.push({
      name: "Configured flat files",
      status: "configured",
      logs: configuredLogs.map((path) => ({ path, kind: "flat-file" })),
    });
  }
  return processes.sort((left, right) => left.name.localeCompare(right.name));
}

async function discoverGitRepositories(
  sourceFolders: string[],
  commandRunner = runCommand,
): Promise<Map<string, string[]>> {
  const repositories = new Map<string, string[]>();
  const visited = new Set<string>();
  const visit = async (candidate: string, depth: number): Promise<void> => {
    const key = pathKey(candidate);
    if (visited.has(key)) return;
    visited.add(key);
    const slug = await repositorySlugForCheckout(candidate, commandRunner);
    if (slug) {
      const slugKey = slug.toLowerCase();
      repositories.set(slugKey, [...(repositories.get(slugKey) ?? []), candidate]);
      return;
    }
    if (depth <= 0) return;
    try {
      const entries = await readdir(candidate, { withFileTypes: true });
      const directories = entries
        .filter((entry) => entry.isDirectory() && ![".git", ".faultline", "node_modules"].includes(entry.name))
        .map((entry) => resolve(candidate, entry.name));
      for (const directory of directories) {
        await visit(directory, depth - 1);
      }
    } catch {
      // Missing and inaccessible folders are reported as absent, never inferred.
    }
  };
  for (const root of uniquePaths(sourceFolders)) {
    await visit(root, 3);
  }
  return repositories;
}

async function isMatchingCheckout(
  path: string,
  slug: string,
  sourceFolders: string[],
  commandRunner = runCommand,
): Promise<boolean> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return false;
    const canonicalPath = await realpath(path);
    const canonicalRoots = await Promise.all(sourceFolders.map(async (root) => realpath(root).catch(() => resolve(root))));
    if (!canonicalRoots.some((root) => samePath(root, canonicalPath) || isInside(root, canonicalPath))) return false;
  } catch {
    return false;
  }
  const actualSlug = await repositorySlugForCheckout(path, commandRunner);
  if (!actualSlug) return false;
  if (actualSlug.toLowerCase() === slug.toLowerCase()) return true;
  return isSameGitHubRepository(slug, actualSlug, commandRunner).catch(() => false);
}

async function repositorySlugForCheckout(
  path: string,
  commandRunner = runCommand,
): Promise<string | undefined> {
  try {
    const gitMetadata = await lstat(resolve(path, ".git"));
    if (gitMetadata.isSymbolicLink()
      || (!gitMetadata.isDirectory() && !gitMetadata.isFile())) return undefined;
    const inside = await commandRunner("git", ["rev-parse", "--is-inside-work-tree"], { cwd: path, timeoutMs: 5_000 });
    if (inside.stdout.trim() !== "true") return undefined;
    const remote = await commandRunner("git", ["config", "--get", "remote.origin.url"], { cwd: path, timeoutMs: 5_000 });
    return githubSlug(remote.stdout.trim());
  } catch {
    return undefined;
  }
}

function githubSlug(remote: string): string | undefined {
  const normalized = remote.trim().replace(/\\/g, "/").replace(/\.git$/i, "");
  const match = normalized.match(/(?:github\.com[/:])([\w.-]+\/[\w.-]+)$/i);
  return match?.[1];
}

function checkoutState(
  stationId: AgentId,
  repositorySlug: string,
  sourceFolders: string[],
  path: string,
  detail: string,
): RepositoryCheckoutState {
  return {
    stationId,
    repositorySlug,
    status: "available",
    sourceFolders,
    path,
    detail,
    observedAt: new Date().toISOString(),
  };
}

function uniquePaths(paths: string[]): string[] {
  const normalized = new Map<string, string>();
  for (const path of paths) normalized.set(pathKey(path), resolve(path));
  return [...normalized.values()];
}

function isInsideAny(roots: string[], target: string): boolean {
  return roots.some((root) => samePath(root, target) || isInside(root, target));
}

function isInside(root: string, target: string): boolean {
  const path = relative(resolve(root), resolve(target));
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function pathKey(path: string): string {
  const normalized = resolve(path).replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function commandError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  const candidate = error.message.split(/\r?\n/).find((line) => line.trim());
  return redactCredentials(candidate?.trim() || fallback).slice(0, 2_000);
}
