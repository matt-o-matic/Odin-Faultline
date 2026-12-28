import type { RunActionAvailability, RunDetail } from "@faultline/contracts";

type RunActions = RunDetail["actions"];

/**
 * Run write tools that map one-to-one onto a server-projected run action.
 * The MCP server offers exactly what the console's run banner offers.
 */
export const RUN_TOOL_ACTIONS = {
  restart_investigation: "retry",
  steer_run: "steer",
  queue_follow_up: "followUp",
  pause_after_turn: "pauseAfterTurn",
  stop_now: "stopNow",
  resume_automation: "resumeAutomation",
  submit_current_work: "submitCurrentWork",
  accept_current_work: "acceptWork",
  run_verification: "revalidate",
  accept_failed_verification: "acceptVerification",
  set_run_priority: "setPriority",
  cancel_run: "cancel",
  archive_run: "archive",
  restore_run: "restore",
} as const satisfies Record<string, keyof RunActions>;

export type ActionRunTool = keyof typeof RUN_TOOL_ACTIONS;

const unavailable = (reason: string) => ({ allowed: false, reason });

export function runAction(detail: RunDetail, action: keyof RunActions): RunActionAvailability {
  return detail.actions[action] ?? unavailable("The server does not offer this action for this run.");
}

function openPullRequest(detail: RunDetail): boolean {
  return detail.job.providerReferences.some((reference) =>
    (reference.kind === "pull-request" || reference.kind === "merge-request")
    && reference.status.toUpperCase() === "OPEN");
}

/** Gates for run tools that combine an action with the console's own display rule. */
export const composedRunGates = {
  request_verification_repair: (detail: RunDetail): RunActionAvailability => detail.mode !== "failed"
    ? unavailable("Verification repair is offered only for a failed run.")
    : runAction(detail, "followUp"),
  address_pr_reviews: (detail: RunDetail): RunActionAvailability => !openPullRequest(detail)
    ? unavailable("This run has no open pull request.")
    : runAction(detail, "followUp"),
  // Enabling follows the console rule; switching babysitting off is always offered.
  set_pr_babysitting: (detail: RunDetail): RunActionAvailability => runAction(detail, "followUp"),
  change_run_model: (detail: RunDetail): RunActionAvailability => {
    if (!detail.job.t3ThreadId) return unavailable("Only a run with a T3 thread can change models.");
    const steer = runAction(detail, "steer");
    return steer.allowed ? steer : runAction(detail, "followUp");
  },
  decide_publication_approval: (detail: RunDetail): RunActionAvailability =>
    detail.mode === "decision-approval" && detail.approval?.status === "pending"
      ? runAction(detail, "approve")
      : unavailable("This run has no pending publication approval."),
  resolve_duplicate_or_recurrence: (detail: RunDetail): RunActionAvailability => {
    if (detail.mode === "legacy-duplicate-review") return runAction(detail, "resolveLegacyDuplicate");
    if (detail.mode === "decision-recurrence") {
      const reopen = runAction(detail, "recurrenceReopen");
      return reopen.allowed ? reopen : runAction(detail, "recurrenceCreateNew");
    }
    return unavailable("This run is not waiting on a duplicate or recurrence decision.");
  },
} as const;

/** Every run tool with whether it is available now and the server's reason. */
export function runToolAvailability(detail: RunDetail): Array<{ tool: string; allowed: boolean; reason: string }> {
  return [
    ...Object.entries(RUN_TOOL_ACTIONS).map(([tool, action]) => ({ tool, ...runAction(detail, action) })),
    ...Object.entries(composedRunGates).map(([tool, gate]) => ({ tool, ...gate(detail) })),
  ];
}
