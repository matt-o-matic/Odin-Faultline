import { describe, expect, it } from "vitest";
import {
  portableExecutableArchitecture,
  portableExecutableMachine,
} from "./portable-executable.js";

describe("portable executable inspection", () => {
  it.each(["x64", "arm64"] as const)("recognizes a %s PE image", (architecture) => {
    expect(portableExecutableArchitecture(fixture(architecture))).toBe(architecture);
  });

  it("rejects malformed and unsupported images", () => {
    expect(portableExecutableArchitecture(Buffer.from("not a PE image"))).toBeUndefined();
    const unsupported = fixture("x64");
    new DataView(unsupported.buffer, unsupported.byteOffset, unsupported.byteLength)
      .setUint16(0x84, 0x014c, true);
    expect(portableExecutableArchitecture(unsupported)).toBeUndefined();
  });
});

function fixture(architecture: "x64" | "arm64"): Buffer {
  const content = Buffer.alloc(256);
  content.write("MZ", 0, "ascii");
  content.writeUInt32LE(0x80, 0x3c);
  content.write("PE\0\0", 0x80, "binary");
  content.writeUInt16LE(portableExecutableMachine(architecture), 0x84);
  return content;
}
