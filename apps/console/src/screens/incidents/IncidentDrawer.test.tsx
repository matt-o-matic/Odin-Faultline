import { describe, expect, it } from "vitest";
import { canOpenEmailPromotion } from "./IncidentDrawer.js";

describe("incident email promotion eligibility", () => {
  it("allows an authorized linked email duplicate to open promotion", () => {
    expect(canOpenEmailPromotion({
      incident: { origin: "email", email: { issueId: "email_issue_one" } },
      manualStart: { allowed: false, code: "linked-duplicate", reason: "Collapsed under primary." },
    } as any, true)).toBe(true);
    expect(canOpenEmailPromotion({
      incident: { origin: "email", email: { issueId: "email_issue_one" } },
      manualStart: { allowed: false, code: "linked-duplicate", reason: "Collapsed under primary." },
    } as any, false)).toBe(false);
  });

  it("does not bypass the existing gate for a non-email duplicate", () => {
    expect(canOpenEmailPromotion({
      incident: { origin: "telemetry" },
      manualStart: { allowed: false, code: "linked-duplicate", reason: "Collapsed under primary." },
    } as any, true)).toBe(false);
  });

  it("never promotes a closed email incident", () => {
    // A linked duplicate would otherwise qualify, so only the closed-state
    // guard can refuse this one.
    expect(canOpenEmailPromotion({
      incident: {
        state: "closed",
        status: "new",
        origin: "email",
        email: { issueId: "email_issue_one" },
      },
      manualStart: { allowed: false, code: "linked-duplicate", reason: "Collapsed under primary." },
    } as any, true)).toBe(false);
  });
});
