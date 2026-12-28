import type { InvestigationJob } from "./runtime.js";

/**
 * The fixed instruction behind "Ask {engine} to fix" on a failed
 * verification. The console and the MCP server build the same follow-up
 * from it so neither surface can drift from the other.
 */
export const VERIFICATION_REPAIR_FOLLOW_UP =
  "Fix the failed trusted verification in the retained workspace. Continue "
  + "from the existing engine task and worktree; do not repeat completed "
  + "investigation, duplicate search, or worktree setup. Inspect the latest "
  + "verification attempt and command results, make the smallest necessary "
  + "correction, run focused validation, then report what changed so Faultline "
  + "can re-run the configured verification.";

const FOLLOW_UP_LIMIT = 4_000;
const OUTPUT_FIELD_LIMIT = 1_200;

/** The bounded tail of captured command output, marked when truncated. */
export function outputTail(value: string): string {
  if (!value) return "(empty)";
  if (value.length <= OUTPUT_FIELD_LIMIT) return value;
  const marker = "[earlier output truncated]\n";
  return marker + value.slice(-(OUTPUT_FIELD_LIMIT - marker.length));
}

/** The follow-up message that asks the engine to repair a failed verification. */
export function verificationRepairFollowUp(
  run: InvestigationJob,
): string {
  const latestFailedAttempt = [...(run.verificationAttempts ?? [])]
    .reverse()
    .find((attempt) => attempt.status === "failed" && attempt.result);
  const verification = latestFailedAttempt?.result
    ?? (run.verification?.passed === false ? run.verification : undefined);
  const failedCommand = [...(verification?.commandResults ?? [])]
    .reverse()
    .find((result) => !result.passed);
  const command = failedCommand?.command
    ?? verification?.commands.at(-1);
  const commandText = command
    ? JSON.stringify(command).slice(0, 300)
    : "(not captured by the station)";
  const failure = (failedCommand?.failure ?? verification?.summary
    ?? "The station did not capture a structured failure reason.")
    .slice(0, 400);
  const stdout = outputTail(failedCommand?.stdout ?? "");
  const stderr = outputTail(failedCommand?.stderr ?? "");

  return `${VERIFICATION_REPAIR_FOLLOW_UP}\n\nLatest failed validation command evidence:\nCommand: ${commandText}\nFailure: ${failure}\nstdout (tail):\n${stdout}\nstderr (tail):\n${stderr}`
    .slice(0, FOLLOW_UP_LIMIT);
}
