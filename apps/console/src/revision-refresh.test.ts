import { describe, expect, it } from "vitest";
import { automaticRefreshDelay } from "./revision-refresh.js";

describe("automatic revision refresh pacing", () => {
  it("honors both the debounce and the minimum refresh interval", () => {
    expect(automaticRefreshDelay(10_000, 0, 500, 30_000)).toBe(20_000);
    expect(automaticRefreshDelay(31_000, 0, 500, 30_000)).toBe(500);
    expect(automaticRefreshDelay(10_000, undefined, 500, 30_000)).toBe(500);
  });
});
