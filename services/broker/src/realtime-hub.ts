import { randomUUID } from "node:crypto";
import {
  RealtimeEventEnvelopeSchema,
  portalRolesAllow,
  type PortalPermission,
  type RealtimeEventEnvelope,
} from "@faultline/contracts";
import type {
  DurableOutboxEvent,
  DurableOutboxReplay,
} from "./state-backend.js";
import {
  outboxEventName,
  safeRealtimeProjection,
} from "./outbox-events.js";

const historyLimit = 500;
const pendingLimit = 100;
const deliveredLimit = 2_000;
const envelopeByteLimit = 32 * 1024;

interface Subscriber {
  id: string;
  organizationId: string;
  roles: string[];
  send(event: RealtimeEventEnvelope): boolean;
  close(): void;
  paused: boolean;
  closed: boolean;
  pending: RealtimeEventEnvelope[];
  delivered: Set<string>;
}

export interface RealtimeSubscription {
  id: string;
  replayed: number;
  resetRequired: boolean;
  latestEventId?: string;
  updateRoles(roles: string[]): void;
  close(): void;
}

export interface RealtimeReplay {
  events: RealtimeEventEnvelope[];
  resetRequired: boolean;
  latestEventId?: string;
}

export class RealtimeHub {
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly history: RealtimeEventEnvelope[] = [];
  private readonly published = new Set<string>();
  private readonly reportedUnmappedEvents = new Set<string>();

  constructor(
    private readonly onUnmappedEvent: (event: string) => void =
      defaultUnmappedEventReporter,
  ) {}

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(event: RealtimeEventEnvelope): void {
    const parsed = RealtimeEventEnvelopeSchema.parse(event);
    if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > envelopeByteLimit) {
      throw new Error("Realtime event exceeds the bounded envelope size.");
    }
    if (!eventPermission(parsed.event)
      && !this.reportedUnmappedEvents.has(parsed.event)) {
      this.reportedUnmappedEvents.add(parsed.event);
      this.onUnmappedEvent(parsed.event);
    }
    if (this.published.has(parsed.id)) return;
    remember(this.published, parsed.id, deliveredLimit);
    this.history.push(parsed);
    if (this.history.length > historyLimit) this.history.shift();
    for (const subscriber of this.subscribers.values()) {
      this.deliverOrQueue(subscriber, parsed);
    }
  }

  async subscribe(input: {
    organizationId: string;
    roles: string[];
    lastEventId?: string;
    loadReplay?: (
      afterSequence: number,
      limit: number,
    ) => Promise<RealtimeReplay>;
    ready?(replay: Omit<RealtimeReplay, "events"> & {
      available: number;
    }): boolean;
    send(event: RealtimeEventEnvelope): boolean;
    close(): void;
  }): Promise<RealtimeSubscription> {
    const subscriber: Subscriber = {
      id: `sub_${randomUUID()}`,
      organizationId: input.organizationId,
      roles: [...input.roles],
      send: input.send,
      close: input.close,
      paused: true,
      closed: false,
      pending: [],
      delivered: new Set(),
    };
    this.subscribers.set(subscriber.id, subscriber);
    let replayed = 0;
    let resetRequired = false;
    let latestEventId: string | undefined;
    try {
      const replay = input.loadReplay && input.lastEventId
        ? await input.loadReplay(
            postgresSequence(input.lastEventId),
            historyLimit,
          )
        : this.localReplay(input.organizationId, input.lastEventId);
      resetRequired = replay.resetRequired;
      latestEventId = replay.latestEventId;
      if (input.ready && !input.ready({
        available: resetRequired ? 0 : replay.events.length,
        resetRequired,
        ...(latestEventId ? { latestEventId } : {}),
      })) {
        this.closeSubscriber(subscriber);
        return closedSubscription(subscriber.id);
      }
      if (!resetRequired) {
        for (const event of replay.events) {
          if (this.deliver(subscriber, event)) replayed += 1;
        }
      }
      subscriber.paused = false;
      for (const event of subscriber.pending.splice(0)) {
        this.deliver(subscriber, event);
      }
    } catch (error) {
      this.closeSubscriber(subscriber);
      throw error;
    }
    return {
      id: subscriber.id,
      replayed,
      resetRequired,
      ...(latestEventId ? { latestEventId } : {}),
      updateRoles: (roles) => {
        if (!subscriber.closed) subscriber.roles = [...roles];
      },
      close: () => this.closeSubscriber(subscriber),
    };
  }

  closeAll(): void {
    for (const subscriber of [...this.subscribers.values()]) {
      this.closeSubscriber(subscriber);
    }
  }

  private localReplay(
    organizationId: string,
    lastEventId: string | undefined,
  ): RealtimeReplay {
    const tenantEvents = this.history.filter(
      (event) => event.organizationId === organizationId,
    );
    const latestEventId = tenantEvents.at(-1)?.id;
    if (!lastEventId) return { events: [], resetRequired: false, latestEventId };
    const index = tenantEvents.findIndex((event) => event.id === lastEventId);
    if (index < 0) {
      return {
        events: [],
        resetRequired: Boolean(tenantEvents.length),
        latestEventId,
      };
    }
    return {
      events: tenantEvents.slice(index + 1),
      resetRequired: false,
      latestEventId,
    };
  }

  private deliverOrQueue(
    subscriber: Subscriber,
    event: RealtimeEventEnvelope,
  ): void {
    if (subscriber.closed
      || subscriber.organizationId !== event.organizationId
      || !authorized(subscriber.roles, event.event)) {
      return;
    }
    if (!subscriber.paused) {
      this.deliver(subscriber, event);
      return;
    }
    if (subscriber.pending.length >= pendingLimit) {
      this.closeSubscriber(subscriber);
      return;
    }
    subscriber.pending.push(event);
  }

  private deliver(
    subscriber: Subscriber,
    event: RealtimeEventEnvelope,
  ): boolean {
    if (subscriber.closed
      || subscriber.organizationId !== event.organizationId
      || !authorized(subscriber.roles, event.event)
      || subscriber.delivered.has(event.id)) {
      return false;
    }
    if (!subscriber.send(event)) {
      this.closeSubscriber(subscriber);
      return false;
    }
    remember(subscriber.delivered, event.id, deliveredLimit);
    return true;
  }

  private closeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    subscriber.pending.length = 0;
    this.subscribers.delete(subscriber.id);
    subscriber.close();
  }
}

