import {
  redactCredentials,
  type AgentPlatform,
  type CommandRecord,
  type RepositoryCheckoutState,
  type RepositoryPolicy,
} from "@faultline/contracts";
import { targetChildPath, targetPathEquals } from "./target-path.js";

export function projectRepositoryCheckouts(input: {
  stationId: string;
  stationOs: AgentPlatform["os"];
  sourceFolders: string[];
  policies: RepositoryPolicy[];
  observed: RepositoryCheckoutState[];
  commands: CommandRecord[];
}): RepositoryCheckoutState[] {
  const assigned = input.policies.filter((policy) =>
    policy.eligibleStationIds.length === 0
    || policy.eligibleStationIds.includes(input.stationId));
  const assignedSlugs = new Set(assigned.map((policy) => policy.slug));
  const projected = new Map(
    input.observed
      .filter((state) =>
        state.stationId === input.stationId
        && assignedSlugs.has(state.repositorySlug))
      .map((state) => [state.repositorySlug, state]),
  );
  const latestCommands = latestCloneCommands(
    input.commands,
    input.stationId,
  );
  for (const policy of assigned) {
    const command = latestCommands.get(policy.slug);
    if (!command) continue;
    const selection = policy.checkoutSelections.find(
      (candidate) => candidate.stationId === input.stationId,
    );
    if (!selection || !commandMatchesSelection(
      command,
      selection.path,
      input.stationOs,
    )) continue;
    const current = projected.get(policy.slug);
    if (current?.status === "available") continue;
    projected.set(policy.slug, projectCommand(
      command,
      current,
      input.stationId,
      input.sourceFolders,
      selection.path,
    ));
  }
  return [...projected.values()].sort((left, right) =>
    left.repositorySlug.localeCompare(right.repositorySlug));
}

function latestCloneCommands(
  commands: CommandRecord[],
  stationId: string,
): Map<string, CommandRecord> {
  const latest = new Map<string, CommandRecord>();
  for (const command of commands) {
    if (command.envelope.payload.type !== "developer.repository.clone"
      || command.envelope.target.kind !== "agent"
      || command.envelope.target.agentId !== stationId
      || command.envelope.payload.data.stationId !== stationId) continue;
    const slug = command.envelope.payload.data.repositorySlug;
    const prior = latest.get(slug);
    if (!prior || Date.parse(command.updatedAt) >= Date.parse(prior.updatedAt)) {
      latest.set(slug, command);
    }
  }
  return latest;
}

function commandMatchesSelection(
  command: CommandRecord,
  selectedPath: string,
  os: AgentPlatform["os"],
): boolean {
  if (command.envelope.payload.type !== "developer.repository.clone") {
    return false;
  }
  const repositoryName = command.envelope.payload.data.repositorySlug
    .split("/").at(-1);
  if (!repositoryName) return false;
  try {
    return targetPathEquals(
      os,
      targetChildPath(
        os,
        command.envelope.payload.data.destinationRoot,
        repositoryName,
      ),
      selectedPath,
    );
  } catch {
    return false;
  }
}

function projectCommand(
  command: CommandRecord,
  current: RepositoryCheckoutState | undefined,
  stationId: string,
  sourceFolders: string[],
  path: string,
): RepositoryCheckoutState {
  const pending = ["queued", "leased", "acknowledged", "running"]
    .includes(command.state);
  if (pending) {
    return {
      stationId,
      repositorySlug: cloneSlug(command),
      status: "cloning",
      sourceFolders,
      path,
      detail: command.state === "queued"
        ? "Clone is queued for the selected developer station."
        : "The selected developer station is materializing this checkout.",
      observedAt: command.updatedAt,
    };
  }
  if (command.state === "succeeded") {
    return current?.status === "available"
      ? current
      : {
          stationId,
          repositorySlug: cloneSlug(command),
          status: "failed",
          sourceFolders,
          path,
          detail: "The clone command completed, but the station has not reported a matching checkout.",
          observedAt: command.updatedAt,
        };
  }
  return {
    stationId,
    repositorySlug: cloneSlug(command),
    status: "failed",
    sourceFolders,
    path,
    detail: safeDetail(
      command.message,
      `The clone command ended in ${command.state}.`,
    ),
    observedAt: command.updatedAt,
  };
}

function cloneSlug(command: CommandRecord): string {
  if (command.envelope.payload.type !== "developer.repository.clone") {
    throw new Error("Expected a repository clone command.");
  }
  return command.envelope.payload.data.repositorySlug;
}

function safeDetail(value: string | undefined, fallback: string): string {
  return redactCredentials(value?.trim() || fallback)
    .replace(
      /\b(token|password|secret|authorization)\b\s*(?:[:=]\s*|\s+)\S+/gi,
      "$1 [REDACTED]",
    )
    .replace(/\s+/g, " ")
    .slice(0, 2_000);
}
