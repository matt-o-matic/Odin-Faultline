import { describe, expect, it, vi } from "vitest";
import { normalizeData } from "./store-data.js";

describe("persisted desired-state normalization", () => {
  it("refuses an invalid current revision instead of dropping it", () => {
    expect(() => normalizeData({
      repositoryDesiredStates: [{
        revisionId: "rev_invalid",
        organizationId: "org_alpha",
      }],
    })).toThrow(/revision 1 is invalid.*refusing to synthesize/i);
  });

  it("refuses an invalid legacy revision instead of replacing it", () => {
    expect(() => normalizeData({
      repositoryDesiredState: {
        revisionId: "rev_invalid_legacy",
      },
    })).toThrow(/legacy desired-state revision is invalid.*refusing to synthesize/i);
  });

  it("still creates a migration revision when configuration is genuinely absent", () => {
    const normalized = normalizeData({ repositoryDesiredStates: [] });

    expect(normalized.repositoryDesiredStates).toHaveLength(1);
    expect(normalized.repositoryDesiredStates[0]?.auditReason)
      .toBe("Migrated legacy tenant configuration");
  });

  it("preserves schema-invalid rows so unrelated writes cannot infer deletion", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const invalid = {
      organizationId: "org_alpha",
      commandId: "cmd_invalid-attempt",
      attempt: 0,
      state: "leased",
      updatedAt: "2026-08-18T12:00:00.000Z",
    };

    const normalized = normalizeData({ commandAttempts: [invalid] });

    expect(normalized.commandAttempts).toEqual([invalid]);
    warning.mockRestore();
  });
});
