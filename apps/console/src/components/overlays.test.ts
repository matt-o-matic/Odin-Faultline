import { describe, expect, it } from "vitest";
import { calculateOverlayPosition } from "./overlay-position.js";

const anchor = {
  top: 20,
  right: 140,
  bottom: 40,
  left: 100,
  width: 40,
  height: 20,
};

describe("calculateOverlayPosition", () => {
  it("clamps centered overlays to the viewport edge", () => {
    expect(calculateOverlayPosition({
      anchor: { ...anchor, right: 40, left: 0 },
      overlay: { width: 120, height: 30 },
      viewport: { width: 320, height: 200 },
      placement: "bottom",
      alignment: "center",
    })).toEqual({ left: 8, top: 48, placement: "bottom" });
  });

  it("flips below when the preferred top placement does not fit", () => {
    expect(calculateOverlayPosition({
      anchor,
      overlay: { width: 100, height: 48 },
      viewport: { width: 320, height: 200 },
      placement: "top",
      alignment: "center",
    })).toEqual({ left: 70, top: 48, placement: "bottom" });
  });

  it("keeps end-aligned popovers inside the right edge", () => {
    expect(calculateOverlayPosition({
      anchor: { ...anchor, left: 285, right: 325 },
      overlay: { width: 160, height: 80 },
      viewport: { width: 320, height: 200 },
      placement: "bottom",
      alignment: "end",
    })).toEqual({ left: 152, top: 48, placement: "bottom" });
  });
});
