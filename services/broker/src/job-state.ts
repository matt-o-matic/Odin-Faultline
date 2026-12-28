import { randomUUID } from "node:crypto";
import type {
  IncidentState,
  IncidentStatus,
  JobState,
  TimelineEvent,
} from "@faultline/contracts";

/**
 * How long a station may go without renewing a claimed investigation
 * before the broker treats the station as gone. Stations renew about
 * once a minute, so this tolerates several missed renewals and a broker
 * restart without expiring a healthy run, while an operator waits at
 * most ten minutes to take over a run whose station has disappeared.
 */
export const JOB_LEASE_SECONDS = 600;
export const JOB_LEASE_MILLISECONDS = JOB_LEASE_SECONDS * 1_000;

export function statusForJob(
  state: JobState,
  current: IncidentStatus = "investigating",
): IncidentStatus {
  if (state === "duplicate") return "known";
  if (state === "possible-duplicate") return "known";
  if (state === "complete") return "triaged";
  if (state === "blocked" || state === "cancelled") return current;
  if (state === "failed") return "failed";
  if (state === "queued") return "queued";
  return "investigating";
}

export function stateForJob(state: JobState): IncidentState {
  if (state === "complete") return "active";
  if (state === "duplicate") return "open";
  if (["possible-duplicate", "blocked", "cancelled", "failed"].includes(state)) {
    return "blocked";
  }
  if (state === "queued") return "open";
  return "active";
}

export function isTerminalJob(state: JobState): boolean {
  return [
    "duplicate",
    "possible-duplicate",
    "blocked",
    "cancelled",
    "failed",
    "complete",
  ].includes(state);
}

export function isOpenInvestigationForQuota(state: JobState): boolean {
  return ![
    "duplicate",
    "blocked",
    "cancelled",
    "failed",
    "complete",
  ].includes(state);
}

export function humanizeJobState(state: JobState): string {
  return state
    .split("-")
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Records a run transition on an incident timeline, newest first. A station
 * reports progress many times a second while its engine runs, repeating the
 * same state and message; recording each report would rewrite the incident
 * and publish an incident change to every console on every report.
 */
export function recordJobTimelineEvent(
  timeline: TimelineEvent[],
  event: Omit<TimelineEvent, "id">,
): boolean {
  const latest = timeline[0];
  if (latest
    && latest.kind === event.kind
    && latest.label === event.label
    && latest.detail === event.detail) return false;
  timeline.unshift({ id: randomUUID(), ...event });
  return true;
}
