import type { BrokerStore } from "./store.js";

type Summary = { total: number; operatorHolds: number };
type Entry = {
  value?: Summary;
  pending?: Promise<Summary>;
  dirty: boolean;
  refreshedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  listeners: Set<(value: Summary) => void>;
};

export class IncidentAttentionSummary {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly store: Pick<BrokerStore, "listIncidents">) {}

  async read(organizationId: string): Promise<Summary> {
    let entry = this.entries.get(organizationId);
    if (!entry) {
      entry = { dirty: true, refreshedAt: -Infinity, listeners: new Set() };
      this.entries.set(organizationId, entry);
    }
    if (entry.pending) return entry.pending;
    if (entry.value && (!entry.dirty || Date.now() - entry.refreshedAt < 5_000)) return entry.value;
    const current = entry;
    current.dirty = false;
    const options = { organizationId, page: 1, pageSize: 1, sort: "attention" as const, attention: true };
    current.pending = Promise.all([
      this.store.listIncidents(options),
      this.store.listIncidents({ ...options, operatorHoldOnly: true }),
    ]).then(([attention, holds]) => {
      const value = { total: attention.total, operatorHolds: holds.total };
      const changed = current.value?.total !== value.total || current.value?.operatorHolds !== value.operatorHolds;
      current.value = value;
      if (changed) for (const listener of current.listeners) listener(value);
      return value;
    }).catch((error: unknown) => {
      current.dirty = true;
      throw error;
    }).finally(() => {
      current.refreshedAt = Date.now();
      current.pending = undefined;
      if (current.dirty) this.schedule(organizationId, current);
    });
    return current.pending;
  }

  subscribe(organizationId: string, send: (value: Summary) => void, onError: () => void): () => void {
    const existing = this.entries.get(organizationId);
    if (existing && !existing.listeners.size) existing.dirty = true;
    const initial = this.read(organizationId);
    const entry = this.entries.get(organizationId)!;
    let previous: Summary | undefined;
    let closed = false;
    const listener = (value: Summary) => {
      if (closed || (previous?.total === value.total && previous?.operatorHolds === value.operatorHolds)) return;
      previous = value;
      send(value);
    };
    entry.listeners.add(listener);
    void initial.then(listener).catch(() => { if (!closed) onError(); });
    if (entry.dirty) this.schedule(organizationId, entry);
    return () => {
      closed = true;
      entry.listeners.delete(listener);
      if (!entry.listeners.size && entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    };
  }

  invalidate(event: string, organizationId: string): void {
    if (!event.startsWith("incident.") && !event.startsWith("job.") && event !== "approval.updated") return;
    const entry = this.entries.get(organizationId);
    if (!entry) return;
    entry.dirty = true;
    this.schedule(organizationId, entry);
  }

  close(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.listeners.clear();
    }
    this.entries.clear();
  }

  private schedule(organizationId: string, entry: Entry): void {
    if (!entry.listeners.size || entry.timer || entry.pending) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.read(organizationId).catch(() => undefined);
    }, Math.max(250, entry.refreshedAt + 5_000 - Date.now()));
    entry.timer.unref();
  }
}
