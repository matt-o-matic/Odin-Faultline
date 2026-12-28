import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EmailIssueCandidate } from "@faultline/contracts";
import { projectEmailIncidents } from "./email-intake/email-incidents.js";
import { BrokerStore } from "./store.js";

const organizationId = "org_alpha";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })),
  );
});

describe("incident email source", () => {
  it("returns sender, date, subject, message ids, and counts for an email incident", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-source-"));
    directories.push(directory);
    const store = new BrokerStore(join(directory, "state.json"));
    await store.initialize();
    const receipt = {
      id: "email_receipt_source",
      organizationId,
      identity: {
        organizationId,
        accountId: "email_account_source",
        providerMessageId: "1a0a0e54e8ade8a8",
        messageId: "<source@mail.example.com>",
        senderIdentity: "Alex <alex@example.com>",
      },
      receivedAt: "2026-09-14T17:10:18.252Z",
      status: "processed" as const,
    };
    await store.saveEmailDeliveryReceipt(receipt);
    const intakeBase = {
      id: "email_intake_source",
      organizationId,
      accountId: receipt.identity.accountId,
      receiptId: receipt.id,
      conversationId: "email_conversation_source",
      sender: "Alex <alex@example.com>",
      subject: "Two things are broken",
    };
    const issues: EmailIssueCandidate[] = ["Login fails", "Export times out"].map((title, index) => ({
      id: `email_issue_${index + 1}`,
      category: "bug-backend",
      confidence: 0.95,
      rationale: `${title} reproduced`,
      title,
      summary: `${title} for support users`,
      targetId: "acme/app",
      sourceSpans: [{ start: 0, end: 5 }],
      attachments: [],
    }) as EmailIssueCandidate);
    const incidents = [];
    for (const issue of issues) {
      const projected = projectEmailIncidents({
        intake: intakeBase,
        receipt: { id: receipt.id },
        issue,
        repositorySlug: "acme/app",
        occurredAt: "2026-09-14T17:11:00.000Z",
      });
      incidents.push((await store.createEmailIncident(projected)).incident);
    }
    await store.saveEmailIntake({
      ...intakeBase,
      recipients: ["support@example.com"],
      recipientRole: "to",
      normalizedBody: "Login fails. Export times out.",
      authoredContribution: "Login fails. Export times out.",
      disposition: "actionable",
      status: "classified",
      issues,
      issueIds: issues.map((issue) => issue.id),
      incidentIds: incidents.map((incident) => incident.id),
      attachmentIds: [],
      receivedAt: receipt.receivedAt,
      createdAt: "2026-09-14T17:10:20.000Z",
      updatedAt: "2026-09-14T17:10:20.000Z",
      processingAttempts: 1,
    });

    const source = await store.getIncidentEmailSource(organizationId, incidents[1]!.id);
    expect(source).toMatchObject({
      intakeId: "email_intake_source",
      accountId: "email_account_source",
      sender: "Alex <alex@example.com>",
      recipients: ["support@example.com"],
      subject: "Two things are broken",
      receivedAt: "2026-09-14T17:10:18.252Z",
      messageId: "<source@mail.example.com>",
      providerMessageId: "1a0a0e54e8ade8a8",
      incidentCount: 2,
      issueCount: 2,
    });
    expect(source?.adapterId).toBeUndefined();

    const telemetry = await store.recordError({
      organizationId,
      source: "flat-file",
      service: "payments",
      environment: "production",
      severity: "error",
      message: "Settlement timed out",
      occurredAt: "2026-09-14T17:00:00.000Z",
      repository: { slug: "acme/app" },
      attributes: {},
    });
    expect(await store.getIncidentEmailSource(organizationId, telemetry.incident.id)).toBeUndefined();
    expect(await store.getIncidentEmailSource("org_other", incidents[0]!.id)).toBeUndefined();
  });
});
