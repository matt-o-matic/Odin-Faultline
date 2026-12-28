import { describe, expect, it } from "vitest";
import {
  machOArchitectures,
  machOCpuType,
} from "./mach-o.js";

describe("Mach-O architecture inspection", () => {
  it.each(["x64", "arm64"] as const)("recognizes a thin %s image", (architecture) => {
    expect(machOArchitectures(thinFixture(architecture))).toEqual([architecture]);
  });

  it("recognizes a universal image but does not invent unknown architectures", () => {
    const content = Buffer.alloc(48);
    content.writeUInt32BE(0xcafebabe, 0);
    content.writeUInt32BE(2, 4);
    content.writeUInt32BE(machOCpuType("x64"), 8);
    content.writeUInt32BE(machOCpuType("arm64"), 28);
    expect(machOArchitectures(content)).toEqual(["arm64", "x64"]);
  });

  it("rejects malformed and unsupported images", () => {
    expect(machOArchitectures(Buffer.from("not Mach-O"))).toEqual([]);
    const content = thinFixture("x64");
    content.writeUInt32LE(7, 4);
    expect(machOArchitectures(content)).toEqual([]);
  });
});

function thinFixture(architecture: "x64" | "arm64"): Buffer {
  const content = Buffer.alloc(64);
  content.writeUInt32LE(0xfeedfacf, 0);
  content.writeUInt32LE(machOCpuType(architecture), 4);
  return content;
}
