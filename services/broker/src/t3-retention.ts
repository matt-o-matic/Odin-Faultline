import type { ArtifactCategory, ArtifactRecord } from "@faultline/contracts";

const DAY_MILLISECONDS = 86_400_000;

export interface T3RetentionSettings {
  rawDays: number;
  rollupDays: number;
}

export function currentT3RetentionSettings(): T3RetentionSettings {
  return {
    rawDays: positiveEnvironmentDays("T3_RAW_SESSION_RETENTION_DAYS", 90),
    rollupDays: positiveEnvironmentDays("T3_SESSION_ROLLUP_RETENTION_DAYS", 180),
  };
}

export function artifactRetentionDays(
  category: ArtifactCategory,
  configuredDetailedDays: number,
  settings?: T3RetentionSettings,
): number {
  if (isT3RawCategory(category)) {
    return (settings ?? currentT3RetentionSettings()).rawDays;
  }
  if (category === "t3-session-rollup") {
    return (settings ?? currentT3RetentionSettings()).rollupDays;
  }
  return configuredDetailedDays;
}

export function isT3RetentionCategory(category: ArtifactCategory): boolean {
  return isT3RawCategory(category) || category === "t3-session-rollup";
}

export function t3ArtifactExpired(
  artifact: Pick<ArtifactRecord, "category" | "createdAt">,
  now: Date,
  settings: T3RetentionSettings,
): boolean {
  if (!isT3RetentionCategory(artifact.category)) return false;
  const createdAt = Date.parse(artifact.createdAt);
  if (!Number.isFinite(createdAt)) return false;
  return createdAt + artifactRetentionDays(artifact.category, 0, settings) * DAY_MILLISECONDS
    <= now.getTime();
}

function isT3RawCategory(
  category: ArtifactCategory,
): boolean {
  return category === "t3-transcript" || category === "t3-orchestration-events";
}

function positiveEnvironmentDays(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be a whole number of days between 1 and 3650.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 3_650) {
    throw new Error(`${name} must be a whole number of days between 1 and 3650.`);
  }
  return value;
}
