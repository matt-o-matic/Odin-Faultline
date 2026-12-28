import type {
  IncidentAttention,
  RunDetail,
} from "@faultline/contracts";
import { incidentAttention } from "./incident-attention.js";

export type RunWaitingOn =
  | "nothing"
  | "operator"
  | "approval"
  | "station"
  | "queue"
  | "engine"
  | "verification"
  | "pull-request";

export interface RunBlocker {
  kind:
    | "archived"
    | "cancellation-requested"
    | "operator-control"
    | "automation-paused"
    | "pending-follow-up"
    | "pending-verification"
    | "pending-submission"
    | "pending-marker-requeue"
    | "approval"
    | "operator-submission"
    | "recurrence-decision"
    | "duplicate-review"
    | "checkout-required"
    | "blocked"
    | "failed"
    | "queued"
    | "no-eligible-station"
    | "station-unavailable"
    | "engine-working"
    | "pull-request-merge"
    | "pr-babysitting";
  detail: string;
  since?: string;
  actor?: string;
}

export interface RunBlockerSummary {
  runId: string;
  incidentId: string;
  state: RunDetail["job"]["state"];
  mode?: RunDetail["mode"];
  control?: RunDetail["control"];
  waitingOn: RunWaitingOn;
  summary: string;
  nextAction?: string;
  blockers: RunBlocker[];
  availableActions: Array<{ action: string; reason: string }>;
  unavailableActions: Array<{ action: string; reason: string }>;
  queue?: RunDetail["queue"];
  assignedStation?: RunDetail["assignedStation"];
  stations: { eligible: number; total: number; ineligibleReasons: string[] };
  prBabysitting?: { enabled: boolean; phase: string; message: string; nextCheckAt: string };
  attention: IncidentAttention[];
}

const ENGINE_STATES = new Set([
  "claimed",
  "checking-duplicates",
  "preparing-worktree",
  "running-codex",
  "running-engine",
  "opening-pr",
]);

/**
 * What a run is waiting on, derived only from its existing RunDetail
 * projection. The first blocker is the most specific answer; the rest are
 * contributing conditions. No storage or side effects.
 */
