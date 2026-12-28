import { inflateSync } from "node:zlib";

/**
 * Minimal non-interlaced PNG decoder to RGBA, enough to downscale
 * screenshots. It covers every bit depth and color type of the PNG spec
 * except Adam7 interlacing, which returns undefined (the image is then sent
 * as-is or refused as too large).
 */
export function decodePng(bytes: Buffer, maximumPixels: number): { width: number; height: number; data: Buffer } | undefined {
  if (bytes.byteLength < 33 || bytes.readUInt32BE(12) !== 0x49484452) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const interlace = bytes[28]!;
  if (!width || !height || width * height > maximumPixels || interlace !== 0) return undefined;
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(bitDepth)) return undefined;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const compressed: Buffer[] = [];
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "PLTE") palette = data;
    else if (type === "tRNS") transparency = data;
    else if (type === "IDAT") compressed.push(data);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (colorType === 3 && !palette) return undefined;
  const bitsPerPixel = channels * bitDepth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const pixelBytes = Math.max(1, Math.ceil(bitsPerPixel / 8));
  // Cap inflation at the declared image size so a compression bomb cannot exhaust broker memory.
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: (stride + 1) * height }); } catch { return undefined; }
  if (raw.byteLength < (stride + 1) * height) return undefined;
  const scanlines = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= pixelBytes ? scanlines[out + x - pixelBytes]! : 0;
      const up = y > 0 ? scanlines[out - stride + x]! : 0;
      const upLeft = y > 0 && x >= pixelBytes ? scanlines[out - stride + x - pixelBytes]! : 0;
      const value = line[x]!;
      scanlines[out + x] = filter === 0 ? value
        : filter === 1 ? value + left
          : filter === 2 ? value + up
            : filter === 3 ? value + ((left + up) >> 1)
              : filter === 4 ? value + paeth(left, up, upLeft)
                : value;
    }
  }
  const sample = (row: number, index: number): number => {
    if (bitDepth === 16) return scanlines[row * stride + index * 2]!;
    if (bitDepth === 8) return scanlines[row * stride + index]!;
    const bit = index * bitDepth;
    const byte = scanlines[row * stride + (bit >> 3)]!;
    return (byte >> (8 - bitDepth - (bit & 7))) & ((1 << bitDepth) - 1);
  };
  const scale = (value: number) => bitDepth >= 8 ? value : Math.round((value * 255) / ((1 << bitDepth) - 1));
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4;
      let red: number, green: number, blue: number, alpha = 255;
      if (colorType === 3) {
        const index = sample(y, x);
        red = palette![index * 3] ?? 0;
        green = palette![index * 3 + 1] ?? 0;
        blue = palette![index * 3 + 2] ?? 0;
        alpha = transparency?.[index] ?? 255;
      } else if (colorType === 0 || colorType === 4) {
        red = green = blue = scale(sample(y, x * channels));
        if (colorType === 4) alpha = scale(sample(y, x * channels + 1));
      } else {
        red = sample(y, x * channels);
        green = sample(y, x * channels + 1);
        blue = sample(y, x * channels + 2);
        if (colorType === 6) alpha = sample(y, x * channels + 3);
      }
      data[target] = red;
      data[target + 1] = green;
      data[target + 2] = blue;
      data[target + 3] = alpha;
    }
  }
  return { width, height, data };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  return toLeft <= toUp && toLeft <= toUpLeft ? left : toUp <= toUpLeft ? up : upLeft;
}
