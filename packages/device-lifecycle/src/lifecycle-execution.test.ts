import { describe, expect, it } from "vitest";
import {
  lifecycleNativeCryptoFilename,
  parseEmbeddedReleaseTrust,
} from "./lifecycle-execution.js";

describe("lifecycle execution trust", () => {
  it("fails closed for missing, malformed, or invalid trust", () => {
    expect(() => parseEmbeddedReleaseTrust("not-json")).toThrow(/invalid JSON/i);
    expect(() => parseEmbeddedReleaseTrust("{}")).toThrow(/invalid/i);
    expect(() => parseEmbeddedReleaseTrust(JSON.stringify({ "bad key": "value" }))).toThrow(/invalid/i);
  });
});

describe("lifecycle native crypto", () => {
  it("uses the native binding filename shipped in each supported release", () => {
    expect(lifecycleNativeCryptoFilename("darwin", "arm64"))
      .toBe("faultline-platform-crypto.darwin-arm64.node");
    expect(lifecycleNativeCryptoFilename("linux", "x64"))
      .toBe("faultline-platform-crypto.linux-x64.node");
    expect(lifecycleNativeCryptoFilename("win32", "arm64"))
      .toBe("faultline-platform-crypto.win32-arm64.exe");
  });
});
