import { DEFAULT_ORGANIZATION_ID } from "@faultline/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  EMAIL_FILTER_DRY_RUN_MAX_INTAKES,
  recentEmailIntakesForDryRun,
} from "./email-intake/email-filter-dry-run.js";
import {
  decodeCanonicalBase64,
  detectAttachmentMediaType,
  operatorAttachmentFilename,
  OperatorAttachmentScanGate,
} from "./operator-attachments.js";
import type { BrokerStore } from "./store.js";

describe("operator attachment checks", () => {
  it("detects only image and PDF signatures", () => {
    const bytes = (...values: Array<number | string>) => Buffer.concat(values.map((value) =>
      typeof value === "string" ? Buffer.from(value, "latin1") : Buffer.from([value])));
    expect(detectAttachmentMediaType(bytes(0x89, "PNG\r\n", 0x1a, "\n", "rest"))).toBe("image/png");
    expect(detectAttachmentMediaType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(detectAttachmentMediaType(bytes("GIF89a", 0))).toBe("image/gif");
    expect(detectAttachmentMediaType(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "))).toBe("image/webp");
    expect(detectAttachmentMediaType(bytes("%PDF-1.4\n"))).toBe("application/pdf");
    for (const other of ["<svg xmlns=", "MZ\u0090", "PK\u0003\u0004", "%PDF", "plain text"]) {
      expect(detectAttachmentMediaType(Buffer.from(other, "latin1")), other).toBeUndefined();
    }
  });

  it("refuses path-like names and non-canonical base64", () => {
    expect(operatorAttachmentFilename(" screen shot.png ")).toBe("screen shot.png");
    for (const name of ["a/b.png", "a\\b.png", "..", "tab\there.png", "", 7]) {
      expect(operatorAttachmentFilename(name)).toBeUndefined();
    }
    expect(decodeCanonicalBase64("aGVsbG8=")?.toString()).toBe("hello");
    expect(decodeCanonicalBase64("aGVsbG8")).toBeUndefined();
    expect(decodeCanonicalBase64("aGVs bG8=")).toBeUndefined();
  });

  it("fails closed and rechecks readiness after a scanner failure", async () => {
    const scanner = {
      readiness: vi.fn(async () => ({ state: "clean" as const })),
      scan: vi.fn()
        .mockResolvedValueOnce({ state: "clean" })
        .mockResolvedValueOnce({ state: "failed", reason: "timeout" })
        .mockRejectedValueOnce(new Error("socket"))
        .mockResolvedValueOnce({ state: "infected", signature: "Eicar" }),
    };
    const gate = new OperatorAttachmentScanGate(scanner);
    expect(await gate.scan(Buffer.from("a"))).toEqual({ state: "clean" });
    expect(await gate.scan(Buffer.from("a"))).toEqual({ state: "unavailable", reason: "timeout" });
    expect(await gate.scan(Buffer.from("a"))).toMatchObject({ state: "unavailable" });
    expect(await gate.scan(Buffer.from("a"))).toEqual({ state: "infected", signature: "Eicar" });
    expect(scanner.readiness).toHaveBeenCalledTimes(3);
    expect(await new OperatorAttachmentScanGate(undefined).scan(Buffer.from("a")))
      .toEqual({ state: "unavailable", reason: "clamav-not-configured" });
  });

  it("caps the dry-run window at the newest 500 intakes and reports truncation", async () => {
    const now = Date.now();
    const documents = Array.from({ length: EMAIL_FILTER_DRY_RUN_MAX_INTAKES + 1 }, (_, index) => {
      const at = new Date(now - index * 60_000).toISOString();
      return {
        id: `email_intake_${index}`,
        organizationId: DEFAULT_ORGANIZATION_ID,
        receiptId: `email_receipt_${index}`,
        accountId: "email_account_support",
        sender: "a@example.com",
        recipients: [],
        recipientRole: "to",
        subject: "s",
        normalizedBody: "b",
        authoredContribution: "b",
        disposition: "actionable",
        status: "unmatched",
        issueIds: [],
        incidentIds: [],
        attachmentIds: [],
        receivedAt: at,
        createdAt: at,
        updatedAt: at,
      };
    });
    const listEmailIntakeDocuments = vi.fn(async () => documents);
    const store = { backend: { listEmailIntakeDocuments } } as unknown as Pick<BrokerStore, "backend">;
    const recent = await recentEmailIntakesForDryRun(
      store,
      DEFAULT_ORGANIZATION_ID,
      new Date(now - 7 * 86_400_000).toISOString(),
    );
    expect(listEmailIntakeDocuments).toHaveBeenCalledWith(DEFAULT_ORGANIZATION_ID, 501, false);
    expect(recent.intakes).toHaveLength(500);
    expect(recent.intakes[0]!.id).toBe("email_intake_0");
    expect(recent.truncated).toBe(true);
  });
});
