import { expect, it } from "vitest";
import { axisScale } from "./LandscapeChart.js";

it("keeps linear axes from zero to a readable maximum", () => {
  const scale = axisScale([0, 1.2, 3.47], { titles: ["Cost", "Cost"], format: "cost" });
  expect(scale.ticks).toEqual([0, 1, 2, 3, 4]);
  expect(scale.fraction(0)).toBe(0);
  expect(scale.fraction(2)).toBe(0.5);
});

it("spans whole decades on a log axis and adds 2 and 5 marks when the range is narrow", () => {
  const wide = axisScale([25, 140, 9_500], { titles: ["Size", "Size"], format: "complexity", log: true });
  expect(wide.ticks).toEqual([10, 100, 1_000, 10_000]);
  expect(wide.fraction(10)).toBe(0);
  expect(wide.fraction(1_000)).toBeCloseTo(2 / 3);
  expect(wide.fraction(10_000)).toBe(1);
  const narrow = axisScale([30, 400], { titles: ["Size", "Size"], format: "complexity", log: true });
  expect(narrow.ticks).toEqual([10, 20, 50, 100, 200, 500, 1_000]);
  const single = axisScale([100], { titles: ["Size", "Size"], format: "complexity", log: true });
  expect(single.ticks).toEqual([100, 200, 500, 1_000]);
});
