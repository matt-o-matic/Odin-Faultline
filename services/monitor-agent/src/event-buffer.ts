import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { ErrorEventDeliverySchema, ObservedErrorSchema, type ErrorEventDelivery, type ObservedError } from "@faultline/contracts";

interface PersistedBuffer {
  version: 3;
  events: ErrorEventDelivery[];
  dropped: number;
}

export class EventBuffer {
  private state: PersistedBuffer = { version: 3, events: [], dropped: 0 };
  private mutation: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string, private readonly maximumEvents = 10_000, private readonly maximumBytes = 64 * 1024 * 1024) {}

  async initialize(): Promise<void> {
    try {
      const candidate = JSON.parse(await readFile(this.path, "utf8")) as Partial<PersistedBuffer>;
      const events = Array.isArray(candidate.events)
        ? candidate.events.flatMap((event) => {
          const delivery = ErrorEventDeliverySchema.safeParse(event);
          if (delivery.success) return [delivery.data];
          const legacy = ObservedErrorSchema.safeParse(event);
          if (!legacy.success) return [];
          const deliveryId = `evt_${randomUUID()}`;
          return [{ deliveryId, correlationId: `cor_${deliveryId}`, traceId: `trace_${randomUUID()}`, error: legacy.data }];
        })
        : [];
      this.state = {
        version: 3,
        events,
        dropped: Number.isInteger(candidate.dropped) ? candidate.dropped! : 0,
      };
      this.enforceBounds();
      if (candidate.version !== 3) await this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
  }

  stats(): { queued: number; queuedBytes: number; maximumBytes: number; dropped: number } {
    return { queued: this.state.events.length, queuedBytes: this.queuedBytes(), maximumBytes: this.maximumBytes, dropped: this.state.dropped };
  }

  enqueue(event: ObservedError, deliveryId = `evt_${randomUUID()}`): Promise<void> {
    return this.serialize(async () => {
      if (this.state.events.some((candidate) => candidate.deliveryId === deliveryId)) return;
      this.state.events.push(ErrorEventDeliverySchema.parse({
        deliveryId,
        correlationId: `cor_${deliveryId}`,
        traceId: `trace_${randomUUID()}`,
        error: ObservedErrorSchema.parse(event),
      }));
      this.enforceBounds();
      await this.persist();
    });
  }

  flush(send: (events: ErrorEventDelivery[]) => Promise<string[]>, maximum = 100): Promise<number> {
    return this.serialize(async () => {
      const batch = this.state.events.slice(0, maximum);
      if (!batch.length) return 0;
      const acknowledged = new Set(await send(batch));
      const before = this.state.events.length;
      this.state.events = this.state.events.filter((event) => !acknowledged.has(event.deliveryId));
      const delivered = before - this.state.events.length;
      if (delivered) await this.persist();
      return delivered;
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(operation);
    this.mutation = next.catch(() => undefined);
    return next;
  }

  private enforceBounds(): void {
    while (this.state.events.length > this.maximumEvents || this.queuedBytes() > this.maximumBytes) {
      this.state.events.shift();
      this.state.dropped += 1;
    }
  }

  private queuedBytes(): number {
    return Buffer.byteLength(JSON.stringify(this.state.events), "utf8");
  }

  private async persist(): Promise<void> {
    const absolutePath = resolve(this.path);
    await mkdir(dirname(absolutePath), { recursive: true });
    const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(this.state)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporaryPath, absolutePath);
  }
}
