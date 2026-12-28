import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { simpleParser } from "mailparser";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  EmailAttachmentLimitsSchema,
  type EmailAttachmentLimits,
  type EmailAttachmentRecord,
} from "@faultline/contracts";
import { recipientRoleForMailbox, type AdapterMessage } from "./email-adapters.js";

const require = createRequire(import.meta.url);
const unzipper = require("unzipper") as { Open: { buffer(value: Buffer): Promise<{ files: Array<{ path: string; type: string; vars?: { uncompressedSize?: number; flags?: number }; buffer(): Promise<Buffer> }> }> } };

const SUPPORTED_MIME = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);
const EXTENSION_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export const SAFE_PDF_DOCUMENT_OPTIONS = {
  isEvalSupported: false,
} as const;

export interface NormalizedEmail {
  sender: string;
  recipients: string[];
  recipientRole: "to" | "cc" | "bcc" | "delivery-metadata" | "unknown";
  subject: string;
  receivedAt?: string;
  normalizedBody: string;
  authoredContribution: string;
  messageId?: string;
  threadId?: string;
  inReplyTo?: string;
  references: string[];
  attachments: NormalizedAttachment[];
}

export interface NormalizedAttachment {
  id?: string;
  filename: string;
  declaredMime?: string;
  detectedMime?: string;
  bytes: Uint8Array;
  sizeBytes: number;
  sha256: string;
  text?: string;
  imageDataUrl?: string;
  record?: EmailAttachmentRecord;
}

export interface ParsedMimeMessage {
  headers: Record<string, string>;
  body: string;
  attachments: Array<{ filename: string; mimeType?: string; bytes: Uint8Array }>;
}

export function parseMimeMessage(raw: Uint8Array, limitsInput?: Partial<EmailAttachmentLimits>): ParsedMimeMessage {
  const limits = EmailAttachmentLimitsSchema.parse(limitsInput ?? {});
  if (raw.byteLength > limits.maxMessageBytes) throw new Error("MIME message exceeds the configured size limit.");
  const source = new TextDecoder("utf-8", { fatal: false }).decode(raw);
  const separator = source.search(/\r?\n\r?\n/u);
  const headerText = separator >= 0 ? source.slice(0, separator) : source;
  const body = separator >= 0 ? source.slice(separator + (source[separator] === "\r" ? 4 : 2)) : "";
  const headers = parseHeaders(headerText);
  const contentType = headers["content-type"] ?? "text/plain";
  const boundary = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(contentType)?.[1]
    ?? /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(contentType)?.[2];
  if (!boundary) return { headers, body: contentType.toLowerCase().includes("html") ? stripHtmlToText(body) : body, attachments: [] };
  const parts = body.split(`--${boundary}`).slice(1);
  if (parts.length > limits.maxMimeParts) throw new Error("MIME part count exceeds the configured limit.");
  let textBody = "";
  const attachments: ParsedMimeMessage["attachments"] = [];
  for (const part of parts) {
    if (part.startsWith("--")) continue;
    const partSeparator = part.search(/\r?\n\r?\n/u);
    if (partSeparator < 0) continue;
    const partHeaders = parseHeaders(part.slice(0, partSeparator));
    const transfer = partHeaders["content-transfer-encoding"]?.toLowerCase();
    const encoded = part.slice(partSeparator + (part[partSeparator] === "\r" ? 4 : 2)).replace(/\r?\n--$/u, "");
    const bytes = decodeTransferEncoding(encoded, transfer, limits.maxAttachmentBytes);
    const partType = ((partHeaders["content-type"] ?? "text/plain").split(";", 1)[0] ?? "text/plain").trim().toLowerCase();
    const filename = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(partHeaders["content-disposition"] ?? "")?.[1]
      ?? /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(partHeaders["content-disposition"] ?? "")?.[2];
    if (filename || /attachment/iu.test(partHeaders["content-disposition"] ?? "")) {
      attachments.push({ filename: filename ?? "attachment", mimeType: partType, bytes });
    } else if (!textBody && (partType === "text/plain" || partType === "text/html")) {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      textBody = partType === "text/html" ? stripHtmlToText(text) : text;
    }
  }
  return { headers, body: textBody, attachments };
}