export function summarizeRunBlockers(detail: RunDetail): RunBlockerSummary {
  const { job } = detail;
  const blockers: RunBlocker[] = [];
  const add = (blocker: RunBlocker) => blockers.push(blocker);
  const pullRequests = (job.providerReferences ?? []).filter((reference) =>
    reference.kind === "pull-request" || reference.kind === "merge-request");
  const unmerged = pullRequests.filter((reference) =>
    reference.status.toUpperCase() !== "MERGED");
  const eligibleStations = detail.stationReadiness.filter((station) => station.eligible);

  if (job.archivedAt) {
    add({ kind: "archived", detail: "The run is archived; restore it before acting on it.", since: job.archivedAt, actor: job.archivedBy });
  }
  if (job.cancellationRequestedAt && !job.cancellationCompletedAt) {
    add({ kind: "cancellation-requested", detail: "Cancellation was requested and is waiting for the station to stop.", since: job.cancellationRequestedAt });
  }
  switch (job.state) {
    case "awaiting-issue-approval":
    case "awaiting-publication-approval":
      add({
        kind: "approval",
        detail: detail.approval
          ? `${detail.approval.type} approval is ${detail.approval.status}.`
          : "Publication is waiting for an approval decision.",
        since: detail.approval?.requestedAt,
      });
      break;
    case "awaiting-operator-submission":
      add({ kind: "operator-submission", detail: "An operator must submit or accept the current work." });
      break;
    case "awaiting-recurrence-decision":
      add({ kind: "recurrence-decision", detail: "An operator must choose to reopen the matched tracker item or create a new one." });
      break;
    case "possible-duplicate":
      add({ kind: "duplicate-review", detail: "A legacy possible-duplicate review must be resolved." });
      break;
    case "checkout-required":
      add({ kind: "checkout-required", detail: "An administrator must choose where the station clones the repository." });
      break;
    case "blocked":
      add({ kind: "blocked", detail: job.message || "The investigation is blocked.", since: job.updatedAt });
      break;
    case "failed":
      add({
        kind: "failed",
        detail: job.failureCheckpoint
          ? `Failed at ${job.failureCheckpoint.stage}: ${job.failureCheckpoint.detail}`
          : job.engineFailure
            ? `Engine failure (${job.engineFailure.code}).`
            : job.message || "The investigation failed.",
        since: job.failureCheckpoint?.failedAt ?? job.updatedAt,
      });
      break;
    default:
      break;
  }
  if (job.control === "operator" && job.state !== "complete") {
    add({ kind: "operator-control", detail: "The run is under operator control; automation will not continue on its own." });
  }
  if (job.t3Automation && job.t3Automation.mode !== "enabled") {
    add({
      kind: "automation-paused",
      detail: job.t3Automation.mode === "paused"
        ? "Automation is paused."
        : "Automation will pause after the current turn.",
      since: job.t3Automation.requestedAt,
      actor: job.t3Automation.requestedBy,
    });
  }
  if (job.pendingEngineFollowUp) {
    add({ kind: "pending-follow-up", detail: `A follow-up is queued for station ${job.pendingEngineFollowUp.stationId}.`, since: job.pendingEngineFollowUp.requestedAt, actor: job.pendingEngineFollowUp.requestedBy });
  }
  if (job.pendingVerificationResume) {
    add({ kind: "pending-verification", detail: `Verification (${job.pendingVerificationResume.mode ?? "run"}) is queued on the retained workspace.`, since: job.pendingVerificationResume.requestedAt, actor: job.pendingVerificationResume.requestedBy });
  }
  if (job.pendingOperatorSubmission) {
    add({ kind: "pending-submission", detail: "Submission of the current work is queued." });
  }
  if (job.pendingMarkerRequeue) {
    add({ kind: "pending-marker-requeue", detail: `A completion marker is being redelivered (attempt ${job.pendingMarkerRequeue.attempts}).`, since: job.pendingMarkerRequeue.lastAttemptAt });
  }
  if (job.state === "queued") {
    if (!eligibleStations.length) {
      add({
        kind: "no-eligible-station",
        detail: detail.stationReadiness.length
          ? `No station can take this run: ${[...new Set(detail.stationReadiness.map((station) => station.reason))].join("; ")}`
          : "No developer station is enrolled for this repository.",
      });
    } else {
      add({
        kind: "queued",
        detail: detail.queue
          ? `Queued at position ${detail.queue.position} of ${detail.queue.total}; ${eligibleStations.length} eligible station${eligibleStations.length === 1 ? "" : "s"}.`
          : "Queued for the next available station.",
      });
    }
  }
  const station = detail.assignedStation;
  if (station && !["queued", "complete", "cancelled", "duplicate"].includes(job.state)
    && (station.connectionState && station.connectionState !== "connected"
      || station.healthState && !["healthy", "unknown"].includes(station.healthState))) {
    add({
      kind: "station-unavailable",
      detail: `Station ${station.label} is ${station.connectionState ?? station.healthState}.`,
      since: station.observedAt,
    });
  }
  if (ENGINE_STATES.has(job.state) || job.state === "verifying") {
    add({ kind: "engine-working", detail: detail.pipeline?.stage ? `Working: ${detail.pipeline.stage}.` : `Working (${job.state}).`, since: job.updatedAt });
  }
  if (job.state === "complete" && unmerged.length) {
    add({
      kind: "pull-request-merge",
      detail: unmerged.some((reference) => reference.status.toUpperCase() === "CLOSED")
        ? "The pull request was closed without merging."
        : `Waiting for ${unmerged.length === 1 ? "the pull request" : `${unmerged.length} pull requests`} to merge.`,
    });
  }
  if (job.prBabysitting?.enabled && ["attention", "repairing", "requesting", "waiting"].includes(job.prBabysitting.phase)) {
    add({ kind: "pr-babysitting", detail: `PR babysitting is ${job.prBabysitting.phase}: ${job.prBabysitting.message}`, since: job.prBabysitting.updatedAt });
  }

  const actions = Object.entries(detail.actions).flatMap(([action, availability]) =>
    availability ? [{ action, ...availability }] : []);
  const waitingOn = waitingOnFor(detail, blockers);
  return {
    runId: job.id,
    incidentId: job.incidentId,
    state: job.state,
    mode: detail.mode,
    control: detail.control,
    waitingOn,
    summary: blockers[0]?.detail ?? (job.state === "complete"
      ? "The run is complete."
      : detail.pipeline?.nextAction ?? `The run is ${job.state}.`),
    nextAction: detail.pipeline?.nextAction,
    blockers,
    availableActions: actions.filter((action) => action.allowed)
      .map(({ action, reason }) => ({ action, reason })),
    unavailableActions: actions.filter((action) => !action.allowed)
      .map(({ action, reason }) => ({ action, reason })),
    ...(detail.queue ? { queue: detail.queue } : {}),
    ...(detail.assignedStation ? { assignedStation: detail.assignedStation } : {}),
    stations: {
      eligible: eligibleStations.length,
      total: detail.stationReadiness.length,
      ineligibleReasons: [...new Set(detail.stationReadiness
        .filter((candidate) => !candidate.eligible)
        .map((candidate) => `${candidate.label}: ${candidate.reason}`))],
    },
    ...(job.prBabysitting
      ? {
          prBabysitting: {
            enabled: job.prBabysitting.enabled,
            phase: job.prBabysitting.phase,
            message: job.prBabysitting.message,
            nextCheckAt: job.prBabysitting.nextCheckAt,
          },
        }
      : {}),
    attention: incidentAttention(detail.incident, job),
  };
}

function waitingOnFor(detail: RunDetail, blockers: RunBlocker[]): RunWaitingOn {
  const kinds = new Set(blockers.map((blocker) => blocker.kind));
  if (kinds.has("approval")) return "approval";
  if ([
    "archived",
    "operator-control",
    "automation-paused",
    "operator-submission",
    "recurrence-decision",
    "duplicate-review",
    "checkout-required",
    "blocked",
    "failed",
  ].some((kind) => kinds.has(kind as RunBlocker["kind"]))) return "operator";
  if (kinds.has("no-eligible-station") || kinds.has("station-unavailable")) return "station";
  if (kinds.has("pending-verification") || detail.job.state === "verifying") return "verification";
  if (kinds.has("queued")) return "queue";
  if (kinds.has("engine-working") || kinds.has("pending-follow-up")
    || kinds.has("pending-submission") || kinds.has("pending-marker-requeue")
    || kinds.has("cancellation-requested")) return "engine";
  if (kinds.has("pull-request-merge") || kinds.has("pr-babysitting")) return "pull-request";
  return "nothing";
}
