import { describe, expect, it, vi } from "vitest";
import type { StateBackend } from "./state-backend.js";
import { observedError } from "./state-backend-test-fixtures.js";
import { StoreContext } from "./store-context.js";
import { TriageStore } from "./store-triage.js";

describe("TriageStore indexed lookup", () => {
  it("uses the backend key lookup without loading every tenant's triage tasks", async () => {
    const read = vi.fn(async () => {
      throw new Error("broad read must not run");
    });
    const findTriageTaskById = vi.fn(async (taskId: string) => ({
      id: taskId,
      organizationId: "org_alpha",
      incidentId: "inc_alpha",
      state: "queued",
      error: observedError("org_alpha", "payments"),
      includeMini: true,
      createdAt: "2026-08-18T12:00:00.000Z",
      updatedAt: "2026-08-18T12:00:00.000Z",
      attempts: 0,
    }));
    const backend = {
      initialize: async () => undefined,
      read,
      write: async () => undefined,
      heartbeatAgentSession: async () => undefined,
      listOrganizationIds: async () => [],
      listArtifactDeletionOrganizationIds: async () => [],
      findTriageTaskById,
    } satisfies StateBackend;
    const store = new TriageStore(new StoreContext(backend));

    await expect(store.getTriageTask("tri_fixture")).resolves.toMatchObject({
      id: "tri_fixture",
      organizationId: "org_alpha",
    });
    expect(findTriageTaskById).toHaveBeenCalledWith("tri_fixture");
    expect(read).not.toHaveBeenCalled();
  });
});
