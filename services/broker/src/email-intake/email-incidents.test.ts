import { reclassifiedEmail } from "./email-reclassification.fixture.js";
import { describe, expect, it } from "vitest";
import { EmailIntakeRecordSchema, type EmailIssueCandidate, type Incident } from "@faultline/contracts";
import {
  applyEmailSemanticDedupeToDocument,
  projectEmailIncidents,
  refreshEmailIncidentsFromClassification,
  selectEmailSemanticCandidates,
  validateClassifierForProjection,
} from "./email-incidents.js";
import type { BrokerData } from "../store-data.js";
import { computePriority } from "../store-data.js";

function issue(
  overrides: Partial<EmailIssueCandidate> = {},
): EmailIssueCandidate {
  return {
    id: "email_issue_one",
    category: "bug-backend",
    confidence: 0.95,
    rationale: "The API returns an error.",
    title: "API request fails",
    summary: "The API request returns an error.",
    targetId: "target_repo",
    sourceSpans: [{ start: 0, end: 10 }],
    attachments: [],
    ...overrides,
  };
}

function intake() {
  return {
    id: "email_intake_one",
    organizationId: "org_test",
    accountId: "email_account_one" as const,
    subject: "API failure",
    sender: "sender@example.com",
    receiptId: "email_receipt_one",
    conversationId: "email_conversation_one",
  };
}