export function normalizeEmailMessage(message: AdapterMessage, limitsInput?: Partial<EmailAttachmentLimits>, decodeAttachments = true): NormalizedEmail {
  const limits = EmailAttachmentLimitsSchema.parse(limitsInput ?? {});
  const parsedRaw = message.raw ? parseMimeMessage(message.raw, limits) : undefined;
  const subject = decodeMimeHeader(message.subject || parsedRaw?.headers.subject || "").slice(0, 1_000);
  const normalizedBody = normalizeBody(message.body ?? parsedRaw?.body ?? decodeRawBody(message.raw));
  const attachments = normalizeAttachments(message.attachments ?? parsedRaw?.attachments ?? [], limits, decodeAttachments);
  return {
    sender: decodeMimeHeader(message.sender || parsedRaw?.headers.from || "").slice(0, 320),
    recipients: normalizeRecipientAddresses(message.recipients.length
      ? message.recipients
      : [parsedRaw?.headers.to, parsedRaw?.headers.cc].filter((value): value is string => Boolean(value))),
    recipientRole: message.recipientRole ?? recipientRoleFromHeaders(parsedRaw?.headers, message.monitoredMailbox),
    subject,
    receivedAt: message.receivedAt && !Number.isNaN(Date.parse(message.receivedAt))
      ? new Date(message.receivedAt).toISOString()
      : undefined,
    normalizedBody,
    authoredContribution: extractAuthoredContribution(normalizedBody),
    messageId: normalizeMessageId(message.messageId || parsedRaw?.headers["message-id"]),
    threadId: message.threadId?.trim().slice(0, 512),
    inReplyTo: normalizeMessageId(message.inReplyTo || parsedRaw?.headers["in-reply-to"]),
    references: (message.references ?? parsedRaw?.headers.references?.split(/\s+/u) ?? []).map(normalizeMessageId).filter((value): value is string => Boolean(value)).slice(0, 100),
    attachments,
  };
}

const EMAIL_ADDRESS = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+/gu;

function normalizeRecipientAddresses(values: readonly string[]): string[] {
  const recipients = new Set<string>();
  for (const value of values) {
    const decoded = decodeMimeHeader(value).trim();
    const matches = decoded.match(EMAIL_ADDRESS);
    for (const candidate of matches?.length ? matches : decoded.split(/[,;]/u)) {
      const recipient = candidate.trim().slice(0, 320);
      if (recipient) recipients.add(recipient);
      if (recipients.size >= 500) return [...recipients];
    }
  }
  return [...recipients];
}

/** Production raw-MIME path. mailparser handles nested multipart sections,
 * folded/encoded headers, charsets, and transfer encodings; the existing
 * synchronous normalizer remains for already-decoded provider messages and
 * deterministic unit fixtures. */
export async function normalizeEmailMessageAsync(message: AdapterMessage, limitsInput?: Partial<EmailAttachmentLimits>, decodeAttachments = true): Promise<NormalizedEmail> {
  const limits = EmailAttachmentLimitsSchema.parse(limitsInput ?? {});
  if (!message.raw) {
    const normalized = normalizeEmailMessage(message, limits, decodeAttachments);
    if (decodeAttachments) await decodeAdvancedEvidence(normalized.attachments, limits);
    return normalized;
  }
  if (message.raw.byteLength > limits.maxMessageBytes) throw new Error("MIME message exceeds the configured size limit.");
  const parsed = await simpleParser(Buffer.from(message.raw), {
    maxBodyLength: limits.maxMessageBytes,
    skipHtmlToText: false,
  });
  if (parsed.attachments.length > limits.maxMimeParts) throw new Error("MIME attachment count exceeds the configured limit.");
  const parsedAttachments = parsed.attachments.slice(0, limits.maxMimeParts).map((attachment) => ({
    filename: attachment.filename || "attachment",
    mimeType: attachment.contentType,
    bytes: Uint8Array.from(attachment.content),
  }));
  const sender = message.sender || parsed.from?.text || "";
  const parsedHeaders = (parsed as unknown as { headers?: ReadonlyMap<string, unknown> }).headers ?? new Map<string, unknown>();
  const deliveryRecipients = ["delivered-to", "x-original-to"].flatMap((name) => mailParserHeaderValues(parsedHeaders, name));
  const recipients = message.recipients.length
    ? message.recipients
    : [...addressValues(parsed.to), ...addressValues(parsed.cc), ...addressValues(parsed.bcc), ...deliveryRecipients];
  const normalized = normalizeEmailMessage({
    ...message,
    raw: undefined,
    sender,
    recipients,
    subject: message.subject || parsed.subject || "",
    recipientRole: message.recipientRole ?? (message.monitoredMailbox
      ? recipientRoleForMailbox(message.monitoredMailbox, addressValues(parsed.to).join(","), addressValues(parsed.cc).join(","), addressValues(parsed.bcc).join(","), deliveryRecipients.join(","))
      : parsed.to ? "to" : parsed.cc ? "cc" : parsed.bcc ? "bcc" : deliveryRecipients.length ? "delivery-metadata" : "unknown"),
    messageId: message.messageId || parsed.messageId,
    inReplyTo: message.inReplyTo || parsed.inReplyTo,
    references: message.references?.length ? message.references : parsed.references,
    body: message.body ?? (typeof parsed.text === "string" ? parsed.text : typeof parsed.html === "string" ? parsed.html : ""),
    attachments: message.attachments?.length ? message.attachments : parsedAttachments,
  }, limits, decodeAttachments);
  if (decodeAttachments) await decodeAdvancedEvidence(normalized.attachments, limits);
  return normalized;
}

async function decodeAdvancedEvidence(attachments: NormalizedAttachment[], limits: EmailAttachmentLimits): Promise<void> {
  for (const attachment of attachments) {
    if (attachment.detectedMime === "application/pdf") {
      attachment.text = await decodePdfEvidence(attachment.bytes, limits);
    } else if (attachment.detectedMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      || attachment.detectedMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
      const text = await decodeOfficeEvidence(attachment.bytes, attachment.detectedMime, limits);
      if (text !== undefined) attachment.text = text;
    }
  }
}

