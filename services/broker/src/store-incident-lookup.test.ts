import { describe, expect, it, vi } from "vitest";
import { IncidentSchema } from "@faultline/contracts";
import { WorkStore } from "./store-work.js";
import { normalizeIncident } from "./incident-state-normalization.js";
import type { StoreContext } from "./store-context.js";

const now = "2026-10-29T12:00:00.000Z";
const incident = IncidentSchema.parse({ id: "inc_one", organizationId: "org_test",
  correlationId: "cor_one", traceId: "trace_one", fingerprint: "failure", state: "open", status: "new",
  severity: "error", title: "Failure", occurrences: 1, firstSeenAt: now, lastSeenAt: now, timeline: [],
  error: { organizationId: "org_test", source: "flat-file", service: "app", environment: "production",
    severity: "error", message: "Failure", occurredAt: now } });

function fixture(backend: Record<string, unknown>) {
  const read = vi.fn(async () => ({ incidents: [incident, { ...incident, id: "inc_other" }] }));
  return { read, store: new WorkStore({ read, backend } as unknown as StoreContext) };
}

describe("incident lookup", () => {
  it("reads one incident by ID instead of the tenant's whole incident collection", async () => {
    const findIncidentById = vi.fn(async () => structuredClone(incident) as Record<string, unknown>);
    const f = fixture({ findIncidentById });
    expect(await f.store.getIncident("inc_one", "org_test")).toEqual(normalizeIncident(incident, "org_test"));
    expect(findIncidentById).toHaveBeenCalledWith("org_test", "inc_one");
    expect(f.read).not.toHaveBeenCalled();
  });

  it("reports a missing incident without falling back to a whole-collection read", async () => {
    const f = fixture({ findIncidentById: vi.fn(async () => undefined) });
    expect(await f.store.getIncident("inc_missing", "org_test")).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
  });

  it("keeps the collection read for backends without a targeted lookup and for unscoped callers", async () => {
    const f = fixture({});
    expect(await f.store.getIncident("inc_one", "org_test")).toBe(incident);
    const unscoped = fixture({ findIncidentById: vi.fn() });
    expect(await unscoped.store.getIncident("inc_other")).toMatchObject({ id: "inc_other" });
    expect(unscoped.read).toHaveBeenCalledWith({ collections: ["incidents"] });
  });
});
