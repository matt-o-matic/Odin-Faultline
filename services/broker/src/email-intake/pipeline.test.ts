import { describe, expect, it, vi } from "vitest";
import { EmailFilterSchema } from "@faultline/contracts";
import { EmailIntakePipeline } from "./pipeline.js";

const filter = EmailFilterSchema.parse({
  id: "email_filter_support",
  label: "Support",
  senderPatterns: ["customer@*"],
  recipientPatterns: ["support@*"],
  target: { kind: "repository", repositorySlug: "acme/app" },
});
const message = {
  providerMessageId: "provider-1",
  messageId: "<message@example.com>",
  sender: "customer@example.com",
  recipients: ["support@example.com"],
  subject: "Broken login",
  body: "Login fails",
  receivedAt: "2025-12-15T09:30:00.000Z",
  attachments: [],
};
const identity = {
  organizationId: "org_alpha",
  accountId: "email_account_one" as const,
  providerMessageId: "provider-1",
  messageId: "message@example.com",
  senderIdentity: "customer@example.com",
};

describe("email intake pipeline", () => {
  it("runs delivery dedupe before scanner/model and incident semantic dedupe after projection", async () => {
    const stages: string[] = [];
    const classify = vi.fn(async () => ({
      disposition: "actionable" as const,
      rationale: "bug",
      conversationUpdateIncidentId: null,
      issues: [{ id: "email_issue_one", category: "bug-backend" as const, confidence: 0.99, rationale: "broken", title: "Login fails", summary: "Login fails", targetId: "acme/app", sourceSpans: [{ start: 0, end: 11 }], attachments: [] }],
    }));
    const createIncident = vi.fn(async ({ intake, issue, target }: any) => ({
      id: "inc_email_one",
      organizationId: intake.organizationId,
      correlationId: "cor",
      traceId: "trace",
      fingerprint: "f",
      status: "new",
      severity: "error",
      title: issue.title,
      error: { organizationId: intake.organizationId, source: "manual", service: "email", environment: "email", severity: "error", message: issue.summary, occurredAt: "2026-01-01T00:00:00.000Z", repository: { slug: target.repositorySlug }, attributes: {} },
      occurrences: 1,
      firstSeenAt: "2026-01-01T00:00:00.000Z",
      lastSeenAt: "2026-01-01T00:00:00.000Z",
      timeline: [],
    }));
    const semanticDedupe = vi.fn(async () => undefined);
    const persistConversationActivity = vi.fn(async () => undefined);
    const deliveries = new Map<string, any>();
    const dependencies = {
      organizationId: "org_alpha",
      accountId: "email_account_one",
      filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: vi.fn(async () => ({ state: "clean" as const })),
      classify,
      recordDelivery: async (receipt: any) => {
        const key = receipt.identity.providerMessageId ?? receipt.identity.messageId;
        const existing = deliveries.get(key);
        if (existing) return { ...receipt, status: "duplicate", canonicalReceiptId: existing.id };
        deliveries.set(key, receipt);
        return receipt;
      },
      persistReceipt: async (receipt: any) => {
        const key = receipt.identity.providerMessageId ?? receipt.identity.messageId;
        deliveries.set(key, receipt);
      },
      createIncident,
      semanticDedupe,
      resolveConversationId: () => "email_conversation_thread",
      persistConversationActivity,
      stageLog: stages,
      now: () => "2026-01-01T00:00:00.000Z",
    };
    const pipeline = new EmailIntakePipeline();
    const first = await pipeline.process(message, identity, dependencies as any);
    expect(first.state).toBe("classified");
    if (first.state !== "classified") throw new Error("expected classified intake");
    expect(first.intake.receivedAt).toBe("2025-12-15T09:30:00.000Z");
    expect(first.intake.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(stages.indexOf("delivery-dedupe")).toBeLessThan(stages.indexOf("classify"));
    expect(stages.indexOf("incident-projection")).toBeLessThan(stages.indexOf("incident-semantic-dedupe"));
    expect(classify).toHaveBeenCalledTimes(1);
    const duplicate = await pipeline.process(message, { ...identity, providerMessageId: "provider-1" }, dependencies as any);
    expect(duplicate.state).toBe("duplicate");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(semanticDedupe).toHaveBeenCalledTimes(1);
    expect(persistConversationActivity).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "email_conversation_thread", incidentIds: ["inc_email_one"] }));
  });

  it("reuses a duplicate delivery during deliberate lookback so current filters are reevaluated", async () => {
    let priorIntake: any;
    let canonicalReceipt: any;
    const classify = vi.fn(async () => ({
      disposition: "discussion-only" as const,
      rationale: "Product discussion",
      conversationUpdateIncidentId: null,
      issues: [],
    }));
    const common = {
      organizationId: "org_alpha",
      accountId: "email_account_one",
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: vi.fn(async () => ({ state: "clean" as const })),
      classify,
      persistIntake: async (intake: any) => { priorIntake = intake; },
      persistReceipt: async (receipt: any) => { canonicalReceipt = receipt; },
      getIntakeByReceipt: async () => priorIntake,
    };
    const pipeline = new EmailIntakePipeline();
    const first = await pipeline.process(message, identity, {
      ...common,
      filters: [],
      recordDelivery: async (receipt: any) => { canonicalReceipt = receipt; return receipt; },
    } as any);
    expect(first.state).toBe("unmatched");
    expect(classify).not.toHaveBeenCalled();

    const reprocessed = await pipeline.process(message, identity, {
      ...common,
      filters: [filter],
      reprocessExisting: true,
      recordDelivery: async (receipt: any) => ({ ...receipt, status: "duplicate", canonicalReceiptId: canonicalReceipt.id }),
    } as any);
    expect(reprocessed.state).toBe("classified");
    expect(classify).toHaveBeenCalledTimes(1);

    const reclassified = await pipeline.process(message, identity, {
      ...common,
      filters: [filter],
      reprocessExisting: true,
      recordDelivery: async (receipt: any) => ({ ...receipt, status: "duplicate", canonicalReceiptId: canonicalReceipt.id }),
    } as any);
    expect(reclassified.state).toBe("classified");
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("derives separate conversation IDs for identical provider threads on different accounts", async () => {
    const activities: any[] = [];
    const pipeline = new EmailIntakePipeline();
    for (const accountId of ["email_account_one", "email_account_two"]) {
      await pipeline.process({ ...message, threadId: "shared-thread", messageId: "<shared@example.com>" }, {
        ...identity,
        accountId,
        providerMessageId: `provider-${accountId}`,
      }, {
        organizationId: "org_alpha",
        accountId,
        filters: [filter],
        attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
        resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
        scanAttachment: async () => ({ state: "clean" as const }),
        classify: async () => ({ disposition: "discussion-only" as const, rationale: "thread context", conversationUpdateIncidentId: null, issues: [] }),
        recordDelivery: async (receipt: any) => receipt,
        persistConversationActivity: async (activity: any) => { activities.push(activity); },
      } as any);
    }
    expect(activities).toHaveLength(2);
    expect(activities[0].accountId).toBe("email_account_one");
    expect(activities[1].accountId).toBe("email_account_two");
    expect(activities[0].conversationId).not.toBe(activities[1].conversationId);
  });

  it("keeps discussion-only messages out of incidents", async () => {
    const semanticDedupe = vi.fn(async () => undefined);
    const result = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-discussion" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => ({ disposition: "discussion-only" as const, rationale: "copied history", conversationUpdateIncidentId: null, issues: [] }),
      semanticDedupe,
      recordDelivery: async (receipt: any) => receipt,
    } as any) as any;
    expect(result.state).toBe("classified");
    expect(result.incidents).toHaveLength(0);
    expect(semanticDedupe).not.toHaveBeenCalled();
  });

  it("holds a delivery owned by another active worker without scanning or advancing it", async () => {
    const scanAttachment = vi.fn(async () => ({ state: "clean" as const }));
    const classify = vi.fn();
    const result = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-active-owner" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment,
      classify,
      recordDelivery: async (receipt: any) => ({ ...receipt, leaseOwner: "worker-a", leaseExpiresAt: "2026-01-01T00:05:00.000Z" }),
      deliveryLeaseOwner: "worker-b",
      now: () => "2026-01-01T00:00:00.000Z",
    } as any);
    expect(result.state).toBe("pending");
    if (result.state !== "pending") throw new Error("active delivery should be pending");
    expect(result.reason).toBe("delivery-in-progress");
    expect(result.intake.status).toBe("failed");
    expect(scanAttachment).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it("matches body filters against the normalized body while giving issue extraction authored text", async () => {
    const bodyFilter = EmailFilterSchema.parse({
      id: "email_filter_quoted_body",
      label: "Quoted body",
      bodyPattern: "quoted history",
      target: { kind: "repository", repositorySlug: "acme/app" },
    });
    const classify = vi.fn(async () => ({
      disposition: "discussion-only" as const,
      rationale: "quoted context",
      conversationUpdateIncidentId: null,
      issues: [],
    }));
    const result = await new EmailIntakePipeline().process({
      ...message,
      body: "New issue\n> quoted history",
    }, { ...identity, providerMessageId: "provider-quoted-body" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [bodyFilter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify,
      recordDelivery: async (receipt: any) => receipt,
    } as any) as any;
    expect(result.state).toBe("classified");
    expect(classify).toHaveBeenCalledWith(expect.objectContaining({ normalized: expect.objectContaining({ authoredContribution: "New issue", normalizedBody: expect.stringContaining("quoted history") }) }));
  });

  it("keeps an unvalidated conversation-update target reviewable", async () => {
    const result = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-update" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => ({ disposition: "conversation-update" as const, conversationUpdateIncidentId: "inc_unknown", rationale: "new evidence", issues: [] }),
      recordDelivery: async (receipt: any) => receipt,
    } as any) as any;
    expect(result.state).toBe("pending");
    expect(result.reason).toBe("conversation-update-target-unavailable");
  });

  it("keeps a conversation update without a linked incident reviewable", async () => {
    const result = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-ambiguous-update" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => ({ disposition: "conversation-update" as const, conversationUpdateIncidentId: null, rationale: "linked issue is ambiguous", issues: [] }),
      recordDelivery: async (receipt: any) => receipt,
    } as any) as any;
    expect(result.state).toBe("pending");
    expect(result.reason).toBe("conversation-update-target-unavailable");
  });

  it("holds the receipt for retryable scanner and classifier failures", async () => {
    const receiptStatuses: string[] = [];
    const base = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      classify: vi.fn(async () => ({ disposition: "actionable" as const, rationale: "unused", conversationUpdateIncidentId: null, issues: [] })),
      semanticDedupe: vi.fn(async () => undefined),
      recordDelivery: async (receipt: any) => receipt,
      persistReceipt: async (receipt: any) => { receiptStatuses.push(receipt.status); },
    };
    const scannerFailure = await new EmailIntakePipeline().process({ ...message, attachments: [{ filename: "evidence.txt", mimeType: "text/plain", bytes: Uint8Array.from([1]) }] }, { ...identity, providerMessageId: "provider-scanner-retry" }, {
      ...base,
      scanAttachment: async () => ({ state: "failed" as const, retryable: true, reason: "daemon-unavailable" }),
    } as any);
    expect(scannerFailure.state).toBe("pending");
    if (scannerFailure.state !== "pending") throw new Error("scanner failure should be retryable");
    expect(scannerFailure.intake.status).toBe("failed");
    expect(receiptStatuses).not.toContain("processed");
    const classifierFailure = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-classifier-retry" }, {
      ...base,
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => { throw new Error("Email classifier transport failure."); },
    } as any);
    expect(classifierFailure.state).toBe("pending");
    if (classifierFailure.state !== "pending") throw new Error("classifier failure should be retryable");
    expect(classifierFailure.intake.status).toBe("failed");
    expect(receiptStatuses).not.toContain("processed");
  });

  it("bounds repeatable scanner failures before allowing a safe cursor advance", async () => {
    let previous: any;
    const receiptStatuses: string[] = [];
    const dependencies = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "failed" as const, retryable: true, reason: "clamd-timeout" }),
      classify: vi.fn(),
      semanticDedupe: vi.fn(),
      recordDelivery: async (receipt: any) => receipt,
      persistReceipt: async (receipt: any) => { receiptStatuses.push(receipt.status); },
      getIntakeByReceipt: async () => previous,
      persistIntake: async (intake: any) => { previous = intake; },
    };
    const scannerMessage = {
      ...message,
      attachments: [{ filename: "evidence.txt", mimeType: "text/plain", bytes: Uint8Array.from([1]) }],
    };
    const pipeline = new EmailIntakePipeline();
    const retryOne = await pipeline.process(scannerMessage, { ...identity, providerMessageId: "provider-scanner-poison" }, dependencies as any);
    const retryTwo = await pipeline.process(scannerMessage, { ...identity, providerMessageId: "provider-scanner-poison" }, dependencies as any);
    const review = await pipeline.process(scannerMessage, { ...identity, providerMessageId: "provider-scanner-poison" }, dependencies as any);
    expect(retryOne.state).toBe("pending");
    if (retryOne.state !== "pending" || retryTwo.state !== "pending" || review.state !== "pending") throw new Error("scanner retries should remain pending");
    expect(retryOne.intake.status).toBe("failed");
    expect(retryTwo.intake.status).toBe("failed");
    expect(review.intake.status).toBe("pending");
    expect(review.intake.processingAttempts).toBe(3);
    expect(receiptStatuses).toContain("processed");
    expect(dependencies.classify).not.toHaveBeenCalled();
  });

  it("records infected attachments without blocking clean-body classification", async () => {
    const records: any[] = [];
    const classify = vi.fn(async ({ cleanAttachments }: any) => ({
      disposition: "actionable" as const,
      rationale: "clean message body",
      conversationUpdateIncidentId: null,
      issues: [{ id: "email_issue_infected", category: "bug-backend" as const, confidence: 0.99, rationale: "body", title: "Login fails", summary: "Login fails", targetId: "acme/app", sourceSpans: [{ start: 0, end: 11 }], attachments: cleanAttachments.map((attachment: any) => ({ attachmentId: attachment.id, relevance: "incident-evidence" as const, selectedByDefault: true })) }],
    }));
    const result = await new EmailIntakePipeline().process({
      ...message,
      attachments: [
        { filename: "bad.bin", mimeType: "application/octet-stream", bytes: Uint8Array.from([1]) },
        { filename: "clean.txt", mimeType: "text/plain", bytes: Uint8Array.from([2]) },
      ],
    }, { ...identity, providerMessageId: "provider-infected-and-clean" }, {
      organizationId: "org_alpha",
      accountId: "email_account_one",
      filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: vi.fn()
        .mockResolvedValueOnce({ state: "infected" as const, signature: "Eicar" })
        .mockResolvedValueOnce({ state: "clean" as const }),
      persistAttachment: async (record: any) => { records.push(record); },
      classify,
      createIncident: async ({ intake, issue, target }: any) => ({ id: "inc_infected_clean", organizationId: intake.organizationId, correlationId: "cor", traceId: "trace", fingerprint: "f", status: "new", severity: "error", title: issue.title, error: { organizationId: intake.organizationId, source: "manual", service: "email", environment: "email", severity: "error", message: issue.summary, occurredAt: intake.createdAt, repository: { slug: target.repositorySlug }, attributes: {} }, occurrences: 1, firstSeenAt: intake.createdAt, lastSeenAt: intake.createdAt, timeline: [] }),
      semanticDedupe: vi.fn(async () => undefined),
      recordDelivery: async (receipt: any) => receipt,
    } as any);
    expect(result.state).toBe("classified");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]?.[0].cleanAttachments).toHaveLength(1);
    expect(records.some((record) => record.scanState === "infected")).toBe(true);
    expect(records.some((record) => record.scanState === "clean")).toBe(true);
  });

  it("advances a poison delivery only after bounded review retries, with stable IDs", async () => {
    let previous: any;
    const persisted: any[] = [];
    const receiptStatuses: string[] = [];
    const dependencies = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => { throw new Error("Email classifier response-invalid."); },
      semanticDedupe: async () => undefined,
      recordDelivery: async (receipt: any) => receipt,
      persistReceipt: async (receipt: any) => { receiptStatuses.push(receipt.status); },
      getIntakeByReceipt: async () => previous,
      persistIntake: async (intake: any) => { previous = intake; persisted.push(intake); },
    };
    const pipeline = new EmailIntakePipeline();
    const first = await pipeline.process(message, { ...identity, providerMessageId: "provider-poison" }, dependencies as any);
    const second = await pipeline.process(message, { ...identity, providerMessageId: "provider-poison" }, dependencies as any);
    const third = await pipeline.process(message, { ...identity, providerMessageId: "provider-poison" }, dependencies as any);
    if (first.state !== "pending" || second.state !== "pending" || third.state !== "pending") throw new Error("poison delivery should remain pending until review");
    expect(first.intake.id).toBe(second.intake.id);
    expect(second.intake.id).toBe(third.intake.id);
    expect(first.intake.status).toBe("failed");
    expect(second.intake.status).toBe("failed");
    expect(third.intake.status).toBe("pending");
    expect(third.reason).toBe("classifier-response-invalid");
    expect(third.intake.failureReason).toBe("classifier-review-required");
    expect(receiptStatuses).toContain("processed");
    expect(persisted.at(-1)?.processingAttempts).toBe(3);
  });

  it("bounds malformed MIME retries before allowing the provider cursor to advance", async () => {
    let previous: any;
    const statuses: string[] = [];
    const dependencies = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 10, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: vi.fn(),
      semanticDedupe: async () => undefined,
      recordDelivery: async (receipt: any) => receipt,
      persistReceipt: async (receipt: any) => { statuses.push(receipt.status); },
      getIntakeByReceipt: async () => previous,
      persistIntake: async (intake: any) => { previous = intake; },
    };
    const malformed = { ...message, raw: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) };
    const pipeline = new EmailIntakePipeline();
    const first = await pipeline.process(malformed, { ...identity, providerMessageId: "provider-malformed" }, dependencies as any);
    const second = await pipeline.process(malformed, { ...identity, providerMessageId: "provider-malformed" }, dependencies as any);
    const third = await pipeline.process(malformed, { ...identity, providerMessageId: "provider-malformed" }, dependencies as any);
    expect(first.state).toBe("pending");
    expect(second.state).toBe("pending");
    expect(third.state).toBe("pending");
    expect((first as any).intake.status).toBe("failed");
    expect((third as any).intake.status).toBe("pending");
    expect(statuses).toContain("processed");
    expect((third as any).intake.processingAttempts).toBe(3);
  });

  it("resumes durable classification after a partial projection without replacing links", async () => {
    let previous: any;
    const persisted: any[] = [];
    const projected = new Map<string, any>();
    const classify = vi.fn(async () => ({
      disposition: "actionable" as const,
      rationale: "two distinct issues",
      conversationUpdateIncidentId: null,
      issues: [
        { id: "email_issue_first", category: "bug-backend" as const, confidence: 0.99, rationale: "first", title: "First failure", summary: "First failure", targetId: "acme/app", sourceSpans: [{ start: 0, end: 5 }], attachments: [] },
        { id: "email_issue_second", category: "feature-request" as const, confidence: 0.99, rationale: "second", title: "Second request", summary: "Second request", targetId: "acme/app", sourceSpans: [{ start: 6, end: 11 }], attachments: [] },
      ],
    }));
    const createIncident = vi.fn(async ({ issue }: any) => {
      const existing = projected.get(issue.id);
      if (existing) {
        if (existing.clusterAssessment)
          return { incident: existing, skipSemanticDedupe: true as const };
        return existing;
      }
      const incident = { id: `inc_${issue.id}`, organizationId: "org_alpha" };
      projected.set(issue.id, incident);
      return incident;
    });
    let semanticCalls = 0;
    const semanticDedupe = vi.fn(async (incidents: readonly any[]) => {
      semanticCalls += 1;
      if (semanticCalls === 2) throw new Error("semantic comparison transient failure");
      for (const incident of incidents)
        incident.clusterAssessment = { verdict: "unique", rationale: "assessed" };
    });
    const dependencies = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify,
      createIncident,
      semanticDedupe,
      recordDelivery: async (receipt: any) => receipt,
      getIntakeByReceipt: async () => previous,
      persistIntake: async (intake: any) => { previous = intake; persisted.push(intake); },
      now: () => "2026-01-01T00:00:00.000Z",
    };
    const retryIdentity = { ...identity, providerMessageId: "provider-partial-projection" };
    const pipeline = new EmailIntakePipeline();
    await expect(pipeline.process(message, retryIdentity, dependencies as any)).rejects.toThrow("semantic comparison");
    const firstCreatedAt = previous.createdAt;
    const retry = await pipeline.process(message, retryIdentity, dependencies as any);
    expect(retry.state).toBe("classified");
    if (retry.state !== "classified") throw new Error("retry should classify");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(semanticDedupe).toHaveBeenCalledTimes(3);
    expect(semanticDedupe.mock.calls.map((call) => call[0][0].id)).toEqual([
      "inc_email_issue_first",
      "inc_email_issue_second",
      "inc_email_issue_second",
    ]);
    expect(projected.size).toBe(2);
    expect(retry.intake.createdAt).toBe(firstCreatedAt);
    expect(retry.intake.incidentIds).toEqual([
      "inc_email_issue_first",
      "inc_email_issue_second",
    ]);
    expect(persisted.at(-1)?.classificationResult?.issues).toHaveLength(2);
  });

  it("resumes zero-issue dispositions from the stored classifier result", async () => {
    let previous: any;
    const classify = vi.fn(async () => ({
      disposition: "discussion-only" as const,
      rationale: "conversation context only",
      conversationUpdateIncidentId: null,
      issues: [],
    }));
    const dependencies = {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify,
      createIncident: vi.fn(),
      semanticDedupe: vi.fn(async () => undefined),
      recordDelivery: async (receipt: any) => receipt,
      getIntakeByReceipt: async () => previous,
      persistIntake: async (intake: any) => { previous = intake; },
    };
    const discussionIdentity = { ...identity, providerMessageId: "provider-discussion-resume" };
    const pipeline = new EmailIntakePipeline();
    await pipeline.process(message, discussionIdentity, dependencies as any);
    const retry = await pipeline.process(message, discussionIdentity, dependencies as any);
    expect(retry.state).toBe("classified");
    if (retry.state !== "classified") throw new Error("discussion retry should classify");
    expect(classify).toHaveBeenCalledTimes(1);
    expect(retry.intake.classificationResult?.disposition).toBe("discussion-only");
    expect(retry.intake.issues).toHaveLength(0);
  });

  it("retains a later exact-fingerprint delivery's primary issue mapping", async () => {
    let persisted: any;
    const linkOccurrence = vi.fn(async () => true);
    const semanticDedupe = vi.fn(async () => undefined);
    const existingIncident = {
      id: "inc_primary_email",
      organizationId: "org_alpha",
      origin: "email",
      error: { repository: { slug: "acme/app" } },
    };
    const result = await new EmailIntakePipeline().process(message, { ...identity, providerMessageId: "provider-fingerprint-later" }, {
      organizationId: "org_alpha", accountId: "email_account_one", filters: [filter],
      attachmentLimits: { maxAttachmentBytes: 20 * 1024 * 1024, maxMessageBytes: 50 * 1024 * 1024, maxMimeParts: 50, maxPdfPages: 100, maxSpreadsheetCells: 50_000, maxDecodedTextBytes: 2 * 1024 * 1024 },
      resolveTarget: (target: any) => ({ id: target.repositorySlug, label: target.repositorySlug, repositorySlug: target.repositorySlug }),
      scanAttachment: async () => ({ state: "clean" as const }),
      classify: async () => ({ disposition: "actionable" as const, rationale: "same fingerprint", conversationUpdateIncidentId: null, issues: [{ id: "email_issue_later", category: "bug-backend" as const, confidence: 0.99, rationale: "same", title: "Login fails", summary: "Login fails", targetId: "acme/app", sourceSpans: [{ start: 0, end: 11 }], attachments: [] }] }),
      createIncident: async () => {
        await linkOccurrence();
        return { incident: existingIncident, skipSemanticDedupe: true as const };
      },
      semanticDedupe,
      linkEmailIncidentOccurrence: linkOccurrence,
      recordDelivery: async (receipt: any) => receipt,
      persistIntake: async (intake: any) => { persisted = intake; },
    } as any) as any;
    expect(result.state).toBe("classified");
    expect(result.intake.incidentIds).toEqual(["inc_primary_email"]);
    expect(result.intake.issueIncidentIds).toEqual({ email_issue_later: ["inc_primary_email"] });
    expect(linkOccurrence).toHaveBeenCalledTimes(1);
    expect(semanticDedupe).not.toHaveBeenCalled();
    expect(persisted.issueIncidentIds).toEqual({ email_issue_later: ["inc_primary_email"] });
  });
});