function addressValues(value: unknown): string[] {
  if (!value) return [];
  const values: string[] = [];
  const items = Array.isArray(value) ? value : [value];
  for (const item of items) {
    if (typeof item === "string") {
      values.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as { address?: unknown; text?: unknown; value?: unknown };
    if (typeof record.address === "string") values.push(record.address);
    if (Array.isArray(record.value)) {
      for (const entry of record.value) {
        if (entry && typeof entry === "object" && typeof (entry as { address?: unknown }).address === "string")
          values.push((entry as { address: string }).address);
      }
    } else if (record.value && typeof record.value === "object" && typeof (record.value as { address?: unknown }).address === "string") {
      values.push((record.value as { address: string }).address);
    } else if (typeof record.text === "string") {
      values.push(record.text);
    }
  }
  return [...new Set(values.map((entry) => entry.trim()).filter(Boolean))].slice(0, 500);
}

function mailParserHeaderValues(headers: ReadonlyMap<string, unknown>, name: string): string[] {
  const value = headers.get(name);
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  const record = value as { text?: unknown; value?: unknown };
  if (typeof record.text === "string") return [record.text];
  return Array.isArray(record.value)
    ? record.value.map((entry) => typeof entry === "object" && entry !== null && typeof (entry as { address?: unknown }).address === "string" ? (entry as { address: string }).address : undefined).filter((entry): entry is string => Boolean(entry))
    : [];
}

export function normalizeRecipients(headers: Record<string, string | undefined>, envelopeRecipients: readonly string[] = []): string[] {
  const values = [
    ...envelopeRecipients,
    headers.to,
    headers.cc,
    headers["delivered-to"],
    headers["x-original-to"],
  ].flatMap((value) => value ? value.split(/[,;]/u) : []);
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))].slice(0, 500);
}

function recipientRoleFromHeaders(headers: Record<string, string> | undefined, monitoredMailbox?: string): NormalizedEmail["recipientRole"] {
  if (!headers) return "unknown";
  if (monitoredMailbox) return recipientRoleForMailbox(monitoredMailbox, headers.to ?? "", headers.cc ?? "", headers.bcc ?? "", [headers["delivered-to"], headers["x-original-to"]].filter(Boolean).join(","));
  if (headers.to?.trim()) return "to";
  if (headers.cc?.trim()) return "cc";
  if (headers.bcc?.trim()) return "bcc";
  if (headers["delivered-to"]?.trim() || headers["x-original-to"]?.trim()) return "delivery-metadata";
  return "unknown";
}

export function extractAuthoredContribution(body: string): string {
  const lines = body.split(/\r?\n/u);
  const authored: string[] = [];
  for (const line of lines) {
    if (/^\s*>/u.test(line)) continue;
    if (/^\s*On .+wrote:\s*$/iu.test(line)) break;
    if (/^\s*-{2,}\s*$/u.test(line)) break;
    if (/^\s*From:\s+.+$/iu.test(line) && authored.length > 0) break;
    authored.push(line);
  }
  return authored.join("\n").trim().slice(0, 100_000);
}

export function normalizeBody(value: string): string {
  const bounded = value.slice(0, 200_000);
  if (!/<(?:html|body|div|p|br|script|style)\b/iu.test(bounded)) return bounded.replace(/\r\n?/gu, "\n").trim();
  return stripHtmlToText(bounded).replace(/\r\n?/gu, "\n").trim();
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<\s*(blockquote|q)[^>]*>[\s\S]*?<\/\s*\1\s*>/giu, " ")
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\/\s*\1\s*>/giu, " ")
    .replace(/<\s*br\s*\/?>/giu, "\n")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&(?:lt|gt|amp|quot|#39);/giu, (entity) => ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#39;": "'" }[entity.toLowerCase()] ?? " "))
    .replace(/[ \t]+/gu, " ");
}

