import {
  safeErrorMessage,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import type { BrokerRouteContext } from "./routes/route-context.js";
import type { BrokerStore } from "./store.js";

export function organizationFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.organizationId === "string") return record.organizationId;
  if (record.envelope && typeof record.envelope === "object") {
    const organizationId = (record.envelope as Record<string, unknown>).organizationId;
    if (typeof organizationId === "string") return organizationId;
  }
  return undefined;
}

export function revisionSummary(desiredState: RepositoryDesiredState) {
  return {
    organizationId: desiredState.organizationId,
    revisionId: desiredState.revisionId,
    schemaVersion: desiredState.schemaVersion,
    authoredAt: desiredState.authoredAt,
    authoredBy: desiredState.authoredBy,
    auditReason: desiredState.auditReason,
  };
}

export async function pushApprovalUpdateToAgent(
  store: BrokerStore,
  activeAgentSockets: BrokerRouteContext["activeAgentSockets"],
  organizationId: string,
  payload: Record<string, unknown>,
  logger: { error(bindings: Record<string, unknown>, message: string): void },
): Promise<void> {
  try {
    const jobId = typeof payload.jobId === "string" ? payload.jobId : undefined;
    if (!jobId) return;
    const job = await store.getJob(jobId, organizationId);
    if (!job?.claimedBy) return;
    for (const socket of activeAgentSockets.get(
      `${organizationId}:${job.claimedBy}`,
    )?.values() ?? []) {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ type: "event", event: "approval.updated", payload }));
      }
    }
  } catch (error) {
    logger.error({
      organizationId,
      error: safeErrorMessage(error, "Approval update delivery failed"),
    }, "Approval update delivery failed");
  }
}
