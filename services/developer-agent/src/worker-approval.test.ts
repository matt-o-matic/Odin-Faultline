import { describe, expect, it, vi } from "vitest";
import {
  awaitWorkerApproval,
  notifyWorkerApprovalUpdate,
} from "./worker-approval.js";
import {
  InvestigationApprovalParked,
  type BrokerRequest,
  type ClaimedJob,
} from "./worker-support.js";

describe("worker approval delivery", () => {
  it("waits for the Agent transport event instead of polling", async () => {
    const requests: string[] = [];
    const brokerRequest = vi.fn(async (path: string) => {
      requests.push(path);
      if (path.endsWith("/approvals")) {
        return response({ id: "approval_event", status: "pending" }, 201);
      }
      if (path.endsWith("/approval_event")) {
        return response({ id: "approval_event", status: "approved" });
      }
      if (path.endsWith("/approval_event/consume")) {
        return response({ id: "approval_event", status: "consumed" });
      }
      return response({}, 404);
    }) as BrokerRequest;
    const pending = awaitWorkerApproval(
      brokerRequest,
      { id: "job_event" } as ClaimedJob,
      "issue-publication",
      "Publish the issue",
      new AbortController().signal,
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toEqual(["/api/agent/jobs/job_event/approvals"]);

    notifyWorkerApprovalUpdate({
      id: "approval_event",
      jobId: "job_event",
      status: "approved",
    });

    await expect(pending).resolves.toBe(true);
    expect(requests).toEqual([
      "/api/agent/jobs/job_event/approvals",
      "/api/agent/jobs/job_event/approvals/approval_event",
      "/api/agent/jobs/job_event/approvals/approval_event/consume",
    ]);
  });

  it("releases the worker when the broker durably parks the approval", async () => {
    const brokerRequest = vi.fn(async () => response(
      { id: "approval_parked", status: "pending" },
      201,
      { "x-faultline-approval-parked": "true" },
    )) as BrokerRequest;

    await expect(awaitWorkerApproval(
      brokerRequest,
      { id: "job_parked" } as ClaimedJob,
      "change-request-publication",
      "Publish the verified change",
      new AbortController().signal,
    )).rejects.toBeInstanceOf(InvestigationApprovalParked);
    expect(brokerRequest).toHaveBeenCalledTimes(1);
  });
});

function response(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
