import type { InvestigationJob } from "@faultline/contracts";
import { isTerminalJob } from "./store-data.js";

/**
 * The claimed-update transition table: which state a station may report
 * next for an investigation it currently holds. Terminal failure and
 * cancellation are reachable from any non-terminal state.
 */
export function canTransitionClaimedJob(
  from: InvestigationJob["state"],
  to: InvestigationJob["state"],
): boolean {
  if (from === to) return true;
  if (to === "cancelled" || to === "failed") return !isTerminalJob(from);
  const transitions: Partial<Record<InvestigationJob["state"], InvestigationJob["state"][]>> = {
    claimed: ["checking-duplicates", "preparing-worktree", "blocked"],
    "checking-duplicates": [
      "preparing-worktree",
      "duplicate",
      "possible-duplicate",
      "awaiting-recurrence-decision",
      "blocked",
    ],
    "preparing-worktree": [
      "awaiting-issue-approval",
      "running-engine",
      "verifying",
      "blocked",
    ],
    "awaiting-issue-approval": ["running-engine", "blocked"],
    "running-codex": ["verifying", "blocked"],
    // A follow-up on an already published review request skips the
    // verification gate: it either pushes to the existing branch and
    // completes, or parks for the operator when automation is paused.
    "running-engine": [
      "verifying",
      "blocked",
      "awaiting-operator-submission",
      "opening-pr",
      "complete",
    ],
    verifying: [
      "running-engine",
      "blocked",
      "awaiting-publication-approval",
      "awaiting-operator-submission",
      "opening-pr",
      "complete",
    ],
    "awaiting-publication-approval": ["opening-pr", "blocked"],
    "opening-pr": ["complete"],
  };
  return transitions[from]?.includes(to) ?? false;
}
