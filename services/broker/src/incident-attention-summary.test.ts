import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IncidentAttentionSummary } from "./incident-attention-summary.js";
import type { BrokerStore } from "./store.js";

const summaries: IncidentAttentionSummary[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  summaries.splice(0).forEach(summary => summary.close());
  vi.useRealTimers();
});
function harness() {
  const listIncidents = vi.fn().mockResolvedValue({ total: 0 });
  const summary = new IncidentAttentionSummary({ listIncidents } as unknown as BrokerStore);
  summaries.push(summary);
  return { summary, listIncidents };
}

it("pushes one initial snapshot, coalesces a tenant's burst across viewers, and never polls at rest", async () => {
  const { summary, listIncidents } = harness();
  const first = vi.fn();
  const second = vi.fn();
  summary.subscribe("org_one", first, vi.fn());
  summary.subscribe("org_one", second, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  expect(listIncidents).toHaveBeenCalledTimes(2);
  expect(first).toHaveBeenCalledExactlyOnceWith({ total: 0, operatorHolds: 0 });
  expect(second).toHaveBeenCalledExactlyOnceWith({ total: 0, operatorHolds: 0 });
  for (let index = 0; index < 200; index++) {
    summary.invalidate("job.updated", "org_one");
    await vi.advanceTimersByTimeAsync(10);
  }
  expect(listIncidents).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(listIncidents).toHaveBeenCalledTimes(4);
  expect(first).toHaveBeenCalledTimes(1);
  listIncidents.mockResolvedValue({ total: 2 });
  summary.invalidate("incident.updated", "org_one");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first).toHaveBeenLastCalledWith({ total: 2, operatorHolds: 2 });
  expect(second).toHaveBeenLastCalledWith({ total: 2, operatorHolds: 2 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listIncidents).toHaveBeenCalledTimes(6);
});

it("retains events received during a slow query without overlapping work", async () => {
  const { summary, listIncidents } = harness();
  const pending: Array<(value: { total: number }) => void> = [];
  listIncidents.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const send = vi.fn();
  summary.subscribe("org_one", send, vi.fn());
  summary.invalidate("job.updated", "org_one");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(listIncidents).toHaveBeenCalledTimes(2);
  pending.forEach(resolve => resolve({ total: 0 }));
  await vi.advanceTimersByTimeAsync(0);
  listIncidents.mockResolvedValue({ total: 1 });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listIncidents).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenLastCalledWith({ total: 1, operatorHolds: 1 });
});

it("isolates tenants, stops work without viewers, and refreshes on reconnect", async () => {
  const { summary, listIncidents } = harness();
  const first = vi.fn();
  const second = vi.fn();
  const close = summary.subscribe("org_one", first, vi.fn());
  summary.subscribe("org_two", second, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  listIncidents.mockResolvedValue({ total: 3 });
  summary.invalidate("job.updated", "org_one");
  close();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listIncidents).toHaveBeenCalledTimes(4);
  const reconnect = vi.fn();
  summary.subscribe("org_one", reconnect, vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  expect(reconnect).toHaveBeenCalledExactlyOnceWith({ total: 3, operatorHolds: 3 });
  expect(second).toHaveBeenCalledExactlyOnceWith({ total: 0, operatorHolds: 0 });
  summary.invalidate("agent.observed", "org_two");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listIncidents).toHaveBeenCalledTimes(6);
});