export function decodeMimeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/giu, (_whole, charset: string, encoding: string, payload: string) => {
    try {
      const bytes = encoding.toLowerCase() === "b"
        ? Buffer.from(payload, "base64")
        : Buffer.from(payload.replace(/_/gu, " ").replace(/=([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "binary");
      return new TextDecoder(charset || "utf-8", { fatal: false }).decode(bytes);
    } catch {
      return payload;
    }
  });
}

export function normalizeAttachments(
  attachments: readonly NonNullable<AdapterMessage["attachments"]>[number][],
  limits: EmailAttachmentLimits,
  decodeEvidence = true,
): NormalizedAttachment[] {
  let total = 0;
  return attachments.slice(0, limits.maxMimeParts).map((attachment) => {
    const bytes = attachment.bytes;
    total += bytes.byteLength;
    const filename = sanitizeFilename(attachment.filename);
    const declaredMime = attachment.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
    const detectedMime = detectMime(bytes, filename, declaredMime);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const normalized: NormalizedAttachment = {
      filename,
      declaredMime,
      detectedMime,
      bytes,
      sizeBytes: bytes.byteLength,
      sha256,
    };
    if (bytes.byteLength > limits.maxAttachmentBytes || total > limits.maxMessageBytes) return normalized;
    if (!detectedMime || !SUPPORTED_MIME.has(detectedMime)) return normalized;
    if (!decodeEvidence) return normalized;
    if (detectedMime.startsWith("text/") || detectedMime === "application/json") {
      normalized.text = decodeTextEvidence(bytes, limits.maxDecodedTextBytes);
    } else if (detectedMime.startsWith("image/")) {
      normalized.imageDataUrl = `data:${detectedMime};base64,${Buffer.from(bytes).toString("base64")}`;
    }
    return normalized;
  });
}

export function decodeCleanAttachment(
  attachment: NormalizedAttachment,
  limits: EmailAttachmentLimits,
): NormalizedAttachment {
  const [decoded] = normalizeAttachments([{
    filename: attachment.filename,
    mimeType: attachment.declaredMime,
    bytes: attachment.bytes,
  }], limits, true);
  return { ...attachment, text: attachment.text ?? decoded?.text, imageDataUrl: attachment.imageDataUrl ?? decoded?.imageDataUrl, detectedMime: decoded?.detectedMime };
}

/** Decode richer document evidence only after the caller has a clean scan. */
export async function decodeCleanAttachmentAsync(
  attachment: NormalizedAttachment,
  limits: EmailAttachmentLimits,
): Promise<NormalizedAttachment> {
  const decoded = decodeCleanAttachment(attachment, limits);
  if (decoded.detectedMime === "application/pdf"
    || decoded.detectedMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    || decoded.detectedMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
    try {
      await decodeAdvancedEvidence([decoded], limits);
    } catch {
      // The original bytes remain clean evidence, but a malformed or
      // resource-exhausted inert decoder must not block the whole intake.
      decoded.text = undefined;
    }
  }
  return decoded;
}

export async function validateAttachmentForStorage(
  attachment: NormalizedAttachment,
  limits: EmailAttachmentLimits,
): Promise<{ supported: boolean; reason?: string }> {
  if (attachment.sizeBytes > limits.maxAttachmentBytes) return { supported: false, reason: "attachment-size-limit" };
  if (!attachment.detectedMime || !SUPPORTED_MIME.has(attachment.detectedMime)) return { supported: false, reason: "unsupported-type" };
  if (isArchiveSignature(attachment.bytes) && !["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"].includes(attachment.detectedMime)) {
    return { supported: false, reason: "archive-type" };
  }
  if (attachment.detectedMime.startsWith("image/") && !hasImageSignature(attachment.bytes, attachment.detectedMime)) {
    return { supported: false, reason: "invalid-image-container" };
  }
  if (attachment.detectedMime === "application/pdf" && (attachment.bytes.length < 5 || new TextDecoder("latin1").decode(attachment.bytes.slice(0, 5)) !== "%PDF-")) {
    return { supported: false, reason: "invalid-pdf-container" };
  }
  if ((attachment.detectedMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    || attachment.detectedMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    && !await isSafeOfficeContainer(attachment.bytes, attachment.detectedMime, limits)) {
    return { supported: false, reason: "invalid-office-container" };
  }
  if (/\.(?:zip|rar|7z|exe|msi|dmg|pkg|js|mjs|ts|sh|bat|cmd|docm|xlsm|pptm|doc|xls)$/iu.test(attachment.filename)) {
    return { supported: false, reason: "active-or-legacy-content" };
  }
  return { supported: true };
}

function decodeRawBody(raw: Uint8Array | undefined): string {
  if (!raw) return "";
  const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
  const separator = text.search(/\r?\n\r?\n/u);
  return separator >= 0 ? text.slice(separator + (text[separator] === "\r" ? 4 : 2)) : text;
}

function parseHeaders(value: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let current: string | undefined;
  for (const line of value.split(/\r?\n/u)) {
    if (/^[ \t]/u.test(line) && current) {
      headers[current] = `${headers[current] ?? ""} ${line.trim()}`.trim();
      continue;
    }
    const match = /^([^:\s]+):\s*(.*)$/u.exec(line);
    if (!match) continue;
    current = match[1]?.toLowerCase();
    if (current) headers[current] = match[2]?.trim() ?? "";
  }
  return headers;
}

function decodeTransferEncoding(value: string, encoding: string | undefined, maxBytes: number): Uint8Array {
  if (encoding === "base64") return Uint8Array.from(Buffer.from(value.replace(/\s+/gu, ""), "base64").subarray(0, maxBytes + 1));
  if (encoding === "quoted-printable") {
    const decoded = value.replace(/=\r?\n/gu, "").replace(/=([0-9a-f]{2})/giu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    return Uint8Array.from(Buffer.from(decoded, "binary").subarray(0, maxBytes + 1));
  }
  return Uint8Array.from(Buffer.from(value, "utf8").subarray(0, maxBytes + 1));
}

function normalizeMessageId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/^<|>$/gu, "").slice(0, 998) : undefined;
}

function sanitizeFilename(filename: string): string {
  const normalized = filename.replace(/[\\/\0]/gu, "_").replace(/[\r\n]/gu, " ").trim();
  return (normalized || "attachment").slice(0, 255);
}

function detectMime(bytes: Uint8Array, filename: string, declaredMime: string | undefined): string | undefined {
  if (bytes.length >= 8 && bytes.slice(0, 8).every((value, index) => value === [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index])) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && new TextDecoder().decode(bytes.slice(0, 4)) === "%PDF") return "application/pdf";
  const byExtension = EXTENSION_MIME[filename.slice(filename.lastIndexOf(".")).toLowerCase()];
  if (declaredMime && SUPPORTED_MIME.has(declaredMime) && (!byExtension || byExtension === declaredMime)) return declaredMime;
  return byExtension;
}

