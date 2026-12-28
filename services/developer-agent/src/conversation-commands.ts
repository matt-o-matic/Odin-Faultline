import type { CommandExecutionResult } from "@faultline/agent-runtime";
import type { DeveloperWorker } from "./worker.js";

export async function deliverInvestigationSteering(
  worker: DeveloperWorker,
  runId: string,
  message: string,
): Promise<CommandExecutionResult> {
  return await worker.steer(runId, message)
    ? { state: "succeeded", message: "Steering message delivered to the active T3 turn." }
    : { state: "rejected", message: "The investigation has no active steerable T3 turn on this station." };
}

export async function pauseInvestigationAfterTurn(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.controlT3(runId, "pause-after-turn")
    ? { state: "succeeded", message: "T3 automation will pause after the active turn." }
    : { state: "rejected", message: "The investigation has no active T3 turn on this station." };
}

export async function stopInvestigationNow(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.controlT3(runId, "stop-now")
    ? { state: "succeeded", message: "The active T3 turn is being interrupted." }
    : { state: "rejected", message: "The investigation has no active interruptible T3 turn on this station." };
}

export async function resumeInvestigationAutomation(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.controlT3(runId, "resume-automation")
    ? { state: "succeeded", message: "T3 automation resume accepted by this station." }
    : { state: "rejected", message: "The paused T3 investigation is not available on this station." };
}

export async function acceptInvestigationFollowUp(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.followUp(runId)
    ? { state: "succeeded", message: "Engine follow-up accepted on the retained task." }
    : { state: "rejected", message: "The retained engine task is not currently available on this station." };
}

export async function acceptInvestigationRevalidation(
  worker: DeveloperWorker,
  runId: string,
  mode: "run" | "accept",
): Promise<CommandExecutionResult> {
  return await worker.revalidate(runId, mode)
    ? {
        state: "succeeded",
        message: mode === "accept"
          ? "Workspace verification override accepted by this station."
          : "Workspace verification accepted by this station.",
      }
    : {
        state: "rejected",
        message: mode === "accept"
          ? "The requested verification override was not eligible for this station."
          : "The requested workspace verification was not eligible for this station.",
      };
}

export async function acceptOperatorSubmission(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.submitCurrentWork(runId)
    ? {
        state: "succeeded",
        message:
          "Submission of the current work accepted; any running turn is being interrupted.",
      }
    : {
        state: "rejected",
        message:
          "The investigation is not available for submission on this station.",
      };
}

export async function removeInvestigationWorkspace(
  worker: DeveloperWorker,
  runId: string,
): Promise<CommandExecutionResult> {
  return await worker.cleanupWorkspace(runId)
    ? { state: "succeeded", message: "Retained engine workspace removed." }
    : { state: "rejected", message: "The retained engine workspace is not owned by this station." };
}
