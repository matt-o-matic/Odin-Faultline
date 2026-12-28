import { createHash } from "node:crypto";
import { z } from "zod";

export const OdinSourceInput = z
  .object({
    label: z.string().trim().min(1).max(120),
    odinTenantId: z.string().uuid(),
    odinProjectId: z.string().uuid(),
    repositorySlug: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    reporterOrigin: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        const local =
          process.env.NODE_ENV !== "production" &&
          url.protocol === "http:" &&
          ["127.0.0.1", "localhost"].includes(url.hostname);
        return (url.protocol === "https:" || local) && url.origin === value;
      }, "Enter an HTTPS origin without a trailing slash."),
    enabled: z.boolean(),
  })
  .strict();
export const OdinSourceRecord = OdinSourceInput.extend({
  id: z.string(),
  organizationId: z.string(),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  updatedAt: z.string(),
});
export type OdinSource = z.infer<typeof OdinSourceRecord>;
export const OdinReceiptRecord = z.object({
  id: z.string(),
  organizationId: z.string(),
  sourceId: z.string(),
  reportId: z.string(),
  incidentId: z.string(),
  updatedAt: z.string(),
  artifactId: z.string(),
});
export type OdinReceipt = z.infer<typeof OdinReceiptRecord>;
// An unpaired UTF-16 surrogate, which encodeURIComponent cannot encode.
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;
// Bug Reporter accepts up to 20 files under 25 MiB in all with one report or reopening.
export const ODIN_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// Files a reporter attached. Bug Reporter verified their types; the Hub only stores them.
export const OdinAttachments = z
  .array(z.object({
    filename: z.string().min(1).max(240).refine((value) => !new RegExp(LONE_SURROGATE.source, "u").test(value)),
    mediaType: z.string().min(1).max(120),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    data: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }).refine((file) => {
    // Reject at ingestion what the download route would later refuse.
    const bytes = Buffer.from(file.data, "base64");
    // The decoder tolerates malformed input, so require canonical padded base64.
    return bytes.toString("base64") === file.data
      && bytes.byteLength === file.size && createHash("sha256").update(bytes).digest("hex") === file.sha256;
  }))
  .max(20)
  .refine((files) => files.reduce((total, file) => total + file.size, 0) < ODIN_ATTACHMENT_BYTES);
export const OdinReportInput = z
  .object({
    odinTenantId: z.string().uuid(),
    odinProjectId: z.string().uuid(),
    reportId: z.string().regex(/^[\w-]{1,160}$/),
    description: z.string().min(1).max(20_000),
    reportUrl: z.string().url().max(2_000),
    capturedAt: z.string().datetime({ offset: true }),
    priority: z.enum(["Low", "Normal", "High", "Urgent"]),
    evidence: z.record(z.string(), z.unknown())
      .refine((evidence) => evidence.attachments === undefined || OdinAttachments.safeParse(evidence.attachments).success),
  })
  .strict();
export type OdinReport = z.infer<typeof OdinReportInput>;
// A reopened report's refined reproduction steps and any files added with them.
export const OdinReopeningInput = z
  .object({
    reopeningId: z.string().regex(/^[\w-]{1,160}$/),
    reason: z.string().trim().min(1).max(10_000),
    reopenedAt: z.string().datetime({ offset: true }),
    reopenedBy: z.string().trim().min(1).max(240).optional(),
    evidence: z.object({ attachments: OdinAttachments.optional() }).strict(),
  })
  .strict();
export type OdinReopeningRequest = z.infer<typeof OdinReopeningInput>;
export function normalizeOdinData(candidate: Record<string, unknown>) {
  return {
    odinSources: z.array(OdinSourceRecord).parse(candidate.odinSources ?? []),
    odinReceipts: z
      .array(OdinReceiptRecord)
      .parse(candidate.odinReceipts ?? []),
  };
}

export const ODIN_STATE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS faultline_odin_sources (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
CREATE TABLE IF NOT EXISTS faultline_odin_receipts (organization_id text NOT NULL, id text NOT NULL, document jsonb NOT NULL, updated_at timestamptz NOT NULL, PRIMARY KEY (organization_id, id));
`;
