import { deflateSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

type Rgba = readonly [number, number, number, number];
type Point = readonly [number, number];

const navy = [11, 31, 51, 255] as const;
const blue = [63, 131, 248, 255] as const;
const red = [239, 68, 68, 255] as const;
const coral = [255, 107, 88, 255] as const;
const ink = [23, 11, 9, 255] as const;
const transparent = [0, 0, 0, 0] as const;
const white = [255, 255, 255, 255] as const;

const desktopPng = platformIcon(1024);
const desktopIco = ico(
  [16, 24, 32, 48, 64, 128, 256].map((size) => ({
    size,
    image: platformIcon(size),
  })),
);
const mobilePng = legacyIcon(1024, coral, ink, 0.28);
const adaptivePng = legacyIcon(1024, transparent, ink, 0.34);
const notificationPng = legacyIcon(192, transparent, white, 0.24);
const outputs: Array<[string, Buffer]> = [
  ["apps/desktop/icon.png", desktopPng],
  ["apps/desktop/icon.ico", desktopIco],
  ["apps/desktop/build/icon.png", desktopPng],
  ["apps/desktop/build/icon.ico", desktopIco],
  ["apps/mobile/assets/icon.png", mobilePng],
  ["apps/mobile/assets/adaptive-icon.png", adaptivePng],
  ["apps/mobile/assets/notification-icon.png", notificationPng],
];

for (const [path, content] of outputs) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}
process.stdout.write(outputs.map(([path]) => resolve(path)).join("\n") + "\n");

function platformIcon(size: number): Buffer {
  const sample = 2;
  const canvas = size * sample;
  const pixels = solidPixels(canvas, transparent);
  const inset = Math.round(canvas * 0.04);
  fillRoundedRect(
    pixels,
    canvas,
    inset,
    inset,
    canvas - inset * 2,
    canvas - inset * 2,
    Math.round(canvas * 0.19),
    navy,
  );
  fillPolygon(pixels, canvas, scaled(canvas, [
    [0.12, 0.23],
    [0.66, 0.23],
    [0.76, 0.32],
    [0.79, 0.43],
    [0.67, 0.39],
    [0.35, 0.58],
    [0.08, 0.58],
  ]), blue);
  fillPolygon(pixels, canvas, scaled(canvas, [
    [0.31, 0.62],
    [0.39, 0.65],
    [0.47, 0.64],
    [0.70, 0.47],
    [0.92, 0.47],
    [0.84, 0.79],
    [0.39, 0.79],
  ]), blue);
  fillPolygon(pixels, canvas, scaled(canvas, [
    [0.37, 0.57],
    [0.53, 0.57],
    [0.57, 0.54],
    [0.43, 0.54],
  ]), red);
  return png(size, size, downsample(pixels, canvas, sample));
}

function scaled(size: number, points: readonly Point[]): Point[] {
  return points.map(([x, y]) => [x * size, y * size]);
}

function solidPixels(size: number, color: Rgba): Buffer {
  const pixels = Buffer.alloc(size * size * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = color[0];
    pixels[offset + 1] = color[1];
    pixels[offset + 2] = color[2];
    pixels[offset + 3] = color[3];
  }
  return pixels;
}

function fillRoundedRect(
  pixels: Buffer,
  canvas: number,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
  color: Rgba,
): void {
  const right = x + width;
  const bottom = y + height;
  for (let row = y; row < bottom; row += 1) {
    for (let column = x; column < right; column += 1) {
      const nearestX = Math.max(x + radius, Math.min(column, right - radius - 1));
      const nearestY = Math.max(y + radius, Math.min(row, bottom - radius - 1));
      const dx = column - nearestX;
      const dy = row - nearestY;
      if (dx * dx + dy * dy <= radius * radius) {
        setPixel(pixels, canvas, column, row, color);
      }
    }
  }
}

function fillPolygon(
  pixels: Buffer,
  canvas: number,
  points: readonly Point[],
  color: Rgba,
): void {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const left = Math.max(0, Math.floor(Math.min(...xs)));
  const right = Math.min(canvas, Math.ceil(Math.max(...xs)));
  const top = Math.max(0, Math.floor(Math.min(...ys)));
  const bottom = Math.min(canvas, Math.ceil(Math.max(...ys)));
  for (let row = top; row < bottom; row += 1) {
    for (let column = left; column < right; column += 1) {
      if (insidePolygon(column + 0.5, row + 0.5, points)) {
        setPixel(pixels, canvas, column, row, color);
      }
    }
  }
}

