import { describe, expect, it, vi } from "vitest";
import { EmailIntakeRecordSchema, type EmailAccountConfig, type EmailIntakeRecord, type EmailReprocessJob, type Incident } from "@faultline/contracts";
import { EmailReviewService, type EmailAccountProcessOptions } from "./email-review-service.js";
import type { AdapterMessage } from "./email-adapters.js";

const timestamp = "2026-08-11T12:00:00.000Z";

function intake(issueIncidentIds: EmailIntakeRecord["issueIncidentIds"] = {}): EmailIntakeRecord {
  const issues = [
    {
      id: "email_issue_ui",
      category: "bug-frontend" as const,
      confidence: 0.96,
      rationale: "The dashboard is blank.",
      title: "Dashboard is blank",
      summary: "The dashboard does not render.",
      targetId: "acme/app",
      sourceSpans: [{ start: 0, end: 22 }],
      attachments: [],
    },
    {
      id: "email_issue_export",
      category: "bug-backend" as const,
      confidence: 0.94,
      rationale: "Exports also time out.",
      title: "Export times out",
      summary: "The export request times out.",
      targetId: "acme/app",
      sourceSpans: [{ start: 24, end: 46 }],
      attachments: [],
    },
  ];
  return EmailIntakeRecordSchema.parse({
    id: "email_intake_review",
    organizationId: "org_test",
    receiptId: "email_receipt_review",
    accountId: "email_account_review",
    sender: "reporter@example.com",
    recipients: ["support@example.com"],
    recipientRole: "to",
    subject: "Two separate failures",
    normalizedBody: "The dashboard is blank. Exports also time out.",
    authoredContribution: "The dashboard is blank. Exports also time out.",
    disposition: "actionable",
    status: "pending",
    issues,
    issueIds: issues.map((issue) => issue.id),
    issueIncidentIds,
    incidentIds: Object.values(issueIncidentIds ?? {}).flat(),
    attachmentIds: [],
    classificationRationale: "Two distinct failures were reported.",
    createdAt: timestamp,
    updatedAt: timestamp,
    processingAttempts: 1,
  });
}

function serviceFor(record: EmailIntakeRecord) {
  const createEmailIncident = vi.fn(async (incident: Incident) => ({ incident, created: true }));
  const saveEmailIntake = vi.fn(async (value: EmailIntakeRecord) => value);
  const semanticDedupe = vi.fn(async () => undefined);
  const service = new EmailReviewService({
    store: {
      getEmailIntakeDetail: vi.fn(async () => ({ intake: record, attachments: [] })),
      listEmailConfiguration: vi.fn(async () => ({ repositories: [{ slug: "acme/app" }] })),
      createEmailIncident,
      saveEmailIntake,
      linkEmailIncidentOccurrence: vi.fn(async () => true),
      recordAudit: vi.fn(async () => undefined),
      listEmailReprocessJobs: vi.fn(async () => []),
    } as any,
    artifactStorage: {} as any,
    now: () => timestamp,
    processAccount: vi.fn(),
    semanticDedupe,
  });
  return { service, createEmailIncident, saveEmailIntake, semanticDedupe };
}

