import { redactCredentials, type EngineSessionProgress, type InvestigationJob, type JobUpdate } from "@faultline/contracts";
import { ExecutionLimitExceeded, InvestigationExecutionBudget } from "./execution-budget.js";
import { engineFailureUpdate } from "./t3-worker-support.js";
import { interruptedPipelineUpdate, InvestigationApprovalParked, InvestigationCancelled, InvestigationLeaseLost, T3StopRequested, T3TurnInterrupted, type ActiveJob, type BrokerRequest, type ClaimedJob } from "./worker-support.js";
import { persistInterruptedT3Checkpoint } from "./worker-t3-archive.js";

export async function executeWorkerJob(input: {
  job: ClaimedJob;
  controller: AbortController;
  executionLimitMinutes: number;
  activeJobs: Map<string, ActiveJob>;
  brokerRequest: BrokerRequest;
  run(job: ClaimedJob, signal: AbortSignal, budget: InvestigationExecutionBudget): Promise<void>;
  update(jobId: string, update: JobUpdate): Promise<InvestigationJob | undefined>;
  publishInvestigationComment(jobId: string, portalRunUrl?: string): Promise<void>;
  setLastFailure(value: string | undefined): void;
  setLastRunAt(value: string): void;
  progressFor(jobId: string): EngineSessionProgress | undefined;
  capacityChanged?(): void | Promise<void>;
}): Promise<void> {
  const { job, controller } = input;
  const budget = new InvestigationExecutionBudget(
    controller,
    input.executionLimitMinutes,
    job.executionChargedMilliseconds ?? 0,
  );
  budget.start();
  try {
    await input.run(job, controller.signal, budget);
    input.setLastFailure(undefined);
  } catch (error) {
    if (error instanceof InvestigationApprovalParked) {
      input.setLastFailure(undefined);
      return;
    }
    if (error instanceof InvestigationLeaseLost || controller.signal.reason instanceof InvestigationLeaseLost) {
      input.setLastFailure(error instanceof Error ? error.message : "Investigation lease was lost.");
      return;
    }
    // A stop from the console aborts the pipeline with T3StopRequested; a
    // stop from the T3 client surfaces as a T3TurnInterrupted error. Both
    // park the run for the operator with the thread retained.
    const stopReason = controller.signal.reason instanceof T3StopRequested
      ? controller.signal.reason
      : error instanceof T3TurnInterrupted
        ? error
        : undefined;
    const stopCheckpoint = stopReason
      ? await persistInterruptedT3Checkpoint({ brokerRequest: input.brokerRequest, job, progress: input.progressFor(job.id) })
      : undefined;
    const interruption = interruptedPipelineUpdate(stopReason ?? controller.signal.reason, job);
    if (interruption) {
      await input.update(job.id, { ...interruption, ...stopCheckpoint });
      return;
    }
    const timedOut = controller.signal.reason instanceof ExecutionLimitExceeded;
    const failure = timedOut ? controller.signal.reason : error;
    const message = redactCredentials(failure instanceof Error ? failure.message : String(failure)).slice(0, 2_000);
    input.setLastFailure(message);
    try {
      await input.update(job.id, {
        state: !timedOut && (controller.signal.aborted || error instanceof InvestigationCancelled) ? "cancelled" : "failed",
        message,
        ...engineFailureUpdate(failure),
        pendingEngineFollowUp: job.pendingEngineFollowUp ? null : undefined,
      });
    } catch (updateError) {
      if (!(updateError instanceof InvestigationLeaseLost)) throw updateError;
    }
  } finally {
    // Paced updates still waiting to go out must reach the broker while
    // this station holds the run; afterwards they would be refused.
    await input.activeJobs.get(job.id)?.updates?.drain();
    if (!(controller.signal.reason instanceof InvestigationLeaseLost)) {
      await input.publishInvestigationComment(job.id, job.portalRunUrl).catch((error) => {
        input.setLastFailure(redactCredentials(error instanceof Error ? error.message : String(error)).slice(0, 2_000));
      });
    }
    budget.dispose();
    input.activeJobs.delete(job.id);
    input.setLastRunAt(new Date().toISOString());
    try {
      await input.capacityChanged?.();
    } catch {
      // Capacity publication is best effort; the normal fabric reconciliation
      // path will retry without changing the completed investigation result.
    }
  }
}
