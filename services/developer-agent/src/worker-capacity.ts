import type { RepositoryPolicy } from "./config.js";
import {
  stationCapacityAvailable,
  type StationCapacityResult,
} from "./station-capacity.js";

export async function waitForDeveloperIdle(isActive: () => boolean): Promise<void> {
  while (isActive()) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}

export async function workerCapacityAvailable(input: {
  limits: {
    maxMemoryMb: number;
    maxCpuPercent: number;
    minimumFreeDiskMb: number;
  };
  previousCpuSample: { idle: number; total: number };
  worktreeRoot?: string;
  policies: ReadonlyMap<string, RepositoryPolicy>;
  redact: (value: string) => string;
}): Promise<StationCapacityResult> {
  return stationCapacityAvailable({
    limits: input.limits,
    previousCpuSample: input.previousCpuSample,
    diskRoot: input.worktreeRoot
      ?? [...input.policies.values()].find((policy) => policy.localPath)?.localPath
      ?? process.cwd(),
    redact: input.redact,
  });
}
