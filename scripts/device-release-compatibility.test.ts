import { describe, expect, it } from "vitest";
import { deviceReleaseCompatibility } from "./device-release-compatibility.js";

describe("deviceReleaseCompatibility", () => {
  it("requires explicit compatibility coordinates", () => {
    expect(() => deviceReleaseCompatibility({}, "0.1.41")).toThrow(
      /FAULTLINE_COMPATIBLE_FROM is required/,
    );
  });

  it("requires the candidate version in the compatibility list", () => {
    expect(() => deviceReleaseCompatibility({
      FAULTLINE_COMPATIBLE_FROM: "0.1.39",
      FAULTLINE_MINIMUM_RETAINED_VERSION: "0.1.39",
    }, "0.1.41")).toThrow(
      /must include the release version argument \(0\.1\.41\)/,
    );
  });

  it("requires the retained version in the compatibility list", () => {
    expect(() => deviceReleaseCompatibility({
      FAULTLINE_COMPATIBLE_FROM: "0.1.40,0.1.41",
      FAULTLINE_MINIMUM_RETAINED_VERSION: "0.1.39",
    }, "0.1.41")).toThrow(/must include FAULTLINE_MINIMUM_RETAINED_VERSION/);
  });

  it("returns normalized explicit coordinates", () => {
    expect(deviceReleaseCompatibility({
      FAULTLINE_COMPATIBLE_FROM: "0.1.39, 0.1.41,0.1.39",
      FAULTLINE_MINIMUM_RETAINED_VERSION: "0.1.39",
    }, "0.1.41")).toEqual({
      compatibleFrom: ["0.1.39", "0.1.41"],
      minimumRetainedVersion: "0.1.39",
    });
  });
});
