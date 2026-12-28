import { GitHubRepositoryMismatchError } from "./github-response.js";
import type { CommandRunner } from "./process.js";

const slugPattern = /^[\w.-]+\/[\w.-]+$/;

export async function parseGitHubRepositoryResponse<T>(
  output: string,
  repository: string,
  execute: CommandRunner,
  parse: (output: string, repository: string) => T,
): Promise<T> {
  try {
    return parse(output, repository);
  } catch (error) {
    if (!(error instanceof GitHubRepositoryMismatchError)
      || !await isSameGitHubRepository(repository, error.actualSlug, execute)) throw error;
    return parse(output, error.actualSlug);
  }
}

/** Resolves both names through GitHub so a rename or transfer is accepted only when GitHub confirms it. */
export async function isSameGitHubRepository(first: string, second: string, execute: CommandRunner): Promise<boolean> {
  if (!slugPattern.test(first) || !slugPattern.test(second)) return false;
  const identities = [];
  for (const slug of [first, second]) {
    const { stdout } = await execute("gh", [
      "api", "--method", "GET", `repos/${slug}`,
      "--jq", "{id,full_name,html_url}",
    ], { maxBuffer: 64 * 1024 });
    let value: { id?: unknown; full_name?: unknown; html_url?: unknown };
    try { value = JSON.parse(stdout); } catch { return false; }
    if (!value || !Number.isSafeInteger(value.id) || Number(value.id) <= 0
      || typeof value.full_name !== "string"
      || !slugPattern.test(value.full_name)
      || value.html_url !== `https://github.com/${value.full_name}`) return false;
    identities.push(value);
  }
  return identities[0]!.id === identities[1]!.id && identities[0]!.full_name === identities[1]!.full_name;
}
