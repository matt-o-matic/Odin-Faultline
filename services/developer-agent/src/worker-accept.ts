import { redactCredentials } from "@faultline/contracts";
import type { BrokerRequest, ActiveJob, ClaimedJob } from "./worker-support.js";

export async function acceptWorkerJob(input: {
  jobId: string;
  maximumConcurrency: number;
  activeJobs: Map<string, ActiveJob>;
  resourceCapacityAvailable(): Promise<boolean>;
  brokerRequest: BrokerRequest;
  execute(job: ClaimedJob, controller: AbortController): Promise<void>;
  setFailure(message: string): void;
}): Promise<boolean> {
  if (input.activeJobs.size >= input.maximumConcurrency) return false;
  if (!(await input.resourceCapacityAvailable())) return false;
  const response = await input.brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(input.jobId)}/claim`,
    { method: "POST" },
  );
  if (response.status === 204) return false;
  if (!response.ok) throw new Error(`Unable to claim job (${response.status})`);
  const job = (await response.json()) as ClaimedJob;
  const leaseExpiresAt = Date.parse(job.leaseExpiresAt ?? "");
  if (!Number.isFinite(leaseExpiresAt)) {
    throw new Error("The broker claimed a job without a valid lease expiry.");
  }
  const controller = new AbortController();
  input.activeJobs.set(job.id, {
    controller,
    claimAttempt: job.attempts,
    leaseExpiresAt,
  });
  void input.execute(job, controller).catch((error) => {
    input.setFailure(redactCredentials(error instanceof Error ? error.message : String(error)).slice(0, 2_000));
  });
  return true;
}
