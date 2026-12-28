import type { Incident, OdinReopening } from "@faultline/contracts";
import { OdinAttachments } from "./odin-ingestion-data.js";

export const ODIN_REOPENED_LABEL = "Bug Reporter report reopened";

// ObservedError.message bound; Developers validate claimed incidents against it.
const MESSAGE_LIMIT = 20_000;
const TRUNCATED = "\n[Truncated. The complete text is in the Bug Reporter evidence.]";
// The Developer rejects more than eight report images, images over 10 MiB, and
// evidence over 80 MiB, so the prioritized bundle stays inside those bounds.
const IMAGE_LIMIT = 8;
const IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TEXT_BUDGET = 78 * 1024 * 1024;

function clip(text: string, room: number) {
  if (text.length <= room) return text;
  if (room <= TRUNCATED.length) return "";
  const kept = text.slice(0, room - TRUNCATED.length);
  // Never end on half of a surrogate pair.
  return (/[\uD800-\uDBFF]$/u.test(kept) ? kept.slice(0, -1) : kept) + TRUNCATED;
}

// Developers read incident.error.message as the report text. A reopened report
// leads with its newest reopening so refined steps outrank the original report.
export function reopenedReportMessage(original: string, reopenings: OdinReopening[]) {
  const newest = [...reopenings].reverse();
  const parts = [
    `The reporter reopened this bug after it closed (${newest.length} ${newest.length === 1 ? "reopening" : "reopenings"}). `
      + "Where reports disagree, the newest reopening takes priority, then earlier reopenings, then the original report. "
      + "Images attached to reopenings come before the original screenshots.",
    ...newest.map((item, index) =>
      `Reopening ${newest.length - index}${index === 0 ? " (newest)" : ""}, ${item.reopenedAt}`
      + `${item.reopenedBy ? ` by ${item.reopenedBy}` : ""}`
      + `${item.attachmentCount ? `, ${item.attachmentCount} attached ${item.attachmentCount === 1 ? "file" : "files"}` : ""}:\n${item.reason}`),
    `Original report:\n${original}`,
  ];
  let message = "";
  for (const part of parts) {
    const separator = message ? "\n\n" : "";
    const room = MESSAGE_LIMIT - message.length - separator.length;
    const clipped = clip(part, room);
    if (!clipped) break;
    message += separator + clipped;
    if (clipped !== part) break;
  }
  return message;
}

export function incidentWithOdinReopenings(incident: Incident): Incident {
  if (!incident.odinReopenings?.length || incident.error.attributes.ingestion !== "odin") return incident;
  return {
    ...incident,
    error: { ...incident.error, message: reopenedReportMessage(incident.error.message, incident.odinReopenings) },
  };
}

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
  if (["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))) return "gif";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return undefined;
}

type ReportBundle = { reportId?: unknown; description?: unknown; evidence?: Record<string, unknown> };

/**
 * Builds the Developer's evidence for a reopened report. Images attached to
 * reopenings (newest reopening first) precede the original screenshots, and the
 * original's logs, annotations, and metadata are kept. Developers receive every
 * attached file, named, through the job's attachments route.
 */
export function prioritizedOdinEvidence(original: ReportBundle, reopeningsNewestFirst: ReportBundle[]) {
  const added = reopeningsNewestFirst.flatMap((bundle) =>
    (OdinAttachments.safeParse(bundle.evidence?.attachments ?? []).data ?? []).flatMap((file) => {
      const bytes = Buffer.from(file.data, "base64");
      return bytes.byteLength <= IMAGE_BYTES && imageType(bytes) ? [file.data] : [];
    }));
  const evidence = original.evidence ?? {};
  // Everything but images and attachment bytes, which travel separately.
  const { screenshot: _screenshot, original: _original, screenshots: _screenshots, attachments: _attachments, ...text } = evidence;
  const textLength = Object.keys(text).length ? JSON.stringify(text).length : 0;
  const earlier = [
    evidence.screenshot || evidence.original,
    ...(Array.isArray(evidence.screenshots) ? evidence.screenshots : []),
  ].filter((value): value is string => typeof value === "string" && value !== "");
  const images: string[] = [];
  let size = 0;
  for (const image of [...added, ...earlier]) {
    if (images.length === IMAGE_LIMIT) break;
    if (images.includes(image) || textLength + size + image.length > IMAGE_TEXT_BUDGET) continue;
    images.push(image);
    size += image.length;
  }
  return Buffer.from(JSON.stringify({
    reportId: original.reportId,
    description: original.description,
    evidence: { ...text, ...(images.length ? { screenshot: images[0], screenshots: images.slice(1) } : {}) },
  }));
}