function hasImageSignature(bytes: Uint8Array, mime: string): boolean {
  if (mime === "image/png") return bytes.length >= 8 && bytes.slice(0, 8).every((value, index) => value === [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index]);
  if (mime === "image/jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === "image/gif") return bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(new TextDecoder("latin1").decode(bytes.slice(0, 6)));
  if (mime === "image/webp") return bytes.length >= 12 && new TextDecoder("latin1").decode(bytes.slice(0, 4)) === "RIFF" && new TextDecoder("latin1").decode(bytes.slice(8, 12)) === "WEBP";
  return false;
}

function isArchiveSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) && (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08);
}

function decodeTextEvidence(bytes: Uint8Array, maxBytes: number): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, maxBytes)).replace(/\0/gu, "");
}

async function decodePdfEvidence(bytes: Uint8Array, limits: EmailAttachmentLimits): Promise<string | undefined> {
  if (bytes.length < 5 || new TextDecoder("latin1").decode(bytes.slice(0, 5)) !== "%PDF-") return undefined;
  let loadingTask: ReturnType<typeof getDocument> | undefined;
  try {
    loadingTask = getDocument({
      data: Uint8Array.from(bytes),
      stopAtErrors: true,
      ...SAFE_PDF_DOCUMENT_OPTIONS,
      verbosity: VerbosityLevel.ERRORS,
    } as unknown as Parameters<typeof getDocument>[0]);
    const document = await loadingTask.promise;
    if (document.numPages > limits.maxPdfPages) return undefined;
    const chunks: string[] = [];
    let total = 0;
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      // Rebuild line structure from the layout: a vertical position change or
      // an explicit end-of-line marker starts a new line instead of letting
      // the whole page collapse into one.
      const lines: string[] = [];
      let line = "";
      let lastY: number | undefined;
      for (const item of content.items) {
        if (!("str" in item) || typeof item.str !== "string") continue;
        const y = Array.isArray(item.transform) ? Number(item.transform[5]) : undefined;
        if (line && lastY !== undefined && y !== undefined && Math.abs(y - lastY) > 1) {
          lines.push(line.trim());
          line = "";
        }
        line = line ? `${line} ${item.str}` : item.str;
        if (item.hasEOL) {
          lines.push(line.trim());
          line = "";
          lastY = undefined;
        } else if (y !== undefined) {
          lastY = y;
        }
      }
      if (line.trim()) lines.push(line.trim());
      const text = lines.filter(Boolean).join("\n");
      if (!text) continue;
      total += Buffer.byteLength(text, "utf8");
      if (total > limits.maxDecodedTextBytes) return undefined;
      chunks.push(text);
    }
    return chunks.join("\n").slice(0, limits.maxDecodedTextBytes) || undefined;
  } catch {
    return undefined;
  } finally {
    await loadingTask?.destroy().catch(() => undefined);
  }
}

async function isSafeOfficeContainer(
  bytes: Uint8Array,
  mime: string,
  limits: EmailAttachmentLimits,
): Promise<boolean> {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return false;
  try {
    const directory = await unzipper.Open.buffer(Buffer.from(bytes));
    if (directory.files.length > 256) return false;
    let contentTypes = false;
    let primaryDocument = false;
    for (const entry of directory.files) {
      if (entry.path.length > 512 || entry.path.startsWith("/") || entry.path.split("/").includes("..") || entry.path.includes("\0")) return false;
      const metadata = entry as unknown as { flags?: number; uncompressedSize?: number; vars?: { flags?: number; uncompressedSize?: number } };
      if ((metadata.flags ?? metadata.vars?.flags ?? 0) & 0x1) return false;
      if (/(?:vbaProject|externalLink|externalConnections|macrosheet)/iu.test(entry.path)) return false;
      const size = metadata.uncompressedSize ?? metadata.vars?.uncompressedSize;
      if (size === undefined || !Number.isSafeInteger(size)) return false;
      if (entry.path === "[Content_Types].xml") contentTypes = true;
      if (mime.endsWith("wordprocessingml.document") && entry.path === "word/document.xml") {
        primaryDocument = size <= limits.maxDecodedTextBytes;
      }
      if (mime.endsWith("spreadsheetml.sheet") && entry.path === "xl/workbook.xml") {
        primaryDocument = size <= limits.maxDecodedTextBytes;
      }
    }
    return contentTypes && primaryDocument;
  } catch {
    return false;
  }
}