function insidePolygon(x: number, y: number, points: readonly Point[]): boolean {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index, index += 1) {
    const [currentX, currentY] = points[index]!;
    const [previousX, previousY] = points[previous]!;
    if (
      (currentY > y) !== (previousY > y)
      && x < (previousX - currentX) * (y - currentY)
        / (previousY - currentY) + currentX
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function setPixel(
  pixels: Buffer,
  canvas: number,
  x: number,
  y: number,
  color: Rgba,
): void {
  const offset = (y * canvas + x) * 4;
  pixels[offset] = color[0];
  pixels[offset + 1] = color[1];
  pixels[offset + 2] = color[2];
  pixels[offset + 3] = color[3];
}

function downsample(
  source: Buffer,
  sourceSize: number,
  factor: number,
): Buffer {
  const targetSize = sourceSize / factor;
  const target = Buffer.alloc(targetSize * targetSize * 4);
  for (let y = 0; y < targetSize; y += 1) {
    for (let x = 0; x < targetSize; x += 1) {
      let alpha = 0;
      let redPremultiplied = 0;
      let greenPremultiplied = 0;
      let bluePremultiplied = 0;
      for (let sampleY = 0; sampleY < factor; sampleY += 1) {
        for (let sampleX = 0; sampleX < factor; sampleX += 1) {
          const sourceOffset = (
            ((y * factor + sampleY) * sourceSize)
            + x * factor
            + sampleX
          ) * 4;
          const sampleAlpha = source[sourceOffset + 3]!;
          alpha += sampleAlpha;
          redPremultiplied += source[sourceOffset]! * sampleAlpha;
          greenPremultiplied += source[sourceOffset + 1]! * sampleAlpha;
          bluePremultiplied += source[sourceOffset + 2]! * sampleAlpha;
        }
      }
      const targetOffset = (y * targetSize + x) * 4;
      if (alpha > 0) {
        target[targetOffset] = Math.round(redPremultiplied / alpha);
        target[targetOffset + 1] = Math.round(greenPremultiplied / alpha);
        target[targetOffset + 2] = Math.round(bluePremultiplied / alpha);
      }
      target[targetOffset + 3] = Math.round(alpha / (factor * factor));
    }
  }
  return target;
}

function legacyIcon(
  size: number,
  background: Rgba,
  foreground: Rgba,
  insetRatio: number,
): Buffer {
  const pixels = solidPixels(size, background);
  const inset = Math.round(size * insetRatio);
  const width = size - inset * 2;
  const stem = Math.round(width * 0.24);
  fill(pixels, size, inset, inset, stem, width, foreground);
  fill(pixels, size, inset, inset, width, Math.round(width * 0.22), foreground);
  fill(
    pixels,
    size,
    inset,
    inset + Math.round(width * 0.39),
    Math.round(width * 0.76),
    Math.round(width * 0.22),
    foreground,
  );
  return png(size, size, pixels);
}

function fill(
  pixels: Buffer,
  canvas: number,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Rgba,
): void {
  for (let row = Math.max(0, y); row < Math.min(canvas, y + height); row += 1) {
    for (let column = Math.max(0, x); column < Math.min(canvas, x + width); column += 1) {
      setPixel(pixels, canvas, column, row, color);
    }
  }
}

function png(width: number, height: number, pixels: Buffer): Buffer {
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let row = 0; row < height; row += 1) {
    const destination = row * (width * 4 + 1);
    scanlines[destination] = 0;
    pixels.copy(
      scanlines,
      destination + 1,
      row * width * 4,
      (row + 1) * width * 4,
    );
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(scanlines, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, "ascii");
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length, 0);
  name.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([name, data])), data.length + 8);
  return output;
}

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}

function ico(entries: Array<{ size: number; image: Buffer }>): Buffer {
  const directorySize = 6 + entries.length * 16;
  const header = Buffer.alloc(directorySize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  let imageOffset = directorySize;
  entries.forEach(({ size, image }, index) => {
    const offset = 6 + index * 16;
    header[offset] = size >= 256 ? 0 : size;
    header[offset + 1] = size >= 256 ? 0 : size;
    header[offset + 2] = 0;
    header[offset + 3] = 0;
    header.writeUInt16LE(1, offset + 4);
    header.writeUInt16LE(32, offset + 6);
    header.writeUInt32LE(image.length, offset + 8);
    header.writeUInt32LE(imageOffset, offset + 12);
    imageOffset += image.length;
  });
  return Buffer.concat([header, ...entries.map(({ image }) => image)]);
}