describe("email intake review service", () => {
  it("queues reclassification without holding the request and defaults undecided clean attachments to evidence", async () => {
    let current = EmailIntakeRecordSchema.parse({
      ...intake(),
      filterAssessment: {
        revisionId: "revision_one",
        evaluatedAt: timestamp,
        matches: [{ filterId: "email_filter_review", label: "Support", targetId: "acme/app", repositorySlug: "acme/app" }],
      },
      attachmentIds: ["email_attachment_screenshot"],
    });
    const attachment = {
      id: "email_attachment_screenshot",
      organizationId: "org_test",
      receiptId: current.receiptId,
      filename: "failure.png",
      declaredMime: "image/png",
      detectedMime: "image/png",
      sizeBytes: 3,
      sha256: "a".repeat(64),
      scanState: "clean" as const,
      decodeState: "not-requested" as const,
      artifactId: "artifact_screenshot",
      createdAt: timestamp,
    };
    let resolveClassification!: (value: any) => void;
    const classify = vi.fn(() => new Promise((resolve) => { resolveClassification = resolve; }));
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const saveEmailAttachment = vi.fn(async (value) => value);
    const service = new EmailReviewService({
      store: {
        getEmailIntakeDetail: vi.fn(async () => ({ intake: current, attachments: [attachment] })),
        listEmailConfiguration: vi.fn(async () => ({
          revisionId: "revision_one",
          accounts: [{ id: current.accountId, filterIds: ["email_filter_review"] }],
          filters: [{ id: "email_filter_review", label: "Support", enabled: true, senderPatterns: ["*@example.com"], recipientPatterns: [], target: { kind: "repository", repositorySlug: "acme/app" } }],
          repositories: [{ slug: "acme/app" }],
          confidenceThreshold: 0.65,
        })),
        saveEmailIntake: vi.fn(async (value: EmailIntakeRecord) => {
          current = value;
          if (value.reclassification?.status === "succeeded") complete();
          return value;
        }),
        saveEmailAttachment,
        getArtifact: vi.fn(async () => ({ category: "email-attachment", expiresAt: "2026-08-12T12:00:00.000Z", objectKey: "screenshot" })),
        recordAudit: vi.fn(async () => undefined),
        listPendingEmailReclassificationRefs: vi.fn(async () => []),
      } as any,
      artifactStorage: { get: vi.fn(async () => Uint8Array.from([1, 2, 3])) } as any,
      classifier: { model: "gpt-5.6-luna", endpoint: "https://api.openai.com/v1/responses", classify } as any,
      now: () => timestamp,
      processAccount: vi.fn(),
      semanticDedupe: vi.fn(),
    });

    const queued = await service.reclassify({
      organizationId: "org_test",
      intakeId: current.id,
      actor: "oidc:test:admin",
    });

    expect(queued?.reclassification?.status).toBe("queued");
    await vi.waitFor(() => expect(classify).toHaveBeenCalledTimes(1));
    resolveClassification({
      result: {
        disposition: "actionable",
        rationale: "The screenshot supports the report.",
        conversationUpdateIncidentId: null,
        issues: [{
          id: "email_issue_ui",
          category: "bug-frontend",
          confidence: 0.98,
          rationale: "The dashboard is blank.",
          title: "Dashboard is blank",
          summary: "The dashboard does not render.",
          targetId: "acme/app",
          sourceSpans: [{ start: 0, end: 22 }],
          attachments: [],
        }],
      },
    });
    await completed;

    expect(current.reclassification?.status).toBe("succeeded");
    expect(saveEmailAttachment).toHaveBeenCalledWith(expect.objectContaining({
      id: attachment.id,
      relevance: "incident-evidence",
    }));
  });

  it("refreshes linked incidents after a successful reclassification rewrites the issue list", async () => {
    let current = EmailIntakeRecordSchema.parse({
      ...intake({ email_issue_ui: ["inc_stranded"] }),
      filterAssessment: {
        revisionId: "revision_one",
        evaluatedAt: timestamp,
        matches: [{ filterId: "email_filter_review", label: "Support", targetId: "acme/app", repositorySlug: "acme/app" }],
      },
    });
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const refreshEmailIncidentsForIntake = vi.fn(async () => ({ refreshedIncidentIds: ["inc_stranded"] }));
    const service = new EmailReviewService({
      store: {
        getEmailIntakeDetail: vi.fn(async () => ({ intake: current, attachments: [] })),
        listEmailConfiguration: vi.fn(async () => ({
          revisionId: "revision_one",
          accounts: [{ id: current.accountId, filterIds: ["email_filter_review"] }],
          filters: [{ id: "email_filter_review", label: "Support", enabled: true, senderPatterns: ["*@example.com"], recipientPatterns: [], target: { kind: "repository", repositorySlug: "acme/app" } }],
          repositories: [{ slug: "acme/app" }],
          confidenceThreshold: 0.65,
        })),
        saveEmailIntake: vi.fn(async (value: EmailIntakeRecord) => {
          current = value;
          return value;
        }),
        refreshEmailIncidentsForIntake: refreshEmailIncidentsForIntake.mockImplementation(async () => {
          complete();
          return { refreshedIncidentIds: ["inc_stranded"] };
        }),
        recordAudit: vi.fn(async () => undefined),
        listPendingEmailReclassificationRefs: vi.fn(async () => []),
      } as any,
      artifactStorage: {} as any,
      classifier: {
        model: "gpt-5.6-luna",
        endpoint: "https://api.openai.com/v1/responses",
        classify: vi.fn(async () => ({
          result: {
            disposition: "actionable",
            rationale: "The email proposes one renamed workstream.",
            conversationUpdateIncidentId: null,
            issues: [{
              id: "email_issue_ui_renamed",
              category: "bug-frontend",
              confidence: 0.97,
              rationale: "The dashboard is blank.",
              title: "Dashboard rendering fails",
              summary: "The dashboard no longer renders after login.",
              targetId: "acme/app",
              sourceSpans: [{ start: 0, end: 22 }],
              attachments: [],
            }],
          },
        })),
      } as any,
      now: () => timestamp,
      processAccount: vi.fn(),
      semanticDedupe: vi.fn(),
    });

    await service.reclassify({ organizationId: "org_test", intakeId: current.id, actor: "oidc:test:admin" });
    await completed;

    expect(current.reclassification?.status).toBe("succeeded");
    expect(current.issueIds).toEqual(["email_issue_ui_renamed"]);
    expect(refreshEmailIncidentsForIntake).toHaveBeenCalledWith("org_test", current.id);
  });

  it("persists a visible classifier failure instead of failing the queued request", async () => {
    let current = EmailIntakeRecordSchema.parse({
      ...intake(),
      filterAssessment: {
        revisionId: "revision_one",
        evaluatedAt: timestamp,
        matches: [{ filterId: "email_filter_review", label: "Support", targetId: "acme/app", repositorySlug: "acme/app" }],
      },
    });
    let failed!: () => void;
    const failureSaved = new Promise<void>((resolve) => { failed = resolve; });
    const service = new EmailReviewService({
      store: {
        getEmailIntakeDetail: vi.fn(async () => ({ intake: current, attachments: [] })),
        listEmailConfiguration: vi.fn(async () => ({
          revisionId: "revision_one",
          accounts: [{ id: current.accountId, filterIds: ["email_filter_review"] }],
          filters: [{ id: "email_filter_review", label: "Support", enabled: true, senderPatterns: ["*@example.com"], recipientPatterns: [], target: { kind: "repository", repositorySlug: "acme/app" } }],
          repositories: [{ slug: "acme/app" }],
          confidenceThreshold: 0.65,
        })),
        saveEmailIntake: vi.fn(async (value: EmailIntakeRecord) => {
          current = value;
          if (value.reclassification?.status === "failed") failed();
          return value;
        }),
        recordAudit: vi.fn(async () => undefined),
        listPendingEmailReclassificationRefs: vi.fn(async () => []),
      } as any,
      artifactStorage: {} as any,
      classifier: {
        model: "gpt-5.6-luna",
        endpoint: "https://api.openai.com/v1/responses",
        classify: vi.fn(async () => { throw new Error("Email classifier request timed out."); }),
      } as any,
      now: () => timestamp,
      processAccount: vi.fn(),
      semanticDedupe: vi.fn(),
    });

    const queued = await service.reclassify({ organizationId: "org_test", intakeId: current.id, actor: "oidc:test:admin" });
    expect(queued?.reclassification?.status).toBe("queued");
    await failureSaved;

    expect(current).toMatchObject({
      status: "pending",
      failureReason: "Email classifier request timed out.",
      reclassification: {
        status: "failed",
        error: "Email classifier request timed out.",
      },
    });
  });

  it("projects every distinct classifier issue in one action", async () => {
    const { service, createEmailIncident, saveEmailIntake, semanticDedupe } = serviceFor(intake());

    const result = await service.createIncidents({
      organizationId: "org_test",
      intakeId: "email_intake_review",
      actor: "oidc:test:admin",
      reason: "Approved",
    });

    expect(result?.mappings.map((mapping) => mapping.issueId)).toEqual([
      "email_issue_ui",
      "email_issue_export",
    ]);
    expect(createEmailIncident).toHaveBeenCalledTimes(2);
    expect(semanticDedupe).toHaveBeenCalledTimes(2);
    expect(saveEmailIntake).toHaveBeenCalledWith(expect.objectContaining({
      issueIncidentIds: {
        email_issue_ui: [expect.any(String)],
        email_issue_export: [expect.any(String)],
      },
    }));
  });

  it("does not revisit an issue that already has an incident mapping", async () => {
    const { service, createEmailIncident } = serviceFor(intake({ email_issue_ui: ["inc_existing"] }));

    const result = await service.createIncidents({
      organizationId: "org_test",
      intakeId: "email_intake_review",
      actor: "oidc:test:admin",
      reason: "Approved",
    });

    expect(result?.mappings.map((mapping) => mapping.issueId)).toEqual(["email_issue_export"]);
    expect(createEmailIncident).toHaveBeenCalledTimes(1);
  });

  it("selects the newest lookback messages across all chosen mailboxes", async () => {
    const jobs = new Map<string, EmailReprocessJob>();
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const listEmailConfiguration = vi.fn(async () => ({
      accounts: [
        { id: "email_account_one", adapterId: "imap", enabled: true, filterIds: ["email_filter_test"] },
        { id: "email_account_two", adapterId: "imap", enabled: true, filterIds: ["email_filter_test"] },
      ],
      filters: [{ id: "email_filter_test", enabled: true }],
    }));
    const processAccount = vi.fn(async (_organizationId: string, account: EmailAccountConfig, _configuration: unknown, options?: EmailAccountProcessOptions) => {
      options?.counters && (options.counters.examined += options.messages?.length ?? 0);
      expect(options?.messages?.every((message) => message.sender === account.id)).toBe(true);
    });
    const service = new EmailReviewService({
      store: {
        listEmailConfiguration,
        saveEmailReprocessJob: vi.fn(async (job: EmailReprocessJob) => {
          jobs.set(job.id, job);
          if (job.status === "succeeded") complete();
          return job;
        }),
        getEmailReprocessJob: vi.fn(async (_organizationId: string, id: string) => jobs.get(id)),
        listEmailReprocessJobs: vi.fn(async () => []),
        recordAudit: vi.fn(async () => undefined),
      } as any,
      artifactStorage: {} as any,
      now: () => timestamp,
      processAccount,
      semanticDedupe: vi.fn(),
    });
    (service as unknown as { fetchLookbackMessages(organizationId: string, account: EmailAccountConfig): Promise<AdapterMessage[]> }).fetchLookbackMessages = vi.fn(async (_organizationId: string, account: EmailAccountConfig) => account.id === "email_account_one"
      ? [
          { sender: account.id, recipients: [], subject: "newest", receivedAt: "2026-08-11T11:50:00.000Z" },
          { sender: account.id, recipients: [], subject: "oldest", receivedAt: "2026-08-11T10:00:00.000Z" },
        ]
      : [{ sender: account.id, recipients: [], subject: "middle", receivedAt: "2026-08-11T11:00:00.000Z" }]);

    await service.startReprocess({
      organizationId: "org_test",
      actor: "oidc:test:admin",
      request: {
        mode: "lookback",
        accountIds: ["email_account_one", "email_account_two"],
        startAt: "2026-08-01T09:00:00.000Z",
        endAt: timestamp,
        maxMessages: 2,
      },
    });
    await completed;

    expect(processAccount).toHaveBeenCalledTimes(2);
    expect(listEmailConfiguration).toHaveBeenCalledWith("org_test", { includeRuntimeDetails: false });
    expect(processAccount.mock.calls.flatMap((call) => call[3]?.messages?.map((message: AdapterMessage) => message.subject) ?? [])).toEqual(["newest", "middle"]);
    expect([...jobs.values()].at(-1)).toMatchObject({ status: "succeeded", counters: { examined: 2 } });
  });

  it("fails with a durable reason before reading a mailbox that has no assigned filter", async () => {
    const jobs = new Map<string, EmailReprocessJob>();
    let complete!: () => void;
    const completed = new Promise<void>((resolve) => { complete = resolve; });
    const processAccount = vi.fn();
    const service = new EmailReviewService({
      store: {
        listEmailConfiguration: vi.fn(async () => ({
          accounts: [{ id: "email_account_one", adapterId: "gmail", enabled: true, filterIds: [] }],
          filters: [{ id: "email_filter_test", enabled: true }],
        })),
        saveEmailReprocessJob: vi.fn(async (job: EmailReprocessJob) => {
          jobs.set(job.id, job);
          if (job.status === "failed") complete();
          return job;
        }),
        getEmailReprocessJob: vi.fn(async (_organizationId: string, id: string) => jobs.get(id)),
        listEmailReprocessJobs: vi.fn(async () => []),
        recordAudit: vi.fn(async () => undefined),
      } as any,
      artifactStorage: {} as any,
      now: () => timestamp,
      processAccount,
      semanticDedupe: vi.fn(),
    });

    await service.startReprocess({
      organizationId: "org_test",
      actor: "oidc:test:admin",
      request: { mode: "new", accountIds: ["email_account_one"], maxMessages: 50 },
    });
    await completed;

    expect(processAccount).not.toHaveBeenCalled();
    expect([...jobs.values()].at(-1)).toMatchObject({
      status: "failed",
      error: "No messages could be processed.",
      failures: [{
        accountId: "email_account_one",
        stage: "configuration",
        reason: "No enabled routing filters are assigned to this mailbox.",
      }],
    });
  });
});