export async function decodeOfficeEvidence(bytes: Uint8Array, mime: string, limits: EmailAttachmentLimits): Promise<string | undefined> {
  if (!await isSafeOfficeContainer(bytes, mime, limits)) return undefined;
  const directory = await unzipper.Open.buffer(Buffer.from(bytes));
  if (directory.files.length > 256) return undefined;
  let total = 0;
  const chunks: string[] = [];
  const worksheetXmls: string[] = [];
  let sharedStringsXml: string | undefined;
  let stylesXml: string | undefined;
  let workbookXml: string | undefined;
  for (const entry of directory.files) {
    if (entry.path.length > 512 || entry.path.startsWith("/") || entry.path.split("/").includes("..") || entry.path.includes("\0")) return undefined;
    const entryMetadata = entry as unknown as {
      flags?: number;
      uncompressedSize?: number;
      vars?: { flags?: number; uncompressedSize?: number };
    };
    if ((entryMetadata.flags ?? entryMetadata.vars?.flags ?? 0) & 0x1) return undefined;
    if (entry.type !== "File" || /(?:vbaProject|externalLink|externalConnections|macrosheet)/iu.test(entry.path)) return undefined;
    const size = entryMetadata.uncompressedSize ?? entryMetadata.vars?.uncompressedSize;
    if (size === undefined || !Number.isSafeInteger(size) || size > limits.maxDecodedTextBytes) return undefined;
    if (/\.rels$/iu.test(entry.path)) continue;
    const allowed = mime.endsWith("wordprocessingml.document")
      ? entry.path === "word/document.xml"
      : entry.path === "xl/sharedStrings.xml"
        || entry.path === "xl/styles.xml"
        || entry.path === "xl/workbook.xml"
        || /^xl\/worksheets\/[^/]+\.xml$/u.test(entry.path);
    if (!allowed) continue;
    if (total + size > limits.maxDecodedTextBytes) return undefined;
    total += size;
    const xml = await entry.buffer();
    if (xml.byteLength > size) return undefined;
    const xmlText = xml.toString("utf8");
    if (mime.endsWith("spreadsheetml.sheet") && (xmlText.match(/<\s*c(?:\s|>)/giu)?.length ?? 0) > limits.maxSpreadsheetCells) return undefined;
    if (mime.endsWith("wordprocessingml.document")) {
      chunks.push(wordXmlToMarkdown(xmlText) ?? stripInertOfficeXml(xmlText));
      continue;
    }
    if (entry.path === "xl/sharedStrings.xml") sharedStringsXml = xmlText;
    else if (entry.path === "xl/styles.xml") stylesXml = xmlText;
    else if (entry.path === "xl/workbook.xml") workbookXml = xmlText;
    else worksheetXmls.push(xmlText);
  }
  if (mime.endsWith("spreadsheetml.sheet")) {
    const sharedStrings = parseXlsxSharedStrings(sharedStringsXml ?? "");
    const dateStyles = parseXlsxDateStyles(stylesXml ?? "");
    const date1904 = /date1904\s*=\s*"(?:1|true)"/iu.test(workbookXml ?? "");
    for (const sheetXml of worksheetXmls) {
      // Formulas never surface: the structured path reads only cached cell
      // values, and the flat fallback strips <f> elements as before.
      chunks.push(worksheetToMarkdown(sheetXml, sharedStrings, dateStyles, date1904) ?? stripInertOfficeXml(sheetXml
        .replace(/<\s*f\b[^>]*>[\s\S]*?<\s*\/\s*f\s*>/giu, " ")
        .replace(/<\s*f\b[^>]*\/\s*>/giu, " ")));
    }
  }
  const text = chunks.filter(Boolean).join("\n").slice(0, limits.maxDecodedTextBytes);
  return text || undefined;
}

function parseXlsxSharedStrings(sharedStringsXml: string): string[] {
  return [...sharedStringsXml.matchAll(/<si(?:\s[^>]*)?>[\s\S]*?<\/si>/gu)].map(([itemXml]) => collectXlsxText(itemXml));
}

function collectXlsxText(cellXml: string): string {
  return [...cellXml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu)].map((match) => decodeWordEntities(match[1] ?? "")).join("");
}

interface XlsxDateStyle {
  kind: "date" | "time" | "datetime";
  seconds: boolean;
}

const XLSX_BUILTIN_DATE_FORMATS = new Map<number, XlsxDateStyle>([
  ...[14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58].map((id): [number, XlsxDateStyle] => [id, { kind: "date", seconds: false }]),
  ...[18, 19, 21, 45, 46, 47].map((id): [number, XlsxDateStyle] => [id, { kind: "time", seconds: true }]),
  ...[20, 32, 33, 34, 35].map((id): [number, XlsxDateStyle] => [id, { kind: "time", seconds: false }]),
  [22, { kind: "datetime", seconds: false }],
]);

function classifyXlsxFormatCode(formatCode: string): XlsxDateStyle | undefined {
  // Bracket sections, quoted literals, and escaped characters are display
  // text, not date tokens.
  const tokens = formatCode
    .replace(/\[[^\]]*\]/gu, "")
    .replace(/"[^"]*"/gu, "")
    .replace(/\\[\s\S]/gu, "")
    .toLowerCase();
  const hasDate = /[yd]/u.test(tokens);
  const hasTime = /[hs]/u.test(tokens);
  if (!hasDate && !hasTime) return undefined;
  return {
    kind: hasDate && hasTime ? "datetime" : hasDate ? "date" : "time",
    seconds: tokens.includes("s"),
  };
}

