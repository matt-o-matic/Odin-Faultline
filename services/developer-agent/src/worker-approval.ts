import {
  type ApprovalRecord,
  type ApprovalType,
} from "@faultline/contracts";
import {
  InvestigationApprovalParked,
  InvestigationCancelled,
  type BrokerRequest,
  type ClaimedJob,
} from "./worker-support.js";

const approvalSignals = new Map<string, { status?: string; version: number }>();
const approvalWaiters = new Map<string, Set<() => void>>();

export function notifyWorkerApprovalUpdate(
  payload: Record<string, unknown>,
): void {
  const approvalId = typeof payload.id === "string"
    ? payload.id
    : typeof payload.entityId === "string"
      ? payload.entityId
      : undefined;
  if (!approvalId) return;
  const current = approvalSignals.get(approvalId);
  approvalSignals.set(approvalId, {
    status: typeof payload.status === "string" ? payload.status : undefined,
    version: (current?.version ?? 0) + 1,
  });
  for (const wake of approvalWaiters.get(approvalId) ?? []) wake();
}

export async function awaitWorkerApproval(
  brokerRequest: BrokerRequest,
  job: ClaimedJob,
  type: ApprovalType,
  summary: string,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  const requested = await brokerRequest(`/api/agent/jobs/${job.id}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type, summary }),
  });
  if (!requested.ok) {
    throw new Error(`Unable to request ${type} approval (${requested.status})`);
  }
  let approval = await requested.json() as ApprovalRecord;
  if (
    approval.status === "pending"
    && requested.headers.get("x-faultline-approval-parked") === "true"
  ) {
    throw new InvestigationApprovalParked();
  }
  while (approval.status === "pending") {
    const observed = approvalSignals.get(approval.id);
    if (!observed || observed.status === "pending") {
      await waitForApprovalSignal(
        approval.id,
        observed?.version ?? 0,
        signal,
      );
    }
    const response = await brokerRequest(
      `/api/agent/jobs/${job.id}/approvals/${approval.id}`,
    );
    if (!response.ok) {
      throw new Error(
        `Unable to refresh approval ${approval.id} (${response.status})`,
      );
    }
    approval = await response.json() as ApprovalRecord;
  }
  if (approval.status === "cancelled") {
    approvalSignals.delete(approval.id);
    throw new InvestigationCancelled(
      "Investigation cancellation invalidated its pending approval.",
    );
  }
  if (approval.status === "consumed") {
    approvalSignals.delete(approval.id);
    return true;
  }
  if (approval.status !== "approved") {
    approvalSignals.delete(approval.id);
    return false;
  }
  signal.throwIfAborted();
  const consumed = await brokerRequest(
    `/api/agent/jobs/${job.id}/approvals/${approval.id}/consume`,
    { method: "POST" },
  );
  if (!consumed.ok) {
    throw new Error(
      `Unable to consume approval ${approval.id} (${consumed.status})`,
    );
  }
  approvalSignals.delete(approval.id);
  return true;
}

function waitForApprovalSignal(
  approvalId: string,
  observedVersion: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolveWait, rejectWait) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiters = approvalWaiters.get(approvalId) ?? new Set<() => void>();
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      waiters.delete(wake);
      if (waiters.size === 0) approvalWaiters.delete(approvalId);
    };
    const wake = () => {
      cleanup();
      resolveWait();
    };
    const abort = () => {
      cleanup();
      rejectWait(signal.reason);
    };
    waiters.add(wake);
    approvalWaiters.set(approvalId, waiters);
    signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(wake, 60_000);
    timer.unref();
    if ((approvalSignals.get(approvalId)?.version ?? 0) !== observedVersion) {
      wake();
    }
  });
}