function closedSubscription(id: string): RealtimeSubscription {
  return {
    id,
    replayed: 0,
    resetRequired: true,
    updateRoles: () => undefined,
    close: () => undefined,
  };
}

export function durableRealtimeEnvelope(
  event: DurableOutboxEvent,
): RealtimeEventEnvelope | undefined {
  const name = outboxEventName(event.topic, event.payload);
  if (!name) return undefined;
  const parsed = RealtimeEventEnvelopeSchema.safeParse({
    id: `evt_pg_${event.sequence}`,
    organizationId: event.organizationId,
    event: name,
    entityId: event.entityId,
    occurredAt: event.createdAt,
    payload: event.payload,
  });
  return parsed.success ? parsed.data : undefined;
}

export function localRealtimeEnvelope(
  event: string,
  payload: unknown,
  explicitOrganizationId?: string,
): RealtimeEventEnvelope | undefined {
  const projection = safeRealtimeProjection(
    payload,
    explicitOrganizationId,
  );
  if (!projection) return undefined;
  return RealtimeEventEnvelopeSchema.parse({
    id: `evt_local_${randomUUID()}`,
    organizationId: projection.organizationId,
    event,
    entityId: projection.entityId,
    occurredAt: new Date().toISOString(),
    payload: projection.payload,
  });
}

export function durableReplay(
  replay: DurableOutboxReplay,
): RealtimeReplay {
  const events = replay.events.flatMap((event) => {
    const envelope = durableRealtimeEnvelope(event);
    return envelope ? [envelope] : [];
  });
  return {
    events,
    resetRequired: replay.resetRequired,
    ...(replay.latestSequence
      ? { latestEventId: `evt_pg_${replay.latestSequence}` }
      : {}),
  };
}

function authorized(roles: string[], event: string): boolean {
  const permission = eventPermission(event);
  return Boolean(permission && portalRolesAllow(roles, [permission]));
}

function eventPermission(event: string): PortalPermission | undefined {
  if (event.startsWith("incident.")) return "incidents:view";
  if (event.startsWith("job.") || event.startsWith("triage.")) {
    return "investigations:view";
  }
  if (event.startsWith("approval.")) return "approvals:view";
  if (event.startsWith("command.")) return "commands:view";
  if (event.startsWith("configuration.")) return "configuration:view";
  if (event.startsWith("email-reprocess.")) return "configuration:view";
  if (event.startsWith("email-intake.")) return "configuration:view";
  if (event.startsWith("agent.")) return "agents:view";
  if (event.startsWith("device.release-")) return "releases:view";
  if (event.startsWith("device.")
    || event.startsWith("pairing-key.")
    || event.startsWith("device-enrollment.")) {
    return "devices:view";
  }
  return undefined;
}

function defaultUnmappedEventReporter(event: string): void {
  process.emitWarning(
    `Realtime event '${event}' has no portal permission mapping and was not delivered.`,
    { code: "FAULTLINE_REALTIME_PERMISSION_MISSING" },
  );
}

function postgresSequence(eventId: string): number {
  const match = /^evt_pg_(\d+)$/.exec(eventId);
  if (!match) {
    throw new Error("The requested realtime cursor is not a PostgreSQL event.");
  }
  const sequence = Number(match[1]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error("The requested realtime cursor is invalid.");
  }
  return sequence;
}

function remember(set: Set<string>, value: string, limit: number): void {
  set.add(value);
  if (set.size <= limit) return;
  const oldest = set.values().next().value as string | undefined;
  if (oldest) set.delete(oldest);
}
