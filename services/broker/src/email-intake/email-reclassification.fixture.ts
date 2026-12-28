import { EmailIntakeRecordSchema, IncidentSchema, type EmailIssueCandidate } from "@faultline/contracts";
import { projectEmailIncidents } from "./email-incidents.js";

// Reclassification replaces the issue list while the original incident still
// points at the superseded issue. Both incidents belong to the same message.
export function reclassifiedEmail() {
  const at = "2026-08-10T00:00:00.000Z";
  const message = {
    id: "email_intake_one",
    organizationId: "org_test",
    accountId: "email_account_one" as const,
    receiptId: "email_receipt_one",
    conversationId: "email_conversation_one",
    sender: "sender@example.com",
    subject: "File import fails",
  };
  const previous: EmailIssueCandidate = {
    id: "email_issue_old",
    title: "Import failed",
    summary: "Unable to import a file.",
    category: "bug-backend",
    targetId: "acme/app",
    confidence: 0.95,
    rationale: "The import request failed.",
    sourceSpans: [{ start: 0, end: 10 }],
    attachments: [],
  };
  const current: EmailIssueCandidate = {
    ...previous,
    id: "email_issue_new",
    title: "CSV import fails",
    summary: "The CSV import returns HTTP 500.",
    attachments: [{
      attachmentId: "email_attachment_sample",
      relevance: "incident-evidence",
      selectedByDefault: true,
    }],
  };
  const project = (issue: EmailIssueCandidate) => IncidentSchema.parse(projectEmailIncidents({
    intake: message, receipt: { id: message.receiptId }, issue,
    repositorySlug: issue.targetId, occurredAt: at,
  }));
  const original = project(previous);
  const reclassified = project(current);
  reclassified.duplicateOfIncidentId = original.id;
  const intake = EmailIntakeRecordSchema.parse({
    ...message,
    recipients: ["support@example.com"],
    recipientRole: "to",
    normalizedBody: current.summary,
    authoredContribution: current.summary,
    disposition: "actionable",
    status: "classified",
    issues: [current],
    issueIds: [current.id],
    incidentIds: [original.id, reclassified.id],
    issueIncidentIds: { [previous.id]: [original.id], [current.id]: [reclassified.id] },
    attachmentIds: ["email_attachment_sample"],
    createdAt: at,
    updatedAt: at,
    processingAttempts: 1,
  });
  return { intake, original, reclassified };
}
