import * as jpeg from "jpeg-js";
import { decodePng } from "./png-decode.js";

/**
 * Images are returned to MCP clients as base64 `image` content. An image is
 * sent unchanged when it fits the size limit. A larger PNG or JPEG is
 * re-encoded, and only downscaled when re-encoding alone does not fit, never
 * below full HD (1920×1080, measured along the image's own orientation).
 */
export const MCP_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const fullHdLongEdge = 1_920;
const fullHdShortEdge = 1_080;
const maximumDecodedMegapixels = 40;

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Media type by magic bytes; declared types and filenames are not trusted. */
export function sniffMediaType(bytes: Uint8Array): ImageMediaType | "application/pdf" | undefined {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (ascii(bytes, 0, 5) === "%PDF-") return "application/pdf";
  return undefined;
}

export type ImagePreparation =
  | { ok: true; data: string; mimeType: ImageMediaType; width?: number; height?: number; resized: boolean; reencoded: boolean }
  | { ok: false; reason: string };

export function prepareImage(bytes: Buffer, maximumBytes = MCP_IMAGE_MAX_BYTES): ImagePreparation {
  const mimeType = sniffMediaType(bytes);
  if (!mimeType || mimeType === "application/pdf") return { ok: false, reason: "The content is not a supported image." };
  if (bytes.byteLength <= maximumBytes) {
    return { ok: true, data: bytes.toString("base64"), mimeType, resized: false, reencoded: false };
  }
  if (mimeType !== "image/png" && mimeType !== "image/jpeg") {
    return { ok: false, reason: `This ${mimeType} image exceeds ${maximumBytes} bytes and cannot be resized here.` };
  }
  const decoded = decode(bytes, mimeType);
  if (!decoded) return { ok: false, reason: "The image could not be decoded for resizing." };
  const longEdge = Math.max(decoded.width, decoded.height);
  const shortEdge = Math.min(decoded.width, decoded.height);
  const minimumScale = Math.min(1, Math.max(fullHdLongEdge / longEdge, fullHdShortEdge / shortEdge));
  const scales = [...new Set([1, 0.75, 0.5, minimumScale].filter((scale) => scale >= minimumScale))]
    .sort((left, right) => right - left);
  for (const scale of scales) {
    const resized = scale === 1 ? decoded : resize(decoded, scale);
    for (const quality of [85, 70]) {
      const encoded = jpeg.encode({ width: resized.width, height: resized.height, data: resized.data }, quality).data;
      if (encoded.byteLength <= maximumBytes) {
        return {
          ok: true,
          data: Buffer.from(encoded).toString("base64"),
          mimeType: "image/jpeg",
          width: resized.width,
          height: resized.height,
          resized: scale !== 1,
          reencoded: true,
        };
      }
    }
  }
  return { ok: false, reason: "The image is too large to return even at full HD resolution." };
}

interface Bitmap {
  width: number;
  height: number;
  /** RGBA with alpha already composited onto white. */
  data: Buffer;
}

function decode(bytes: Buffer, mimeType: "image/png" | "image/jpeg"): Bitmap | undefined {
  try {
    if (mimeType === "image/jpeg") {
      const image = jpeg.decode(bytes, {
        formatAsRGBA: true,
        maxResolutionInMP: maximumDecodedMegapixels,
        maxMemoryUsageInMB: 256,
      });
      return { width: image.width, height: image.height, data: image.data };
    }
    const image = decodePng(bytes, maximumDecodedMegapixels * 1_000_000);
    if (!image) return undefined;
    const data = image.data;
    for (let index = 0; index < data.length; index += 4) {
      const alpha = data[index + 3]! / 255;
      for (let channel = 0; channel < 3; channel += 1) {
        data[index + channel] = Math.round(data[index + channel]! * alpha + 255 * (1 - alpha));
      }
      data[index + 3] = 255;
    }
    return { width: image.width, height: image.height, data };
  } catch {
    return undefined;
  }
}

/** Area-averaging downscale, which keeps screenshot text legible. */
function resize(source: Bitmap, scale: number): Bitmap {
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const data = Buffer.alloc(width * height * 4);
  const xRatio = source.width / width;
  const yRatio = source.height / height;
  for (let y = 0; y < height; y += 1) {
    const top = y * yRatio;
    const bottom = Math.min(source.height, top + yRatio);
    for (let x = 0; x < width; x += 1) {
      const left = x * xRatio;
      const right = Math.min(source.width, left + xRatio);
      let red = 0, green = 0, blue = 0, total = 0;
      for (let sy = Math.floor(top); sy < Math.ceil(bottom); sy += 1) {
        const yWeight = Math.min(sy + 1, bottom) - Math.max(sy, top);
        for (let sx = Math.floor(left); sx < Math.ceil(right); sx += 1) {
          const weight = yWeight * (Math.min(sx + 1, right) - Math.max(sx, left));
          const offset = (sy * source.width + sx) * 4;
          red += source.data[offset]! * weight;
          green += source.data[offset + 1]! * weight;
          blue += source.data[offset + 2]! * weight;
          total += weight;
        }
      }
      const target = (y * width + x) * 4;
      data[target] = Math.round(red / total);
      data[target + 1] = Math.round(green / total);
      data[target + 2] = Math.round(blue / total);
      data[target + 3] = 255;
    }
  }
  return { width, height, data };
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}
