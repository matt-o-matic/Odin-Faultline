import type { ClamavScanResult } from "./email-intake/clamav.js";

/** Largest single file an operator may attach to an incident. */
export const OPERATOR_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

export type OperatorAttachmentMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "application/pdf";

/**
 * The type comes only from the file's leading bytes. A declared MIME type or
 * filename extension never widens what is accepted.
 */
export function detectAttachmentMediaType(
  bytes: Uint8Array,
): OperatorAttachmentMediaType | undefined {
  const ascii = (start: number, end: number) =>
    Buffer.from(bytes.subarray(start, end)).toString("latin1");
  if (bytes.length >= 8
    && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      .every((value, index) => bytes[index] === value)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 5 && ascii(0, 5) === "%PDF-") return "application/pdf";
  return undefined;
}

/**
 * Filenames are display metadata only. Path separators and control characters
 * are refused rather than rewritten so a caller never believes a path was used.
 */
export function operatorAttachmentFilename(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 240) return undefined;
  if (/[\\/\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  if (trimmed === "." || trimmed === "..") return undefined;
  return trimmed;
}

/** Strict, canonical base64 so the stored bytes are exactly what was sent. */
export function decodeCanonicalBase64(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || !value.length) return undefined;
  if (value.length > Math.ceil(OPERATOR_ATTACHMENT_MAX_BYTES / 3) * 4 + 4 * 1024) {
    return undefined;
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : undefined;
}

export interface AttachmentScanner {
  scan(bytes: Uint8Array): Promise<ClamavScanResult>;
  readiness(): Promise<ClamavScanResult>;
}

export type AttachmentScanOutcome =
  | { state: "clean" }
  | { state: "infected"; signature: string }
  | { state: "unavailable"; reason: string };

/**
 * Fail-closed scanning for portal uploads. Readiness (daemon reachable and
 * signatures fresh) is rechecked at most every five minutes, as the email
 * intake worker does; any non-clean answer blocks the upload.
 */
export class OperatorAttachmentScanGate {
  private readyAt = 0;

  constructor(private readonly scanner: AttachmentScanner | undefined) {}

  async scan(bytes: Uint8Array): Promise<AttachmentScanOutcome> {
    if (!this.scanner) return { state: "unavailable", reason: "clamav-not-configured" };
    if (Date.now() - this.readyAt > 5 * 60_000) {
      const readiness = await this.scanner.readiness().catch(() => undefined);
      if (readiness?.state !== "clean") {
        this.readyAt = 0;
        return {
          state: "unavailable",
          reason: readiness?.state === "failed" ? readiness.reason : "clamav-not-ready",
        };
      }
      this.readyAt = Date.now();
    }
    const result = await this.scanner.scan(bytes).catch(() => undefined);
    if (result?.state === "clean") return { state: "clean" };
    if (result?.state === "infected") return { state: "infected", signature: result.signature };
    // A daemon failure may mean signatures went stale; recheck next time.
    this.readyAt = 0;
    return { state: "unavailable", reason: result?.reason ?? "scan-failed" };
  }
}
