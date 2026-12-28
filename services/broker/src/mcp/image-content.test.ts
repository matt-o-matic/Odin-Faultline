import { randomBytes } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import * as jpeg from "jpeg-js";
import { describe, expect, it } from "vitest";
import type { BridgeResponse } from "./bridge.js";
import { prepareImage, sniffMediaType } from "./image-content.js";
import { decodePng } from "./png-decode.js";
import type { McpToolContext } from "./tool-kit.js";
import { readTools } from "./tools-read.js";

/** Encodes RGBA as PNG, cycling all five row filters to exercise the decoder. */
function encodePng(width: number, height: number, rgba: Buffer, colorType = 6, palette?: Buffer): Buffer {
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * channels;
  const rows = Buffer.alloc((stride + 1) * height);
  const pixel = (y: number, x: number) => y < 0 || x < 0 ? 0 : rgba[y * stride + x]!;
  for (let y = 0; y < height; y += 1) {
    const filter = y % 5;
    rows[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x += 1) {
      const left = pixel(y, x - channels), up = pixel(y - 1, x), upLeft = pixel(y - 1, x - channels);
      const estimate = left + up - upLeft;
      const paeth = [left, up, upLeft].sort((a, b) => Math.abs(estimate - a) - Math.abs(estimate - b))[0]!;
      const predictor = [0, left, up, (left + up) >> 1,
        Math.abs(estimate - left) <= Math.abs(estimate - up) && Math.abs(estimate - left) <= Math.abs(estimate - upLeft)
          ? left : Math.abs(estimate - up) <= Math.abs(estimate - upLeft) ? up : paeth][filter]!;
      rows[y * (stride + 1) + 1 + x] = (pixel(y, x) - predictor) & 0xff;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.byteLength, 0);
    header.write(type, 4, "latin1");
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([header, data, checksum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...(palette ? [chunk("PLTE", palette)] : []),
    chunk("IDAT", deflateSync(rows, { level: 1 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function noisePng(width: number, height: number): Buffer {
  const rgba = randomBytes(width * height * 4);
  for (let index = 3; index < rgba.length; index += 4) rgba[index] = 255;
  return encodePng(width, height, rgba);
}

function dimensions(base64: string) {
  const decoded = jpeg.decode(Buffer.from(base64, "base64"));
  return { width: decoded.width, height: decoded.height };
}

describe("MCP image content", () => {
  it("identifies media types by magic bytes", () => {
    expect(sniffMediaType(noisePng(2, 2))).toBe("image/png");
    expect(sniffMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMediaType(Buffer.from("GIF89a"))).toBe("image/gif");
    expect(sniffMediaType(Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "))).toBe("image/webp");
    expect(sniffMediaType(Buffer.from("%PDF-1.7"))).toBe("application/pdf");
    expect(sniffMediaType(Buffer.from("<svg/>"))).toBeUndefined();
  });

  it("decodes filtered truecolor and palette PNGs", () => {
    const rgba = randomBytes(7 * 5 * 4);
    expect(decodePng(encodePng(7, 5, rgba), 1_000)?.data.equals(rgba)).toBe(true);
    const palette = Buffer.from([255, 0, 0, 0, 0, 255]);
    const indexes = Buffer.from([0, 1, 1, 0]);
    expect([...decodePng(encodePng(2, 2, indexes, 3, palette), 1_000)!.data])
      .toEqual([255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255]);
    expect(decodePng(encodePng(7, 5, rgba), 10)).toBeUndefined();
  });

  it("returns images that fit unchanged", () => {
    const small = noisePng(64, 48);
    const prepared = prepareImage(small);
    expect(prepared).toMatchObject({ ok: true, mimeType: "image/png", resized: false, reencoded: false });
    expect(prepared.ok && Buffer.from(prepared.data, "base64").equals(small)).toBe(true);
  });

  it("downscales only when needed and never below full HD", () => {
    const large = noisePng(3_840, 2_160);
    const reencoded = prepareImage(large, large.byteLength - 1);
    expect(reencoded).toMatchObject({ ok: true, mimeType: "image/jpeg", reencoded: true, resized: false, width: 3_840, height: 2_160 });

    const fullResolution = jpeg.encode(jpeg.decode(Buffer.from((reencoded as { data: string }).data, "base64")), 85).data.byteLength;
    const limit = Math.floor(fullResolution * 0.3);
    const constrained = prepareImage(large, limit);
    expect(constrained.ok).toBe(true);
    if (!constrained.ok) return;
    expect(constrained.resized).toBe(true);
    const size = dimensions(constrained.data);
    expect(size.width).toBeGreaterThanOrEqual(1_920);
    expect(size.height).toBeGreaterThanOrEqual(1_080);
    expect(Buffer.from(constrained.data, "base64").byteLength).toBeLessThanOrEqual(limit);

    const portrait = noisePng(1_179, 2_556);
    const phone = prepareImage(portrait, 900_000);
    if (phone.ok) {
      const phoneSize = dimensions(phone.data);
      expect(Math.max(phoneSize.width, phoneSize.height)).toBeGreaterThanOrEqual(1_920);
      expect(Math.min(phoneSize.width, phoneSize.height)).toBeGreaterThanOrEqual(1_080);
    }
    expect(prepareImage(large, 20_000)).toEqual({ ok: false, reason: "The image is too large to return even at full HD resolution." });
  }, 60_000);

  it("returns an attachment image as MCP image content", async () => {
    const png = noisePng(32, 32);
    const definition = readTools.find((candidate) => candidate.name === "get_incident_attachment")!;
    const context = {
      async call(): Promise<BridgeResponse> {
        return { status: 200, contentType: "image/png", body: png, json: () => undefined };
      },
    } as unknown as McpToolContext;
    const result = await definition.run(context, { incidentId: "inc_1", attachmentId: "operator:art_1" });
    expect(result.content[0]).toEqual({ type: "image", data: png.toString("base64"), mimeType: "image/png" });
  });
});
