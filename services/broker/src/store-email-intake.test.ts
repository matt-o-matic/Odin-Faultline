import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RepositoryConfigurationSchema } from "@faultline/contracts";
import { BrokerStore } from "./store.js";
import { createRepositoryRevision } from "./store-data.js";
import type { StateBackend } from "./state-backend.js";
import { decryptEmailCredential, encryptEmailCredential } from "./email-intake/email-credentials.js";
import { projectEmailIncidents } from "./email-intake/email-incidents.js";

describe("email intake persistence", () => {
  it("loads worker configuration from one latest desired-state record", async () => {
    const desiredState = createRepositoryRevision(
      RepositoryConfigurationSchema.parse({
        repositories: [],
        emailIngestion: { accounts: [], filters: [] },
      }),
      "test:admin",
      "org_alpha",
    );
    const read = vi.fn(async () => {
      throw new Error("A configuration-only read must not load a collection.");
    });
    const findLatestDesiredState = vi.fn(async () => desiredState);
    const backend: StateBackend = {
      initialize: vi.fn(async () => undefined),
      read,
      write: vi.fn(async () => undefined),
      heartbeatAgentSession: vi.fn(async () => undefined),
      listOrganizationIds: vi.fn(async () => []),
      listArtifactDeletionOrganizationIds: vi.fn(async () => []),
      emailReader: {
        findLatestDesiredState,
        findIntakeByReceipt: vi.fn(async () => undefined),
        findCredentialById: vi.fn(async () => undefined),
        findReprocessJobById: vi.fn(async () => undefined),
      },
    };
    const store = new BrokerStore(backend);

    const configuration = await store.listEmailConfiguration("org_alpha", {
      includeRuntimeDetails: false,
    });

    expect(configuration.revisionId).toBe(desiredState.revisionId);
    expect(findLatestDesiredState).toHaveBeenCalledWith("org_alpha");
    expect(read).not.toHaveBeenCalled();
  });

  it("stores credentials encrypted and only returns redacted summaries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-"));
    const path = join(directory, "state.json");
    try {
      const store = new BrokerStore(path, { emailCredentialKey: Buffer.alloc(32, 7).toString("base64") });
      await store.initialize();
      const summary = await store.saveEmailCredential({ id: "email_credential_one", adapterId: "imap", identity: "support@example.com", secret: "super-secret" }, "org_alpha", "test:admin");
      expect(summary).not.toHaveProperty("ciphertext");
      const raw = await readFile(path, "utf8");
      expect(raw).not.toContain("super-secret");
      const configuration = await store.listEmailConfiguration("org_alpha");
      expect(configuration.credentials).toEqual([summary]);
      await store.markEmailCredentialVerified("email_credential_one", "org_alpha");
      const replacement = await store.saveEmailCredential({ id: "email_credential_one", adapterId: "imap", identity: "new@example.com", secret: "new-secret" }, "org_alpha", "test:admin");
      expect(replacement.lastVerifiedAt).toBeUndefined();
      await expect(store.revokeEmailCredential("email_credential_one", "org_other", "test:admin")).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("binds encrypted credentials to tenant, credential, and adapter identity", () => {
    const key = Buffer.alloc(32, 9).toString("base64");
    const aad = { organizationId: "org_alpha", credentialId: "email_credential_one", adapterId: "gmail" };
    const ciphertext = encryptEmailCredential("token", key, aad);
    expect(decryptEmailCredential(ciphertext, key, aad)).toBe("token");
    expect(() => decryptEmailCredential(ciphertext, key, { ...aad, organizationId: "org_other" })).toThrow(/decrypted|invalid/i);
  });

  it("durably deduplicates receipts before a second delivery can be classified", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-receipt-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"), { emailCredentialKey: Buffer.alloc(32, 7).toString("base64") });
      await store.initialize();
      const base = { organizationId: "org_alpha", accountId: "email_account_one" as const, providerMessageId: "provider-one", senderIdentity: "sender@example.com" };
      const first = await store.recordEmailDelivery({ id: "email_receipt_one", organizationId: "org_alpha", identity: base, receivedAt: "2026-08-10T00:00:00.000Z", status: "received" });
      const second = await store.recordEmailDelivery({ id: "email_receipt_two", organizationId: "org_alpha", identity: base, receivedAt: "2026-08-10T00:00:01.000Z", status: "received" });
      expect(first.status).toBe("received");
      expect(second).toMatchObject({ status: "duplicate", canonicalReceiptId: "email_receipt_one" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reclaims an unfinished receipt after its delivery lease expires", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-lease-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"), { emailCredentialKey: Buffer.alloc(32, 7).toString("base64") });
      await store.initialize();
      const identity = { organizationId: "org_alpha", accountId: "email_account_one" as const, providerMessageId: "provider-restart", senderIdentity: "sender@example.com" };
      const first = await store.recordEmailDelivery({ id: "email_receipt_restart_one", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:00:00.000Z", status: "received" }, "worker-a", "2026-08-10T00:00:00.000Z", "2026-08-10T00:01:30.000Z");
      expect(first.leaseOwner).toBe("worker-a");
      expect(first.leaseExpiresAt).toBe("2026-08-10T00:01:30.000Z");
      const blocked = await store.recordEmailDelivery({ id: "email_receipt_restart_two", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:00:01.000Z", status: "received" }, "worker-b", "2026-08-10T00:00:01.000Z", "2026-08-10T00:01:31.000Z");
      expect(blocked).toMatchObject({ id: "email_receipt_restart_one", status: "received", leaseOwner: "worker-a" });
      const reclaimed = await store.recordEmailDelivery({ id: "email_receipt_restart_three", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:01:31.000Z", status: "received" }, "worker-b", "2026-08-10T00:01:31.000Z", "2026-08-10T00:03:01.000Z");
      expect(reclaimed).toMatchObject({ id: "email_receipt_restart_one", status: "received", leaseOwner: "worker-b" });
      await store.saveEmailDeliveryReceipt({ ...reclaimed, status: "processed", leaseOwner: undefined, leaseExpiresAt: undefined });
      const processed = await store.recordEmailDelivery({ id: "email_receipt_restart_four", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:01:32.000Z", status: "received" }, "worker-b", "2026-08-10T00:01:32.000Z", "2026-08-10T00:03:02.000Z");
      expect(processed).toMatchObject({ status: "duplicate", canonicalReceiptId: "email_receipt_restart_one" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("requires an active account lease and caps receipt leases at a renewed expiry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-account-lease-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const identity = {
        organizationId: "org_alpha",
        accountId: "email_account_one" as const,
        providerMessageId: "provider-renewed",
        senderIdentity: "sender@example.com",
      };
      await expect(store.recordEmailDelivery(
        { id: "email_receipt_missing_lease", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:00:00.000Z", status: "received" },
        "worker-a",
        "2026-08-10T00:00:00.000Z",
      )).rejects.toThrow(/account lease/i);
      await expect(store.recordEmailDelivery(
        { id: "email_receipt_expired_lease", organizationId: "org_alpha", identity: { ...identity, providerMessageId: "provider-expired" }, receivedAt: "2026-08-10T00:00:00.000Z", status: "received" },
        "worker-a",
        "2026-08-10T00:00:00.000Z",
        "2026-08-09T23:59:59.000Z",
      )).rejects.toThrow(/account lease/i);
      const first = await store.recordEmailDelivery(
        { id: "email_receipt_renewed_one", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:00:00.000Z", status: "received" },
        "worker-a",
        "2026-08-10T00:00:00.000Z",
        "2026-08-10T00:01:30.000Z",
      );
      const renewed = await store.recordEmailDelivery(
        { id: "email_receipt_renewed_two", organizationId: "org_alpha", identity, receivedAt: "2026-08-10T00:00:30.000Z", status: "received" },
        "worker-a",
        "2026-08-10T00:00:30.000Z",
        "2026-08-10T00:03:00.000Z",
      );
      expect(first.leaseExpiresAt).toBe("2026-08-10T00:01:30.000Z");
      expect(renewed).toMatchObject({
        id: first.id,
        leaseOwner: "worker-a",
        leaseExpiresAt: "2026-08-10T00:02:30.000Z",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not let a stale owner clear a newer account lease or cursor", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-owner-race-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const base = new Date(Date.now() + 60_000);
      const at = (offsetMs: number) => new Date(base.getTime() + offsetMs).toISOString();
      const first = await store.claimEmailAccountLease({ organizationId: "org_alpha", accountId: "email_account_one", owner: "worker-a", leaseSeconds: 5, now: at(0) });
      expect(first).toBeTruthy();
      const second = await store.claimEmailAccountLease({ organizationId: "org_alpha", accountId: "email_account_one", owner: "worker-b", leaseSeconds: 30, now: at(6_000) });
      expect(second?.leaseOwner).toBe("worker-b");
      const stale = await store.saveEmailAccountState({
        ...first!,
        cursor: { adapterId: "imap", uidValidity: "stale", highestUid: 1 },
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: at(6_001),
      }, "worker-a", at(6_001));
      expect(stale).toBeUndefined();
      const current = ((await store.backend.read({ organizationId: "org_alpha", collections: ["emailAccountStates"] })) as any).emailAccountStates[0];
      expect(current?.leaseOwner).toBe("worker-b");
      expect(current?.cursor).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears only the reconnected mailbox health failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-health-reset-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      await store.saveEmailAccountState({
        organizationId: "org_alpha",
        accountId: "email_account_one",
        cursor: { adapterId: "gmail", historyId: "history-1", mode: "history", pageOffset: 0 },
        health: {
          state: "failed",
          detail: "stale failure",
          lastCheckedAt: "2026-08-11T12:00:00.000Z",
          lastSuccessfulPollAt: "2026-08-11T11:00:00.000Z",
          consecutiveFailures: 5,
        },
        leaseOwner: "stale-worker",
        leaseExpiresAt: "2099-08-11T12:05:00.000Z",
        updatedAt: "2026-08-11T12:00:00.000Z",
      });

      const reset = await store.resetEmailAccountHealth("org_alpha", "email_account_one");

      expect(reset).toMatchObject({
        accountId: "email_account_one",
        cursor: { historyId: "history-1" },
        health: {
          state: "healthy",
          consecutiveFailures: 0,
          lastSuccessfulPollAt: "2026-08-11T11:00:00.000Z",
        },
      });
      expect(reset?.health.detail).toBeUndefined();
      expect(reset?.leaseOwner).toBeUndefined();
      expect(reset?.leaseExpiresAt).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("makes email-origin incidents manually eligible through the real detail projection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-detail-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const intake = {
        id: "email_intake_detail",
        organizationId: "org_alpha",
        accountId: "email_account_one",
        receiptId: "email_receipt_detail",
        conversationId: "email_conversation_detail",
        sender: "sender@example.com",
        subject: "Login fails",
      } as any;
      const projected = projectEmailIncidents({
        intake,
        receipt: { id: intake.receiptId },
        issue: {
          id: "email_issue_detail",
          category: "bug-backend",
          confidence: 0.99,
          rationale: "Reproducible login failure",
          title: "Login fails",
          summary: "Support users cannot sign in",
          targetId: "acme/app",
          sourceSpans: [{ start: 0, end: 11 }],
          attachments: [],
        },
        repositorySlug: "acme/app",
        occurredAt: "2026-08-10T00:00:00.000Z",
      });
      const saved = await store.createEmailIncident(projected);
      const detail = await store.getIncidentDetail(saved.incident.id, "org_alpha");
      expect(detail?.incident).toMatchObject({ origin: "email", error: { environment: "email" } });
      expect(detail?.manualStart).toMatchObject({ allowed: true, code: "eligible" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("atomically and idempotently commits email launch metadata with its job", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-launch-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const recorded = await store.recordError({
        organizationId: "org_alpha",
        source: "flat-file",
        service: "email",
        environment: "production",
        severity: "error",
        message: "Login fails",
        occurredAt: "2026-08-10T00:00:00.000Z",
        repository: { slug: "acme/app" },
        attributes: {},
      } as any);
      const base = {
        organizationId: "org_alpha",
        incidentId: recorded.incident.id,
        actor: "oidc:test:admin",
        operationKey: "email-launch:intake:issue",
        objectKey: "org_alpha/snapshot-a",
        contentType: "application/json",
        byteLength: 10,
        sha256: "a".repeat(64),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
      const first = await store.createEmailLaunch(base);
      expect(first).toBeTruthy();
      expect(first?.created).toBe(true);
      const retry = await store.createEmailLaunch({ ...base, objectKey: "org_alpha/snapshot-retry" });
      expect(retry).toMatchObject({ artifact: { id: first!.artifact.id }, job: { id: first!.job.id } });
      expect(retry?.created).toBe(false);

      const concurrentIncident = await store.recordError({
        organizationId: "org_alpha",
        source: "flat-file",
        service: "email",
        environment: "production",
        severity: "error",
        message: "Password reset fails",
        occurredAt: "2026-08-10T00:00:00.000Z",
        repository: { slug: "acme/app" },
        attributes: {},
      } as any);
      const concurrentBase = { ...base, incidentId: concurrentIncident.incident.id, operationKey: "email-launch:concurrent", sha256: "b".repeat(64) };
      const concurrent = await Promise.all([
        store.createEmailLaunch(concurrentBase),
        store.createEmailLaunch({ ...concurrentBase, objectKey: "org_alpha/snapshot-b-retry" }),
      ]);
      expect(concurrent[0]!.artifact.id).toBe(concurrent[1]!.artifact.id);
      expect(concurrent[0]!.job.id).toBe(concurrent[1]!.job.id);
      expect(concurrent.map((result) => result?.created).sort()).toEqual([false, true]);
      await expect(store.createEmailLaunch({ ...base, sha256: "c".repeat(64) })).rejects.toThrow(/different content/i);
      const document = await store.backend.read() as { artifactDeletionJobs: Array<Record<string, unknown>> };
      document.artifactDeletionJobs.push({
        id: "del_email_launch",
        organizationId: "org_alpha",
        artifactId: first!.artifact.id,
        category: "email-decoded-evidence",
        objectKey: first!.artifact.objectKey,
        state: "queued",
        attempts: 0,
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
      });
      await store.backend.write(document);
      await expect(store.createEmailLaunch(base)).rejects.toThrow(/retention|deletion/i);

      const failureIncident = await store.recordError({
        organizationId: "org_alpha",
        source: "flat-file",
        service: "email",
        environment: "production",
        severity: "error",
        message: "Account lockout fails",
        occurredAt: "2026-08-10T00:00:00.000Z",
        repository: { slug: "acme/app" },
        attributes: {},
      } as any);
      await expect(store.createEmailLaunch({
        ...base,
        incidentId: failureIncident.incident.id,
        operationKey: "email-launch:transaction-failure",
        contentType: "",
      })).rejects.toThrow();
      expect((await store.listArtifacts("org_alpha")).map((artifact) => artifact.operationKey)).toEqual([
        "email-launch:concurrent",
      ]);
      expect((await store.getIncidentDetail(recorded.incident.id, "org_alpha"))?.investigation?.emailLaunchEvidenceSnapshotArtifactId)
        .toBe(first!.artifact.id);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists identical provider conversations separately per mailbox account", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-conversation-account-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const shared = {
        organizationId: "org_alpha",
        conversationId: "email_conversation_shared",
        providerConversationId: "shared-thread",
        messageId: "<shared@example.com>",
        deliveryId: "email_receipt_shared",
        incidentIds: ["inc_one"],
        occurredAt: "2026-08-11T00:00:00.000Z",
      };
      await store.saveEmailConversationActivity({ ...shared, accountId: "email_account_one" });
      await store.saveEmailConversationActivity({ ...shared, accountId: "email_account_two", incidentIds: ["inc_two"] });
      const conversations = ((await store.backend.read({ organizationId: "org_alpha", collections: ["emailConversations"] })) as any).emailConversations;
      expect(conversations).toHaveLength(2);
      expect(conversations.map((conversation: any) => conversation.accountId).sort()).toEqual(["email_account_one", "email_account_two"]);
      expect(conversations.find((conversation: any) => conversation.accountId === "email_account_two")?.linkedIncidentIds).toEqual(["inc_two"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not append semantic effects when the same email incident is retried", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-semantic-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const intake = {
        id: "email_intake_semantic",
        organizationId: "org_alpha",
        accountId: "email_account_one",
        receiptId: "email_receipt_semantic",
        conversationId: "email_conversation_semantic",
        sender: "sender@example.com",
        subject: "Login fails",
      } as any;
      const incident = projectEmailIncidents({
        intake,
        receipt: { id: intake.receiptId },
        issue: {
          id: "email_issue_semantic",
          category: "bug-backend",
          confidence: 0.99,
          rationale: "reproducible",
          title: "Login fails",
          summary: "Login fails for support users",
          targetId: "acme/app",
          sourceSpans: [{ start: 0, end: 11 }],
          attachments: [],
        },
        repositorySlug: "acme/app",
        occurredAt: "2026-08-10T00:00:00.000Z",
      });
      const saved = await store.createEmailIncident(incident);
      for (const query of [
        "sender@example.com",
        "login fails",
        "bug-backend",
        "acme/app",
      ]) {
        const listed = await store.listIncidents({
          organizationId: "org_alpha",
          page: 1,
          pageSize: 10,
          sort: "newest",
          query,
        });
        expect(listed.items.some((candidate) => candidate.id === saved.incident.id)).toBe(true);
      }
      const first = await store.applyEmailSemanticDedupe(
        saved.incident.id,
        { verdict: "unique", rationale: "No matching incident" },
        "org_alpha",
      );
      const afterFirst = await store.getIncident(saved.incident.id, "org_alpha");
      const timelineLength = afterFirst?.timeline.length;
      const second = await store.applyEmailSemanticDedupe(
        saved.incident.id,
        { verdict: "possible-duplicate", candidateIncidentId: "inc_other", rationale: "retry" },
        "org_alpha",
      );
      const afterSecond = await store.getIncident(saved.incident.id, "org_alpha");
      expect(first).toEqual({ suppressPromotion: false });
      expect(second).toEqual({ suppressPromotion: false });
      expect(afterSecond?.timeline.length).toBe(timelineLength);
      expect(afterSecond?.clusterAssessment).toEqual(afterFirst?.clusterAssessment);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps unmatched mail out of review and preserves model attachment relevance", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-email-review-"));
    try {
      const store = new BrokerStore(join(directory, "state.json"));
      await store.initialize();
      const base = {
        organizationId: "org_alpha",
        accountId: "email_account_one",
        sender: "reporter@example.com",
        recipients: ["support@example.com"],
        recipientRole: "to",
        subject: "Broken report",
        normalizedBody: "The report does not load.",
        authoredContribution: "The report does not load.",
        disposition: "actionable",
        issues: [],
        issueIds: [],
        issueIncidentIds: {},
        incidentIds: [],
        attachmentIds: [],
        receivedAt: "2026-08-10T09:00:00.000Z",
        createdAt: "2026-08-11T12:00:00.000Z",
        updatedAt: "2026-08-11T12:00:00.000Z",
        processingAttempts: 1,
      } as const;
      await store.saveEmailIntake({ ...base, id: "email_intake_hidden", receiptId: "email_receipt_hidden", status: "unmatched" } as any);
      await store.saveEmailIntake({
        ...base,
        id: "email_intake_unknown_date",
        receiptId: "email_receipt_unknown_date",
        status: "pending",
        receivedAt: undefined,
      } as any);
      await store.saveEmailIntake({
        ...base,
        id: "email_intake_visible",
        receiptId: "email_receipt_visible",
        status: "pending",
        filterAssessment: {
          revisionId: "revision_one",
          evaluatedAt: base.updatedAt,
          matches: [{ filterId: "email_filter_one", label: "Support", targetId: "acme/app", repositorySlug: "acme/app" }],
        },
      } as any);
      const review = await store.listEmailIntakeReview("org_alpha", 50);
      expect(review.map((item) => item.id)).toEqual([
        "email_intake_visible",
        "email_intake_unknown_date",
      ]);
      expect(review[0]).toEqual(expect.objectContaining({ id: "email_intake_visible", targets: [expect.objectContaining({ repositorySlug: "acme/app" })] }));
      expect(review[0]).toMatchObject({
        receivedAt: "2026-08-10T09:00:00.000Z",
        firstSeenAt: "2026-08-11T12:00:00.000Z",
      });
      expect(review[0]).not.toHaveProperty("normalizedBody");

      await store.saveEmailAttachment({
        id: "email_attachment_review",
        organizationId: "org_alpha",
        receiptId: "email_receipt_visible",
        filename: "logo.png",
        detectedMime: "image/png",
        sizeBytes: 12,
        sha256: "a".repeat(64),
        scanState: "clean",
        decodeState: "decoded",
        relevance: "signature-or-boilerplate",
        createdAt: base.createdAt,
      });
      await store.saveEmailIntake({ ...(await store.getEmailIntakeDetail("org_alpha", "email_intake_visible"))!.intake, attachmentIds: ["email_attachment_review"] });
      const updated = await store.setEmailAttachmentRelevance({ organizationId: "org_alpha", intakeId: "email_intake_visible", attachmentId: "email_attachment_review", relevance: "incident-evidence", actor: "oidc:test:admin" });
      expect(updated).toMatchObject({ relevance: "signature-or-boilerplate", operatorRelevance: "incident-evidence" });
      const projected = projectEmailIncidents({
        intake: (await store.getEmailIntakeDetail("org_alpha", "email_intake_visible"))!.intake,
        receipt: { id: "email_receipt_visible" },
        issue: {
          id: "email_issue_review",
          category: "bug-backend",
          confidence: 0.99,
          rationale: "The attachment is evidence.",
          title: "Broken report",
          summary: "The report does not load.",
          targetId: "acme/app",
          sourceSpans: [{ start: 0, end: 10 }],
          attachments: [],
        },
        repositorySlug: "acme/app",
      });
      const saved = await store.createEmailIncident(projected);
      await store.saveEmailIntake({
        ...(await store.getEmailIntakeDetail("org_alpha", "email_intake_visible"))!.intake,
        incidentIds: [saved.incident.id],
      });
      expect(await store.getIncidentEmailEvidenceAttachments(
        "org_alpha",
        saved.incident.id,
      )).toEqual([expect.objectContaining({ id: "email_attachment_review" })]);
      await expect(store.setEmailAttachmentRelevance({ organizationId: "org_other", intakeId: "email_intake_visible", attachmentId: "email_attachment_review", relevance: "incident-evidence", actor: "oidc:test:admin" })).resolves.toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
