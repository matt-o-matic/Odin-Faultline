import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve, win32 } from "node:path";
import {
  RepositoryConfigurationSchema,
  RepositoryDesiredStateSchema,
  RepositoryPolicySchema,
  type RepositoryConfiguration,
  type RepositoryDesiredState,
  type RepositoryPolicy,
} from "@faultline/contracts";

export type { RepositoryPolicy } from "@faultline/contracts";

export async function loadRepositoryPolicies(path: string): Promise<Map<string, RepositoryPolicy>> {
  const configuration = await loadRepositoryConfiguration(path);
  return new Map(configuration.repositories.map((policy) => [policy.slug, policy]));
}

export async function loadRepositoryDesiredState(path: string): Promise<RepositoryDesiredState | undefined> {
  try {
    const content = await readFile(resolve(path), "utf8");
    return RepositoryDesiredStateSchema.parse(JSON.parse(content));
  } catch {
    return undefined;
  }
}

export async function saveRepositoryDesiredState(path: string, input: unknown): Promise<RepositoryDesiredState> {
  const desiredState = RepositoryDesiredStateSchema.parse(input);
  const target = resolve(path);
  const temporary = `${target}.${process.pid}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(desiredState, null, 2)}\n`, "utf8");
  await rename(temporary, target);
  return desiredState;
}

export async function applyRepositoryDesiredState<Prepared>(
  path: string,
  input: unknown,
  previous: RepositoryDesiredState,
  prepare: (state: RepositoryDesiredState) => Promise<Prepared>,
  activate: (
    state: RepositoryDesiredState,
    prepared: Prepared,
  ) => void,
  rollback: (state: RepositoryDesiredState) => void,
): Promise<RepositoryDesiredState> {
  const next = RepositoryDesiredStateSchema.parse(input);
  const prepared = await prepare(next);
  const persisted = await saveRepositoryDesiredState(path, next);
  try {
    activate(persisted, prepared);
    return persisted;
  } catch (error) {
    const failures: unknown[] = [error];
    try {
      rollback(previous);
    } catch (rollbackError) {
      failures.push(rollbackError);
    }
    try {
      await saveRepositoryDesiredState(path, previous);
    } catch (persistenceError) {
      failures.push(persistenceError);
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Desired-state activation and rollback failed.",
      );
    }
    throw error;
  }
}

export async function loadRepositoryConfiguration(path: string): Promise<RepositoryConfiguration> {
  try {
    const content = await readFile(resolve(path), "utf8");
    return RepositoryConfigurationSchema.parse(JSON.parse(content));
  } catch {
    return RepositoryConfigurationSchema.parse({});
  }
}

export async function saveRepositoryPolicy(path: string, input: unknown): Promise<RepositoryConfiguration> {
  const policy = RepositoryPolicySchema.parse(input);
  const configuration = await loadRepositoryConfiguration(path);
  const claimedServices = new Set(policy.associations.services);
  const claimedProcesses = new Set(policy.associations.processes);
  const claimedLogPaths = new Set(policy.associations.logPaths.map(normalizeBinding));
  const repositories = configuration.repositories
    .filter((item) => item.slug !== policy.slug)
    .map((item) => ({
      ...item,
      associations: {
        services: item.associations.services.filter((service) => !claimedServices.has(service)),
        processes: item.associations.processes.filter((processName) => !claimedProcesses.has(processName)),
        logPaths: item.associations.logPaths.filter((logPath) => !claimedLogPaths.has(normalizeBinding(logPath))),
      },
    }));
  repositories.push(policy);
  repositories.sort((left, right) => left.slug.localeCompare(right.slug));
  const next = RepositoryConfigurationSchema.parse({ ...configuration, repositories });
  await writeConfiguration(path, next);
  return next;
}

export async function removeRepositoryPolicy(path: string, slug: string): Promise<RepositoryConfiguration> {
  const configuration = await loadRepositoryConfiguration(path);
  const next = RepositoryConfigurationSchema.parse({
    ...configuration,
    repositories: configuration.repositories.filter((policy) => policy.slug !== slug),
  });
  await writeConfiguration(path, next);
  return next;
}

async function writeConfiguration(path: string, configuration: RepositoryConfiguration): Promise<void> {
  const target = resolve(path);
  const temporary = `${target}.${process.pid}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temporary, `${JSON.stringify(configuration, null, 2)}\n`, "utf8");
  await rename(temporary, target);
}

function normalizeBinding(value: string): string {
  return win32.isAbsolute(value)
    ? win32.normalize(value).replace(/\\/g, "/").toLowerCase()
    : value;
}
