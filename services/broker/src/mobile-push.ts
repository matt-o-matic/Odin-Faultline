import type { DurableOutboxEvent } from "./state-backend.js";
import { outboxEventName } from "./outbox-events.js";
import type { PushNotice } from "./push-notifier.js";

interface ClaimedOutbox {
  claimOutbox(limit?: number): Promise<Array<DurableOutboxEvent & {
    claimToken: string;
  }>>;
  acknowledgeOutbox(claimToken: string, sequences: number[]): Promise<void>;
  failOutbox(
    claimToken: string,
    sequence: number,
    detail: string,
  ): Promise<"retry" | "dead-letter">;
}

export function pushNotice(
  event: string,
  payload: unknown,
): PushNotice | undefined {
  const record = object(payload);
  const correlationId = safeCorrelationId(record.correlationId);
  const entityId = encodeURIComponent(safeEntityId(
    record.entityId ?? record.id,
  ));
  if (event === "incident.created") {
    return {
      category: "incidents",
      title: "New production signal",
      body: "A new incident needs triage.",
      route: `/incidents/${entityId}`,
      correlationId,
    };
  }
  if (
    event === "job.updated"
    && ["complete", "failed", "possible-duplicate"].includes(
      String(record.state),
    )
  ) {
    return {
      category: "runs",
      title: `Investigation ${String(record.state)}`,
      body: "Open Faultline to view the current run state.",
      route: `/runs/${entityId}`,
      correlationId,
    };
  }
  if (event === "approval.updated" && record.status === "pending") {
    return {
      category: "approvals",
      title: "Approval requested",
      body: "A Faultline action is waiting for review.",
      route: `/approvals/${entityId}`,
      correlationId,
    };
  }
  if (
    event === "agent.updated"
    && ["revoked", "decommissioned"].includes(
      String(record.status ?? record.lifecycleState),
    )
  ) {
    return {
      category: "agentHealth",
      title: "Device state changed",
      body: "Open Faultline to review the current Device state.",
      route: `/devices/${entityId}`,
      correlationId,
    };
  }
  return undefined;
}

/** Whether an outbox event can produce a mobile notice and so needs delivery. */
export function isPushOutboxEvent(topic: string, payload: unknown): boolean {
  const eventName = outboxEventName(topic, payload);
  return Boolean(eventName && pushNotice(eventName, payload));
}

export async function dispatchClaimedOutbox(
  backend: ClaimedOutbox,
  sendPush: (
    event: string,
    payload: unknown,
    organizationId: string,
  ) => Promise<void>,
): Promise<number> {
  const events = await backend.claimOutbox(100);
  if (!events.length) return 0;
  const acknowledgements = new Map<string, number[]>();
  let delivered = 0;
  const acknowledge = async () => {
    for (const [claimToken, sequences] of acknowledgements) {
      await backend.acknowledgeOutbox(claimToken, sequences);
      acknowledgements.delete(claimToken);
    }
  };
  for (const event of events) {
    const eventName = outboxEventName(event.topic, event.payload);
    const hasNotice = eventName && pushNotice(eventName, event.payload);
    if (hasNotice) await acknowledge();
    try {
      if (hasNotice) {
        await sendPush(eventName, event.payload, event.organizationId);
        await backend.acknowledgeOutbox(event.claimToken, [event.sequence]);
      } else {
        const sequences = acknowledgements.get(event.claimToken) ?? [];
        sequences.push(event.sequence);
        acknowledgements.set(event.claimToken, sequences);
      }
      delivered += 1;
    } catch (error) {
      await backend.failOutbox(
        event.claimToken,
        event.sequence,
        error instanceof Error ? error.message : "Push delivery failed.",
      );
    }
  }
  await acknowledge();
  return delivered;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function safeEntityId(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,240}$/.test(value)
    ? value
    : "tenant-state";
}

function safeCorrelationId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)
    ? value
    : undefined;
}
