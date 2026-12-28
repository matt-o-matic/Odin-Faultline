import type { EngineAdapter } from "@faultline/contracts";
import {
  FollowUpQueued,
  OperatorSubmissionRequested,
  T3StopRequested,
  type ActiveJob,
} from "./worker-support.js";

/**
 * The station-side surface for operator conversation commands. These act
 * on the worker's live pipeline map; anything not active falls back to a
 * fresh claim so the broker's durable pending markers drive the work.
 */
export interface ConversationSurface {
  activeJobs: Map<string, ActiveJob>;
  engine: EngineAdapter;
  activeEngine?: (runId: string) => EngineAdapter | undefined;
  accept(jobId: string): Promise<boolean>;
}

export function createConversationSurface(
  activeJobs: Map<string, ActiveJob>,
  engine: EngineAdapter,
  accept: (jobId: string) => Promise<boolean>,
  activeEngine?: (runId: string) => EngineAdapter | undefined,
): ConversationSurface {
  return { activeJobs, engine, accept, activeEngine };
}

export type T3AutomationCommand =
  | "pause-after-turn"
  | "stop-now"
  | "resume-automation";

export async function controlT3Automation(
  surface: ConversationSurface,
  runId: string,
  command: T3AutomationCommand,
): Promise<boolean> {
  if (command === "pause-after-turn") return pauseRunAfterTurn(surface, runId);
  if (command === "stop-now") return stopRunNow(surface, runId);
  return resumeRunAutomation(surface, runId);
}

export async function steerRun(
  surface: ConversationSurface,
  runId: string,
  message: string,
): Promise<boolean> {
  const engine = surface.activeEngine?.(runId) ?? surface.engine;
  if (!surface.activeJobs.has(runId) || !engine.steer) return false;
  await engine.steer(runId, message);
  return true;
}

export async function pauseRunAfterTurn(
  surface: ConversationSurface,
  runId: string,
): Promise<boolean> {
  const active = surface.activeJobs.get(runId);
  if (!active) return false;
  active.pauseAfterTurn = true;
  return true;
}

export async function stopRunNow(
  surface: ConversationSurface,
  runId: string,
): Promise<boolean> {
  const active = surface.activeJobs.get(runId);
  const engine = surface.activeEngine?.(runId) ?? surface.engine;
  if (!active || !active.engineTurn || !engine.interrupt) return false;
  active.stopNow = true;
  try {
    await engine.interrupt(runId);
  } finally {
    // The interrupt command changes T3's turn state; aborting the local
    // pipeline makes the broker persist a paused resumable checkpoint
    // instead of classifying the intentional stop as a failed job.
    active.controller.abort(new T3StopRequested());
  }
  return true;
}

export async function resumeRunAutomation(
  surface: ConversationSurface,
  runId: string,
): Promise<boolean> {
  const active = surface.activeJobs.get(runId);
  if (active) {
    active.pauseAfterTurn = false;
    active.stopNow = false;
    return true;
  }
  return surface.accept(runId);
}

export async function queueRunFollowUp(
  surface: ConversationSurface,
  runId: string,
): Promise<boolean> {
  const active = surface.activeJobs.get(runId);
  if (active) {
    // Only a live engine turn is interrupted for a follow-up; every
    // other phase (worktree preparation, verification, publication)
    // finishes, and the broker's durable pending follow-up requeues
    // the run at the next boundary or terminal state.
    if (active.engineTurn) active.controller.abort(new FollowUpQueued());
    return true;
  }
  return surface.accept(runId);
}

export function setEngineTurn(
  activeJobs: Map<string, ActiveJob>,
  runId: string,
  value: boolean,
): void {
  const active = activeJobs.get(runId);
  if (active) active.engineTurn = value;
}

export function abortAllRuns(activeJobs: Map<string, ActiveJob>): number {
  for (const active of activeJobs.values()) {
    active.controller.abort(
      new Error("Investigation cancelled for Device decommission."),
    );
  }
  return activeJobs.size;
}

export async function submitRunCurrentWork(
  surface: ConversationSurface,
  runId: string,
): Promise<boolean> {
  const active = surface.activeJobs.get(runId);
  if (active) {
    // Only a live engine turn is interrupted; a claim that is already
    // preparing or verifying this submission must never be aborted by a
    // redelivered interrupt for the same request.
    if (active.engineTurn) {
      active.controller.abort(new OperatorSubmissionRequested());
    }
    return true;
  }
  return surface.accept(runId);
}
