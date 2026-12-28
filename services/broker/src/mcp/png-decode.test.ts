import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodePng } from "./png-decode.js";

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
}

describe("decodePng", () => {
  it("refuses image data that inflates beyond the declared size instead of exhausting memory", () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1_000, 0);
    header.writeUInt32BE(1_000, 4);
    header[8] = 8;
    header[9] = 6;
    const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header), chunk("IDAT", bomb), chunk("IEND", Buffer.alloc(0))]);
    expect(decodePng(png, 40_000_000)).toBeUndefined();
  });
});
