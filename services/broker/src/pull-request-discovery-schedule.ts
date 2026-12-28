/**
 * How often a station checks GitHub for a PR on a run that has none recorded.
 * The run's Hub activity clock sets the pace, not its age: every five minutes
 * while it was active within a day, hourly until thirty days without
 * activity, then not at all. New Hub activity on the run restores the
 * five-minute pace.
 */
export const PULL_REQUEST_DISCOVERY_SCHEDULE = {
  activeWindowSeconds: 24 * 60 * 60,
  stopAfterSeconds: 30 * 24 * 60 * 60,
  activeIntervalSeconds: 5 * 60,
  idleIntervalSeconds: 60 * 60,
} as const;

/** Seconds until the next PR check, or undefined once checking has stopped. */
export function pullRequestDiscoveryIntervalSeconds(
  lastActivityAt: string | undefined,
  now: string,
): number | undefined {
  const schedule = PULL_REQUEST_DISCOVERY_SCHEDULE;
  const activity = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
  const idleSeconds = Number.isNaN(activity) ? 0 : (Date.parse(now) - activity) / 1_000;
  if (idleSeconds >= schedule.stopAfterSeconds) return undefined;
  return idleSeconds >= schedule.activeWindowSeconds
    ? schedule.idleIntervalSeconds
    : schedule.activeIntervalSeconds;
}
