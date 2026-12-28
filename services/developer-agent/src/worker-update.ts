import type {
  InvestigationJob,
  JobUpdate,
} from "@faultline/contracts";
import { safeErrorMessage } from "@faultline/contracts";
import { measureWorktreeDiskUsage } from "./worktree-disk-usage.js";
import { JOB_UPDATE_INTERVAL_MS, JobUpdateBatcher } from "./job-update-batcher.js";
import {
  InvestigationLeaseLost,
  type ActiveJob,
  type BrokerRequest,
} from "./worker-support.js";

/** Responses meaning the broker did not process the update and wants a retry. */
const TRANSIENT_UPDATE_STATUSES = new Set([429, 503]);
/** How long one update keeps retrying a throttled or saturated broker. */
const TRANSIENT_RETRY_WINDOW_MS = 120_000;
const MAXIMUM_RETRY_AFTER_MS = 60_000;

/**
 * Queues a job update behind the run's other updates. The run sends at
 * most one update request per interval, merging whatever arrived in
 * between. A caller whose signal aborts stops waiting; its update is
 * still sent.
 */
export function submitWorkerJobUpdate(input: {
  brokerRequest: BrokerRequest;
  activeJobs: Map<string, ActiveJob>;
  jobId: string;
  update: JobUpdate;
  signal?: AbortSignal;
  intervalMs?: number;
}): Promise<InvestigationJob | undefined> {
  const active = input.activeJobs.get(input.jobId);
  if (!active) {
    return Promise.reject(new InvestigationLeaseLost("Investigation is no longer active on this station."));
  }
  active.updates ??= new JobUpdateBatcher(
    (update) => updateWorkerJob({
      brokerRequest: input.brokerRequest,
      activeJobs: input.activeJobs,
      jobId: input.jobId,
      update,
    }),
    input.intervalMs ?? JOB_UPDATE_INTERVAL_MS,
  );
  return untilAborted(active.updates.submit(input.update), input.signal);
}

export async function updateWorkerJob(input: {
  brokerRequest: BrokerRequest;
  activeJobs: Map<string, ActiveJob>;
  jobId: string;
  update: JobUpdate;
  signal?: AbortSignal;
}): Promise<InvestigationJob | undefined> {
  const active = input.activeJobs.get(input.jobId);
  if (!active) throw new InvestigationLeaseLost("Investigation is no longer active on this station.");
  const workspace = input.update.engineWorkspace;
  const worktreePath = input.update.t3Sessions?.at(-1)?.worktreePath
    ?? active.lastSessionProgress?.t3Session?.worktreePath;
  const diskUsage = workspace?.status === "retained" && worktreePath
    && ["complete", "failed", "awaiting-publication-approval", "awaiting-operator-submission"].includes(input.update.state)
    ? await measureWorktreeDiskUsage(worktreePath, { signal: input.signal ?? active.controller.signal })
    : {};
  const body = JSON.stringify({ ...input.update,
    ...(workspace ? { engineWorkspace: { ...workspace, ...diskUsage } } : {}),
    claimAttempt: active.claimAttempt });
  const send = () => input.brokerRequest(`/api/agent/jobs/${input.jobId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body,
    signal: input.signal,
  });
  // A throttled or saturated broker rejects the update before applying
  // it. Waiting and resending keeps the run alive instead of failing it.
  const deadline = Date.now() + TRANSIENT_RETRY_WINDOW_MS;
  let response = await send();
  while (TRANSIENT_UPDATE_STATUSES.has(response.status)) {
    const delay = Math.max(
      JOB_UPDATE_INTERVAL_MS,
      retryAfterMilliseconds(response.headers.get("retry-after")),
    );
    if (Date.now() + delay > deadline) break;
    await response.body?.cancel().catch(() => undefined);
    await wait(delay, input.signal);
    response = await send();
  }
  if (response.status === 409) {
    active.controller.abort(new InvestigationLeaseLost("The broker reassigned or expired this investigation lease."));
    throw new InvestigationLeaseLost("The broker rejected an update from an obsolete investigation claim.");
  }
  if (!response.ok) {
    const detail = safeErrorMessage(
      await response.text(),
      "The broker did not provide an error response.",
    );
    throw new Error(
      `Unable to update job ${input.jobId} (${response.status}): ${detail}`,
    );
  }
  try {
    return (await response.json()) as InvestigationJob;
  } catch {
    return undefined;
  }
}

function retryAfterMilliseconds(header: string | null): number {
  if (!header) return 0;
  const seconds = Number(header);
  const milliseconds = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds)
    ? Math.min(MAXIMUM_RETRY_AFTER_MS, Math.max(0, milliseconds))
    : 0;
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
