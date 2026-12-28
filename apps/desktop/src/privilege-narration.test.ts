import { describe, expect, it, vi } from "vitest";
import {
  enrollmentPrivilegeNarration,
  withPrivilegeNarration,
} from "./privilege-narration.js";

describe("privilege narration", () => {
  it("clears narration when pre-authorization is cancelled", async () => {
    const narrate = vi.fn(async (notice) => {
      if (notice) throw new Error("cancelled");
    });
    await expect(withPrivilegeNarration(
      narrate,
      enrollmentPrivilegeNarration("cancel-machine", "confirmation"),
      async () => undefined,
    )).rejects.toThrow("cancelled");
    expect(narrate).toHaveBeenLastCalledWith(undefined);
  });
});