/** Map cellXfs style indexes to date/time render styles: builtin numFmtIds
 * plus custom formatCodes containing date tokens. */
function parseXlsxDateStyles(stylesXml: string): Map<number, XlsxDateStyle> {
  const customFormats = new Map<number, XlsxDateStyle>();
  for (const match of stylesXml.matchAll(/<numFmt\s([^>]*?)\/?>/gu)) {
    const attributes = match[1] ?? "";
    const id = Number(/numFmtId="(\d+)"/u.exec(attributes)?.[1]);
    const code = /formatCode="([^"]*)"/u.exec(attributes)?.[1];
    if (!Number.isInteger(id) || !code) continue;
    const style = classifyXlsxFormatCode(decodeWordEntities(code));
    if (style) customFormats.set(id, style);
  }
  const styles = new Map<number, XlsxDateStyle>();
  const cellXfs = /<cellXfs(?:\s[^>]*)?>([\s\S]*?)<\/cellXfs>/u.exec(stylesXml)?.[1] ?? "";
  [...cellXfs.matchAll(/<xf(?:\s([^>]*))?\/?>/gu)].forEach((match, index) => {
    const id = Number(/numFmtId="(\d+)"/u.exec(match[1] ?? "")?.[1]);
    const style = XLSX_BUILTIN_DATE_FORMATS.get(id) ?? customFormats.get(id);
    if (style) styles.set(index, style);
  });
  return styles;
}

function formatXlsxSerial(serial: number, style: XlsxDateStyle, date1904: boolean): string | undefined {
  const days = date1904 ? serial + 1_462 : serial;
  if (days < -700_000 || days > 3_000_000) return undefined;
  const date = new Date(Math.round((days - 25_569) * 86_400_000));
  if (Number.isNaN(date.getTime())) return undefined;
  const iso = date.toISOString();
  const day = iso.slice(0, 10);
  const time = style.seconds ? iso.slice(11, 19) : iso.slice(11, 16);
  return style.kind === "date" ? day : style.kind === "time" ? time : `${day} ${time}`;
}

/** Render one worksheet as a markdown pipe table using only cached cell
 * values (shared strings, inline strings, and <v> results). Cell references
 * keep column alignment across gaps; date-styled serials render as ISO
 * dates/times. */
function worksheetToMarkdown(
  sheetXml: string,
  sharedStrings: readonly string[],
  dateStyles: ReadonlyMap<number, XlsxDateStyle>,
  date1904: boolean,
): string | undefined {
  const rows: Array<Map<number, string>> = [];
  let width = 0;
  for (const [rowXml] of sheetXml.matchAll(/<row(?:\s[^>]*)?>[\s\S]*?<\/row>/gu)) {
    const cells = new Map<number, string>();
    let nextColumn = 0;
    for (const match of rowXml.matchAll(/<c(?:\s([^>]*))?(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const attributes = match[1] ?? "";
      const body = match[2] ?? "";
      const letters = /(?:^|\s)r="([A-Z]+)\d+"/u.exec(attributes)?.[1];
      const column = letters
        ? [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1
        : nextColumn;
      nextColumn = column + 1;
      const type = /(?:^|\s)t="([^"]*)"/u.exec(attributes)?.[1];
      const cached = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/u.exec(body)?.[1] ?? "";
      let value = type === "inlineStr"
        ? collectXlsxText(body)
        : type === "s"
          ? sharedStrings[Number(decodeWordEntities(cached).trim())] ?? ""
          : decodeWordEntities(cached);
      if (type === undefined || type === "n") {
        const style = dateStyles.get(Number(/(?:^|\s)s="(\d+)"/u.exec(attributes)?.[1]));
        const serial = Number(value.trim());
        if (style && value.trim() && Number.isFinite(serial))
          value = formatXlsxSerial(serial, style, date1904) ?? value;
      }
      cells.set(column, value.replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim());
      width = Math.max(width, column + 1);
    }
    rows.push(cells);
  }
  if (!rows.length || !width) return undefined;
  const lines: string[] = [];
  rows.forEach((cells, rowIndex) => {
    const columns = Array.from({ length: width }, (_value, column) => cells.get(column) ?? "");
    lines.push(`| ${columns.join(" | ")} |`);
    if (rowIndex === 0) lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
  });
  return lines.join("\n");
}

function stripInertOfficeXml(xmlText: string): string {
  return xmlText.replace(/<[^>]+>/gu, " ").replace(/&(?:amp|lt|gt|quot|apos);/gu, " ").replace(/[\s\u0000]+/gu, " ").trim();
}

/** Best-effort WordprocessingML → markdown. Preserves paragraph breaks,
 * heading levels, list bullets, bold/italic/underline runs, and simple pipe
 * tables. The XML has already passed the safe-container gates; entities are
 * decoded only after every tag is consumed, so decoded text cannot
 * reintroduce markup into this parse. */
function wordXmlToMarkdown(xmlText: string): string | undefined {
  const blocks: Array<{ kind: "list" | "block"; text: string }> = [];
  const blockPattern = /<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/gu;
  for (const [blockXml] of xmlText.matchAll(blockPattern)) {
    if (blockXml.startsWith("<w:tbl>")) {
      const rows: string[] = [];
      for (const [rowXml] of blockXml.matchAll(/<w:tr(?:\s[^>]*)?>[\s\S]*?<\/w:tr>/gu)) {
        const cells = [...rowXml.matchAll(/<w:tc(?:\s[^>]*)?>[\s\S]*?<\/w:tc>/gu)].map(([cellXml]) =>
          [...cellXml.matchAll(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/gu)]
            .map(([paragraphXml]) => wordRunsToText(paragraphXml).trim())
            .filter(Boolean)
            .join(" ")
            .replace(/\|/gu, "\\|")
            .replace(/\s+/gu, " "));
        if (!cells.some((cell) => cell.trim())) continue;
        rows.push(`| ${cells.join(" | ")} |`);
        if (rows.length === 1) rows.push(`| ${cells.map(() => "---").join(" | ")} |`);
      }
      if (rows.length) blocks.push({ kind: "block", text: rows.join("\n") });
      continue;
    }
    const propertiesXml = /<w:pPr>[\s\S]*?<\/w:pPr>/u.exec(blockXml)?.[0] ?? "";
    const style = /<w:pStyle\s[^>]*?w:val="([^"]*)"/u.exec(propertiesXml)?.[1] ?? "";
    const text = wordRunsToText(blockXml).replace(/^[ \t]+|[ \t]+$/gu, "");
    if (!text) continue;
    const headingDepth = /^Heading([1-9])$/u.exec(style)?.[1];
    const headingLevel = style === "Title" ? 1 : headingDepth ? Math.min(Number(headingDepth) + 1, 6) : 0;
    if (headingLevel) blocks.push({ kind: "block", text: `${"#".repeat(headingLevel)} ${text}` });
    else if (/^List/u.test(style) || propertiesXml.includes("<w:numPr>")) blocks.push({ kind: "list", text: `- ${text}` });
    else blocks.push({ kind: "block", text });
  }
  if (!blocks.length) return undefined;
  return blocks
    .map((block, index) => (index === 0 ? "" : block.kind === "list" && blocks[index - 1]?.kind === "list" ? "\n" : "\n\n") + block.text)
    .join("");
}

