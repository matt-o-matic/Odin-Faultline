import { createHash } from "node:crypto";
import type { EngineRunRequest } from "@faultline/contracts";
import type { BrokerRequest, ClaimedJob } from "./worker-support.js";

const MAX_REPORT_BYTES = 80 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type ImageInput = NonNullable<EngineRunRequest["imageAttachments"]>[number];
export type OdinScreenshot = ImageInput & { sha256: string };
export interface OdinReport {
  screenshots: OdinScreenshot[];
  /** Logs, annotations, metadata, environment: everything except images and attached files. */
  textEvidence: Record<string, unknown>;
}

export async function loadOdinImages(
  job: ClaimedJob,
  brokerRequest: BrokerRequest,
  signal?: AbortSignal,
): Promise<EngineRunRequest["imageAttachments"]> {
  return (await loadOdinReport(job, brokerRequest, signal))?.screenshots
    .map(({ sha256: _sha256, ...image }) => image);
}

/** The detected type of PNG, JPEG, GIF, or WebP bytes; declared types are not trusted. */
export function detectImageMimeType(image: Uint8Array): string | undefined {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  return bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    ? "image/png"
    : bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "image/jpeg"
    : ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii")) ? "image/gif"
    : bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP"
      ? "image/webp" : undefined;
}

export async function loadOdinReport(
  job: ClaimedJob,
  brokerRequest: BrokerRequest,
  signal?: AbortSignal,
): Promise<OdinReport | undefined> {
  if (job.incident.error.attributes?.ingestion !== "odin") return undefined;
  const response = await brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(job.id)}/odin-evidence`,
    { signal },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Odin evidence could not be loaded (${response.status}).`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Odin evidence response is empty.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_REPORT_BYTES) {
        await reader.cancel();
        throw new Error("Odin evidence exceeds the worker bound.");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  if (createHash("sha256").update(bytes).digest("hex") !== response.headers.get("x-faultline-evidence-sha256"))
    throw new Error("Odin evidence integrity changed.");
  const report = JSON.parse(bytes.toString("utf8")) as {
    reportId?: unknown;
    evidence?: { screenshot?: unknown; original?: unknown; screenshots?: unknown; attachments?: unknown };
  };
  if (report.reportId !== job.incident.error.attributes.reportId || !report.evidence)
    throw new Error("Odin evidence does not match the claimed report.");
  // Attached files arrive, named and bounded, through the job's attachments route.
  const { screenshot, original, screenshots, attachments: _attachments, ...textEvidence } = report.evidence;
  const primary = screenshot || original;
  if (screenshots !== undefined && !Array.isArray(screenshots))
    throw new Error("Odin screenshots must be an array.");
  const images = [primary, ...(Array.isArray(screenshots) ? screenshots : [])]
    .filter((value) => value !== undefined && value !== null && value !== "");
  if (images.length > 8) throw new Error("Odin reports support at most eight screenshots per investigation.");
  const seen = new Set<string>();
  return { textEvidence, screenshots: images.flatMap((value, index) => {
    if (typeof value !== "string" || value.length > 14_000_000)
      throw new Error("Odin screenshot encoding is invalid or exceeds 10 MiB.");
    const dataUrl = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/u.exec(value);
    const base64 = dataUrl?.[2] ?? value;
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64) || base64.length % 4 !== 0)
      throw new Error("Odin screenshot must contain a base64 image, not a URL or file path.");
    const image = Buffer.from(base64, "base64");
    if (image.byteLength > MAX_IMAGE_BYTES || image.toString("base64") !== base64)
      throw new Error("Odin screenshot encoding is invalid or exceeds 10 MiB.");
    const mimeType = detectImageMimeType(image);
    if (!mimeType || (dataUrl && dataUrl[1] !== mimeType))
      throw new Error("Odin screenshot must be a PNG, JPEG, GIF, or WebP image with matching content type.");
    const digest = createHash("sha256").update(image).digest("hex");
    if (seen.has(digest)) return [];
    seen.add(digest);
    return [{
      type: "image" as const,
      name: `odin-screenshot-${index + 1}.${mimeType.split("/")[1]}`,
      mimeType,
      sizeBytes: image.byteLength,
      dataUrl: `data:${mimeType};base64,${base64}`,
      sha256: digest,
    }];
  }) };
}
