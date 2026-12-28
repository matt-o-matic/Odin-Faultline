import type { RepositoryPolicy } from "./config.js";
import type { ActiveJob } from "./worker-support.js";

export function workerHealth(input: {
  workerId: string;
  activeJobs: Map<string, ActiveJob>;
  maximumConcurrency: number;
  lastRunAt?: string;
  lastFailure?: string;
  policies: Map<string, RepositoryPolicy>;
  engineId: string;
}) {
  return {
    workerId: input.workerId,
    activeJob: input.activeJobs.keys().next().value as string | undefined,
    activeJobs: [...input.activeJobs.keys()],
    capacity: {
      active: input.activeJobs.size,
      maximum: input.maximumConcurrency,
    },
    lastRunAt: input.lastRunAt,
    lastFailure: input.lastFailure,
    repositoryPolicies: input.policies.size,
    eligibleRepositories: [...input.policies.values()]
      .filter((policy) => Boolean(policy.localPath)).length,
    writeMode: [...input.policies.values()]
      .some((policy) => policy.publication.mode === "live") ? "live" : "dry-run",
    engine: input.engineId,
  };
}