function wordRunsToText(paragraphXml: string): string {
  const runs: Array<{ bold: boolean; italic: boolean; underline: boolean; text: string }> = [];
  for (const [runXml] of paragraphXml.matchAll(/<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/gu)) {
    const properties = /<w:rPr>[\s\S]*?<\/w:rPr>/u.exec(runXml)?.[0] ?? "";
    let text = "";
    for (const [piece] of runXml.matchAll(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>|<w:(?:br|cr)(?:\s[^>]*)?\/>|<w:tab(?:\s[^>]*)?\/>/gu)) {
      if (piece.startsWith("<w:br") || piece.startsWith("<w:cr")) text += "\n";
      else if (piece.startsWith("<w:tab")) text += "\t";
      else text += decodeWordEntities(piece.replace(/^<w:t(?:\s[^>]*)?>/u, "").replace(/<\/w:t>$/u, ""));
    }
    if (!text) continue;
    const run = {
      bold: hasRunFlag(properties, "b"),
      italic: hasRunFlag(properties, "i"),
      underline: hasRunFlag(properties, "u"),
      text,
    };
    const previous = runs.at(-1);
    if (previous && previous.bold === run.bold && previous.italic === run.italic && previous.underline === run.underline) previous.text += run.text;
    else runs.push(run);
  }
  return runs.map((run) => {
    let wrapped = run.text;
    if (run.italic) wrapped = wrapRunText(wrapped, "*", "*");
    if (run.bold) wrapped = wrapRunText(wrapped, "**", "**");
    if (run.underline) wrapped = wrapRunText(wrapped, "<u>", "</u>");
    return wrapped;
  }).join("").replace(/\u0000/gu, "");
}

function hasRunFlag(runProperties: string, name: string): boolean {
  const flag = new RegExp(`<w:${name}(?:\\s([^>]*?))?/>`, "u").exec(runProperties);
  return Boolean(flag) && !/w:val="(?:false|none|0)"/u.test(flag?.[1] ?? "");
}

function wrapRunText(value: string, before: string, after: string): string {
  const parts = /^(\s*)([\s\S]*?)(\s*)$/u.exec(value);
  return parts?.[2] ? `${parts[1]}${before}${parts[2]}${after}${parts[3]}` : value;
}

function decodeWordEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]{1,6});/giu, (_match, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/gu, (_match, decimal: string) => safeCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&(amp|lt|gt|quot|apos);/gu, (_match, name: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[name] ?? " ");
}

function safeCodePoint(value: number): string {
  return Number.isInteger(value) && value >= 0x20 && value !== 0x7f && value <= 0x10_ffff && (value < 0xd800 || value > 0xdfff)
    ? String.fromCodePoint(value)
    : " ";
}
