import type { InvestigationJob } from "@faultline/contracts";
import { request } from "../api.js";

/**
 * The operator's live interactions with a run's engine work: steering,
 * follow-ups, pause and stop, submission, acceptance, and revalidation.
 */
export function steerRun(
  runId: string,
  message: string,
): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/steer`,
    { method: "POST", body: JSON.stringify({ message }) },
  );
}

export function followUpRun(
  runId: string,
  message: string,
): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/follow-up`,
    { method: "POST", body: JSON.stringify({ message }) },
  );
}

export function setRunPrBabysitting(
  runId: string,
  enabled: boolean,
): Promise<{ job: InvestigationJob }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/pr-babysitting`,
    { method: "PATCH", body: JSON.stringify({ enabled }) },
  );
}

export function pauseRunAfterTurn(runId: string): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/pause-after-turn`,
    { method: "POST" },
  );
}

export function stopRunNow(runId: string): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/stop-now`,
    { method: "POST" },
  );
}

export function resumeRunAutomation(runId: string): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/resume-automation`,
    { method: "POST" },
  );
}

export function submitRunCurrentWork(
  runId: string,
  idempotencyKey?: string,
): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/submit-current-work`,
    {
      method: "POST",
      ...(idempotencyKey
        ? { headers: { "idempotency-key": idempotencyKey } }
        : {}),
    },
  );
}

export function acceptRunWork(runId: string): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/accept`,
    { method: "POST" },
  );
}

export function revalidateRun(
  runId: string,
  mode: "run" | "accept" = "run",
): Promise<{ accepted: true }> {
  return request(
    `/api/jobs/${encodeURIComponent(runId)}/revalidate`,
    { method: "POST", body: JSON.stringify({ mode }) },
  );
}
