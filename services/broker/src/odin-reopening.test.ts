import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { Incident, InvestigationJob, OdinReopening } from "@faultline/contracts";
import { prioritizedOdinEvidence, reopenedReportMessage } from "./odin-reopening.js";
import { incidentForInvestigation } from "./store-work-helpers.js";

const reopening = (id: string, reason: string, attachmentCount = 0): OdinReopening => ({
  id, reportId: "report-one", artifactId: `art_${id}`, reason,
  reopenedAt: "2026-10-01T12:00:00.000Z", receivedAt: "2026-10-01T12:00:01.000Z", reopenedBy: "Tess", attachmentCount,
});
const image = (label: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(label)]);
const attachment = (bytes: Buffer, filename: string, mediaType: string) => ({
  filename, mediaType, size: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"), data: bytes.toString("base64"),
});

it("leads the investigation text with the newest reopening and keeps the bound", () => {
  const message = reopenedReportMessage("Checkout fails.", [reopening("one", "First retest."), reopening("two", "Second retest.", 2)]);
  expect(message.indexOf("Second retest.")).toBeLessThan(message.indexOf("First retest."));
  expect(message.indexOf("First retest.")).toBeLessThan(message.indexOf("Original report:\nCheckout fails."));
  expect(message).toContain("Reopening 2 (newest), 2026-10-01T12:00:00.000Z by Tess, 2 attached files:");
  const long = reopenedReportMessage("x".repeat(20_000), [reopening("one", "y".repeat(10_000)), reopening("two", "z".repeat(10_000))]);
  expect(long.length).toBeLessThanOrEqual(20_000);
  expect(long).toContain("z".repeat(10_000));
  expect(long).toContain("[Truncated. The complete text is in the Bug Reporter evidence.]");
  expect(reopenedReportMessage("ok", [reopening("one", "\u{1F600}".repeat(10_000))])).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
});

it("projects reopenings only into Bug Reporter investigations", () => {
  const incident = { error: { message: "Checkout fails.", attributes: { ingestion: "odin" } },
    odinReopenings: [reopening("one", "Fails on retry.")] } as unknown as Incident;
  const job = {} as InvestigationJob;
  expect(incidentForInvestigation(incident, job).error.message).toMatch(/^The reporter reopened this bug/u);
  expect(incident.error.message).toBe("Checkout fails.");
  const other = { ...incident, error: { ...incident.error, attributes: {} } } as Incident;
  expect(incidentForInvestigation(other, job).error.message).toBe("Checkout fails.");
});

it("orders reopening images newest first, ahead of the original screenshots, within the Developer bounds", () => {
  const original = { reportId: "report-one", description: "Checkout fails.", evidence: {
    screenshot: image("annotated").toString("base64"), original: image("capture").toString("base64"),
    screenshots: [image("extra").toString("base64")], logs: ["large logs stay in the original bundle"],
  } };
  const older = { evidence: { attachments: [attachment(image("older"), "older.png", "image/png")] } };
  const newer = { evidence: { attachments: [
    attachment(Buffer.from("%PDF-1.4\n%%EOF\n"), "steps.pdf", "application/pdf"),
    attachment(Buffer.from("BM not shown to models"), "screen.bmp", "image/bmp"),
    attachment(image("newer"), "newer.png", "image/png"),
    attachment(image("annotated"), "same-as-original.png", "image/png"),
  ] } };
  const composed = JSON.parse(prioritizedOdinEvidence(original, [newer, older]).toString("utf8"));
  const decoded = [composed.evidence.screenshot, ...composed.evidence.screenshots]
    .map((value: string) => Buffer.from(value, "base64").subarray(8).toString());
  expect(composed.reportId).toBe("report-one");
  expect(decoded).toEqual(["newer", "annotated", "older", "extra"]);
  const many = { evidence: { attachments: Array.from({ length: 12 }, (_, index) => attachment(image(`n${index}`), `${index}.png`, "image/png")) } };
  const capped = JSON.parse(prioritizedOdinEvidence(original, [many]).toString("utf8"));
  expect(capped.evidence.screenshots).toHaveLength(7);
  expect(Buffer.from(capped.evidence.screenshot, "base64").subarray(8).toString()).toBe("n0");
  expect(JSON.parse(prioritizedOdinEvidence({ reportId: "r" }, []).toString("utf8")).evidence).toEqual({});
});

it("keeps the original report's logs, annotations, and metadata for a reopened report's investigation", () => {
  const original = { reportId: "report-one", evidence: {
    screenshot: image("annotated").toString("base64"),
    logs: [{ level: "error", message: "Dashboard total is 0" }], annotations: [{ note: "should be 42" }],
    metadata: { url: "https://app.example/dashboard" }, environment: { browser: "Safari 18" },
    attachments: [attachment(image("file"), "dashboard.png", "image/png")],
  } };
  const composed = JSON.parse(prioritizedOdinEvidence(original, []).toString("utf8"));
  expect(composed.evidence).toMatchObject({
    logs: original.evidence.logs, annotations: original.evidence.annotations,
    metadata: original.evidence.metadata, environment: original.evidence.environment,
  });
  expect(composed.evidence).not.toHaveProperty("attachments");
});
