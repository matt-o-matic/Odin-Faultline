import { statfs } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, resolve } from "node:path";

export function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user
      + cpu.times.nice
      + cpu.times.sys
      + cpu.times.idle
      + cpu.times.irq;
  }
  return { idle, total };
}

export interface StationCapacityInput {
  limits: {
    maxMemoryMb: number;
    maxCpuPercent: number;
    minimumFreeDiskMb: number;
  };
  previousCpuSample: { idle: number; total: number };
  diskRoot: string;
  redact: (value: string) => string;
}

export interface StationCapacityResult {
  ok: boolean;
  failure?: string;
  cpuSample: { idle: number; total: number };
}

export async function stationCapacityAvailable(
  input: StationCapacityInput,
): Promise<StationCapacityResult> {
  const { limits, previousCpuSample, diskRoot, redact } = input;
  const residentMb = process.memoryUsage().rss / (1024 * 1024);
  const cpuSample = cpuTimes();
  if (residentMb > limits.maxMemoryMb) {
    return {
      ok: false,
      cpuSample,
      failure: `Station memory pressure (${Math.ceil(residentMb)} MiB) exceeds the configured ${limits.maxMemoryMb} MiB start limit.`,
    };
  }
  const elapsedCpu = cpuSample.total - previousCpuSample.total;
  const idleCpu = cpuSample.idle - previousCpuSample.idle;
  const cpuLoadPercent = elapsedCpu > 0
    ? Math.max(0, Math.min(100, ((elapsedCpu - idleCpu) / elapsedCpu) * 100))
    : 0;
  if (cpuLoadPercent > limits.maxCpuPercent) {
    return {
      ok: false,
      cpuSample,
      failure: `Station CPU pressure (${Math.round(cpuLoadPercent)}%) exceeds the configured ${limits.maxCpuPercent}% start limit.`,
    };
  }
  try {
    const disk = await statfsNearestExisting(diskRoot);
    const freeMb = Number(disk.bavail * disk.bsize) / (1024 * 1024);
    if (freeMb < limits.minimumFreeDiskMb) {
      return {
        ok: false,
        cpuSample,
        failure: `Station free disk (${Math.floor(freeMb)} MiB) is below the configured ${limits.minimumFreeDiskMb} MiB start limit.`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      cpuSample,
      failure: `Station disk capacity could not be verified: ${redact(error instanceof Error ? error.message : String(error)).slice(0, 1_000)}`,
    };
  }
  return { ok: true, cpuSample };
}

export async function statfsNearestExisting(path: string) {
  let candidate = resolve(path);
  for (;;) {
    try {
      return await statfs(candidate);
    } catch (error) {
      const parent = dirname(candidate);
      if (
        parent === candidate
        || (error as NodeJS.ErrnoException).code !== "ENOENT"
      ) {
        throw error;
      }
      candidate = parent;
    }
  }
}
