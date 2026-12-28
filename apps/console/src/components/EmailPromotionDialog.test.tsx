import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EMAIL_UNTRUSTED_EVIDENCE_WARNING,
  EmailPromotionAttachments,
  buildCombinedIssuesPrompt,
  buildEmailPromotionPrompt,
  defaultEmailPromotionAttachmentIds,
} from "./EmailPromotionDialog.js";

const metadata = {
  intakeId: "email_intake_one",
  issueId: "email_issue_one",
  accountId: "email_account_one",
  receiptId: "email_receipt_one",
  sender: "customer@example.com",
  subject: "Login fails",
  category: "bug-backend",
  targetId: "acme/app",
  summary: "The login endpoint fails.",
  rationale: "Repeated failure.",
  attachmentIds: ["email_attachment_one", "email_attachment_two", "email_attachment_three"],
} as any;

const detail = {
  intake: {
    id: metadata.intakeId,
    issues: [{
      id: metadata.issueId,
      category: "bug-backend",
      title: "Login failure",
      summary: "The login endpoint fails.",
      sourceSpans: [{ start: 0, end: 5 }],
      attachments: [{ attachmentId: "email_attachment_one", relevance: "incident-evidence", selectedByDefault: true }],
    }, {
      id: "email_issue_two",
      category: "bug-frontend",
      title: "Export button hangs",
      summary: "The export button never finishes.",
      sourceSpans: [{ start: 6, end: 11 }],
      attachments: [],
    }],
    sender: metadata.sender,
    subject: metadata.subject,
    normalizedBody: "Login fails in the backend.",
  },
  attachments: [
    { id: "email_attachment_one", filename: "trace.pdf", scanState: "clean", artifactId: "artifact-one", relevance: "signature-or-boilerplate" },
    { id: "email_attachment_two", filename: "signature.txt", scanState: "clean", relevance: "signature-or-boilerplate" },
    { id: "email_attachment_three", filename: "malware.bin", scanState: "infected", reason: "malware-detected" },
  ],
} as any;

describe("EmailPromotionDialog evidence controls", () => {
  it("puts the immutable warning first and uses issue-specific defaults", () => {
    const prompt = buildEmailPromotionPrompt(detail, metadata);
    expect(prompt.startsWith(EMAIL_UNTRUSTED_EVIDENCE_WARNING)).toBe(true);
    expect(defaultEmailPromotionAttachmentIds(detail, metadata.issueId)).toEqual(["email_attachment_one"]);
  });

  it("adds one block per combined sibling issue and keeps the warning first", () => {
    const combined = [
      { incidentId: "inc_two", issueId: "email_issue_two", title: "Export button hangs" },
      { incidentId: "inc_gone", issueId: "email_issue_missing", title: "Superseded issue title" },
    ];
    const prompt = buildEmailPromotionPrompt(detail, metadata, combined);
    expect(prompt.startsWith(EMAIL_UNTRUSTED_EVIDENCE_WARNING)).toBe(true);
    expect(prompt).toContain("This run also covers 2 more issues from the same email.");
    expect(prompt).toContain("Combined issue 1 of 2 (incident inc_two):");
    expect(prompt).toContain("Category: bug-frontend");
    expect(prompt).toContain("Combined issue 2 of 2 (incident inc_gone):\nTitle: Superseded issue title");
    expect(prompt.indexOf("Combined issue 1")).toBeLessThan(prompt.indexOf("Normalized email body:"));
    expect(buildCombinedIssuesPrompt(detail, [])).toBe("");
    expect(buildEmailPromotionPrompt(detail, metadata)).not.toContain("also covers");
  });

  it("shows every attachment but enables only clean stored evidence", () => {
    const html = renderToStaticMarkup(
      <EmailPromotionAttachments detail={detail} issueId={metadata.issueId} selected={["email_attachment_one"]} onSelectedChange={() => undefined} />,
    );
    expect(html).toContain("trace.pdf");
    expect(html).toContain("signature.txt");
    expect(html).toContain("malware.bin");
    expect(html).toContain("signature-or-boilerplate");
    expect(html).toContain("unavailable");
    expect((html.match(/disabled=""/g) ?? []).length).toBe(2);
    expect(html).toContain("checked=\"\"");
  });
});