describe("email incident projection and conversation lineage", () => {
  it("preserves email provenance and ranks bugs above feature/general mail", () => {
    const bug = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue(),
      repositorySlug: "acme/app",
      occurredAt: "2026-08-10T00:00:00.000Z",
    });
    const feature = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue({ id: "email_issue_two", category: "feature-request" }),
      repositorySlug: "acme/app",
      occurredAt: "2026-08-10T00:00:00.000Z",
    });
    expect(bug.origin).toBe("email");
    expect(bug.email?.intakeId).toBe("email_intake_one");
    expect(bug.priority?.computed).toBeGreaterThan(
      feature.priority?.computed ?? 0,
    );
    expect(computePriority(bug).computed).toBeGreaterThan(
      computePriority(feature).computed,
    );
  });

  it("stores only classifier-selected incident evidence", () => {
    const projected = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue({
        attachments: [
          {
            attachmentId: "email_attachment_requirements",
            relevance: "incident-evidence",
            selectedByDefault: true,
          },
          {
            attachmentId: "email_attachment_signature",
            relevance: "signature-or-boilerplate",
            selectedByDefault: false,
          },
        ],
      }),
      repositorySlug: "acme/app",
    });
    expect(projected.email?.attachmentIds).toEqual([
      "email_attachment_requirements",
    ]);
  });

  it("bounds semantic candidates to same-tenant email incidents and keeps likely duplicates reviewable", () => {
    const created = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue(),
      repositorySlug: "acme/app",
    });
    const sameRepo = projectEmailIncidents({
      intake: { ...intake(), id: "email_intake_two" },
      receipt: { id: "email_receipt_two" },
      issue: issue({ id: "email_issue_two" }),
      repositorySlug: "acme/app",
    });
    const otherRepo = projectEmailIncidents({
      intake: { ...intake(), id: "email_intake_three" },
      receipt: { id: "email_receipt_three" },
      issue: issue({ id: "email_issue_three" }),
      repositorySlug: "acme/other",
    });
    const differentTarget = projectEmailIncidents({
      intake: { ...intake(), id: "email_intake_four" },
      receipt: { id: "email_receipt_four" },
      issue: issue({ id: "email_issue_four", targetId: "other_target" }),
      repositorySlug: "acme/app",
    });
    const otherTenant = {
      ...sameRepo,
      id: "inc_other_tenant",
      organizationId: "org_other",
    } as Incident;
    expect(
      selectEmailSemanticCandidates(
        [created, sameRepo, differentTarget, otherRepo, otherTenant],
        created,
      ),
    ).toEqual([
      {
        id: sameRepo.id,
        repositorySlug: "acme/app",
        title: sameRepo.title,
        summary: sameRepo.email?.summary,
      },
    ]);
    const data = {
      incidents: [created, sameRepo],
      jobs: [],
    } as unknown as BrokerData;
    const applied = applyEmailSemanticDedupeToDocument(
      data,
      created,
      {
        verdict: "likely-duplicate",
        candidateIncidentId: sameRepo.id,
        rationale: "Same issue",
      },
      "2026-08-10T00:00:00.000Z",
    );
    expect(applied.linkedPrimaryId).toBe(sameRepo.id);
    expect(created.duplicateOfIncidentId).toBe(sameRepo.id);
  });

  it("reconciles evidence onto a same-email primary after semantic dedupe", () => {
    const primary = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue({ id: "email_issue_old", attachments: [] }),
      repositorySlug: "acme/app",
    });
    const refreshed = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue({
        id: "email_issue_refreshed",
        attachments: [{
          attachmentId: "email_attachment_requirements",
          relevance: "incident-evidence",
          selectedByDefault: true,
        }],
      }),
      repositorySlug: "acme/app",
    });
    const data = { incidents: [primary, refreshed], jobs: [] } as unknown as BrokerData;
    const applied = applyEmailSemanticDedupeToDocument(data, refreshed, {
      verdict: "likely-duplicate",
      candidateIncidentId: primary.id,
      rationale: "Same issue from a reclassification of the same email.",
    });
    expect(applied.linkedPrimaryId).toBe(primary.id);
    expect(primary.email?.issueId).toBe("email_issue_refreshed");
    expect(primary.email?.attachmentIds).toEqual(["email_attachment_requirements"]);
  });

  it("refreshes an incident stranded on a superseded issue after reclassification", () => {
    const { intake, original: stranded } = reclassifiedEmail();
    expect(intake.issueIds).not.toContain(stranded.email?.issueId);
    const currentIssue = intake.issues[0]!;

    const result = refreshEmailIncidentsFromClassification({ incidents: [stranded] }, intake, "2026-08-14T00:00:00.000Z");

    expect(result.refreshedIncidentIds).toEqual([stranded.id]);
    expect(stranded.email?.issueId).toBe(currentIssue.id);
    expect(stranded.title).toBe(currentIssue.title);
    expect(stranded.email?.summary).toBe(currentIssue.summary);
    expect(stranded.email?.category).toBe(currentIssue.category);
    expect(stranded.error.message).toBe(currentIssue.summary);
    expect(stranded.email?.attachmentIds).toEqual(["email_attachment_sample"]);
    expect(stranded.timeline[0]).toMatchObject({ label: "Email classification refreshed" });
    expect(result.issueIncidentIds[currentIssue.id]).toContain(stranded.id);

    // Idempotent: a second pass finds nothing stale and adds no timeline noise.
    const again = refreshEmailIncidentsFromClassification({ incidents: [stranded] }, intake, "2026-08-14T00:01:00.000Z");
    expect(again.refreshedIncidentIds).toEqual([]);
    expect(stranded.timeline.filter((entry) => entry.label === "Email classification refreshed")).toHaveLength(1);
  });

  it("leaves incidents alone when no current issue matches their routing target", () => {
    const incident = projectEmailIncidents({
      intake: intake(),
      receipt: { id: "email_receipt_one" },
      issue: issue({ id: "email_issue_old" }),
      repositorySlug: "acme/app",
    });
    const record = EmailIntakeRecordSchema.parse({
      id: "email_intake_one",
      organizationId: "org_test",
      receiptId: "email_receipt_one",
      accountId: "email_account_one",
      sender: "sender@example.com",
      recipients: ["support@example.com"],
      recipientRole: "to",
      subject: "API failure",
      normalizedBody: "The API returns an error.",
      authoredContribution: "The API returns an error.",
      disposition: "actionable",
      status: "classified",
      issues: [issue({ id: "email_issue_new", targetId: "unrelated_target" })],
      issueIds: ["email_issue_new"],
      incidentIds: [incident.id],
      attachmentIds: [],
      createdAt: "2026-08-10T00:00:00.000Z",
      updatedAt: "2026-08-10T00:00:00.000Z",
      processingAttempts: 1,
    });

    const result = refreshEmailIncidentsFromClassification({ incidents: [incident] }, record, "2026-08-10T01:00:00.000Z");

    expect(result.refreshedIncidentIds).toEqual([]);
    expect(incident.email?.issueId).toBe("email_issue_old");
  });

  it("rejects a conversation incident when the bounded offered set is empty", () => {
    expect(() =>
      validateClassifierForProjection(
        {
          disposition: "conversation-update",
          rationale: "update",
          issues: [],
          conversationUpdateIncidentId: "inc_not_offered",
        },
        [],
        [],
        [],
      ),
    ).toThrow(/not an allowed tenant-scoped candidate/i);
  });

  it("rejects source spans outside the normalized body", () => {
    expect(() =>
      validateClassifierForProjection(
        {
          disposition: "actionable",
          rationale: "issue",
          issues: [issue({ sourceSpans: [{ start: 0, end: 99 }] })],
          conversationUpdateIncidentId: null,
        },
        ["target_repo"],
        [],
        [],
        10,
      ),
    ).toThrow(/source span/i);
  });
});
