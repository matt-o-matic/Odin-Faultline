import { randomUUID } from "node:crypto";
import {
  EmailAdapterIdSchema,
  EmailAccountStateSchema,
  EmailCredentialRecordSchema,
  EmailDeliveryReceiptSchema,
  EmailAttachmentRecordSchema,
  EmailConversationRecordSchema,
  EmailIntakeRecordSchema,
  EmailFilterAssessmentSchema,
  EmailIntakeReviewItemSchema,
  fingerprintError,
  IncidentSchema,
  EmailReprocessJobSchema,
  RepositoryDesiredStateSchema,
  type EmailAccountConfig,
  type EmailAccountState,
  type EmailAttachmentRecord,
  type EmailConversationRecord,
  type EmailCredentialRecord,
  type EmailDeliveryReceipt,
  type EmailIntakeRecord,
  type EmailFilterAssessment,
  type EmailIntakeReviewItem,
  type EmailReprocessJob,
  type Incident,
  type IncidentEmailSourceResponse,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  desiredStateFor,
  normalizeData,
  recordErrorInDocument,
} from "./store-data.js";
import { encryptEmailCredential, OAUTH_PENDING_SECRET } from "./email-intake/email-credentials.js";
import { decryptEmailCredential } from "./email-intake/email-credentials.js";
import { deliveryKeys, sameDeliveryIdentity } from "./email-intake/email-dedupe.js";
import { applyEmailSemanticDedupeToDocument, refreshEmailIncidentsFromClassification, type EmailSemanticDedupeResult } from "./email-intake/email-incidents.js";

export interface EmailCredentialWrite {
  id: string;
  adapterId: EmailCredentialRecord["adapterId"];
  identity: string;
  secret: string;
}

export interface EmailCredentialSummary {
  id: string;
  adapterId: EmailCredentialRecord["adapterId"];
  identity: string;
  createdAt: string;
  updatedAt: string;
  revokedAt?: string;
  lastVerifiedAt?: string;
}

export class EmailIntakeStore {
  constructor(
    private readonly context: StoreContext,
    private readonly credentialKey?: string,
  ) {}

  listDueAccountRefs(observedAt = new Date().toISOString()) {
    return this.context.listDueEmailAccountRefs(observedAt);
  }

  listPendingReclassificationRefs() {
    return this.context.listPendingEmailReclassificationRefs();
  }

  async listConfiguration(organizationId: string, options?: { includeRuntimeDetails?: boolean }): Promise<{
    revisionId: string;
    accounts: EmailAccountConfig[];
    filters: NonNullable<ReturnType<typeof desiredStateFor>["configuration"]["emailIngestion"]>["filters"];
    repositories: ReturnType<typeof desiredStateFor>["configuration"]["repositories"];
    confidenceThreshold: number;
    attachmentLimits: NonNullable<ReturnType<typeof desiredStateFor>["configuration"]["emailIngestion"]>["attachmentLimits"];
    states: EmailAccountState[];
    credentials: EmailCredentialSummary[];
  }> {
    const includeRuntimeDetails = options?.includeRuntimeDetails ?? true;
    const [desiredStateDocument, runtimeData] = await Promise.all([
      this.context.findLatestDesiredState(organizationId),
      includeRuntimeDetails
        ? this.context.read({ organizationId, collections: ["emailAccountStates", "emailCredentials"] })
        : Promise.resolve(undefined),
    ]);
    const parsedDesiredState = RepositoryDesiredStateSchema.safeParse(desiredStateDocument);
    const desiredState = parsedDesiredState.success
      && parsedDesiredState.data.organizationId === organizationId
      ? parsedDesiredState.data
      : desiredStateFor(await this.context.read({ organizationId, collections: ["repositoryDesiredStates"] }), organizationId);
    const configuration = desiredState.configuration.emailIngestion;
    return {
      revisionId: desiredState.revisionId,
      accounts: configuration?.accounts ?? [],
      filters: configuration?.filters ?? [],
      repositories: desiredState.configuration.repositories,
      confidenceThreshold: configuration?.confidenceThreshold ?? 0.65,
      attachmentLimits: configuration?.attachmentLimits ?? {
        maxAttachmentBytes: 20 * 1024 * 1024,
        maxMessageBytes: 50 * 1024 * 1024,
        maxMimeParts: 50,
        maxPdfPages: 100,
        maxSpreadsheetCells: 50_000,
        maxDecodedTextBytes: 2 * 1024 * 1024,
      },
      states: runtimeData?.emailAccountStates ?? [],
      credentials: runtimeData?.emailCredentials.map(redactCredential) ?? [],
    };
  }

  async saveCredential(input: EmailCredentialWrite, organizationId: string, actor: string): Promise<EmailCredentialSummary> {
    if (!this.credentialKey) throw new Error("Email credential encryption is not configured.");
    if (input.secret.length === 0 && input.adapterId === "imap") throw new Error("IMAP credential secret is required.");
    if (Buffer.byteLength(input.secret, "utf8") > 32_768) throw new Error("Email credential secret exceeds the configured bound.");
    if (input.identity.length === 0 || input.identity.length > 320) throw new Error("Email credential identity exceeds the configured bound.");
    const adapterId = EmailAdapterIdSchema.parse(input.adapterId);
    const now = new Date().toISOString();
    const existing = await this.context.read({ organizationId, collections: ["emailCredentials"] });
    const previous = existing.emailCredentials.find((credential) => credential.id === input.id);
    const record = EmailCredentialRecordSchema.parse({
      organizationId,
      id: input.id,
      adapterId,
      identity: input.identity,
      ciphertext: encryptEmailCredential(input.secret || OAUTH_PENDING_SECRET, this.credentialKey, {
        organizationId,
        credentialId: input.id,
        adapterId,
      }),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      revokedAt: undefined,
      lastVerifiedAt: undefined,
    });
    const saved = await this.context.mutate((data) => {
      data.emailCredentials = data.emailCredentials.filter((candidate) => candidate.id !== record.id);
      data.emailCredentials.push(record);
      appendAudit(data, {
        organizationId,
        actor,
        action: "email-credential.save",
        targetType: "email-credential",
        targetId: record.id,
        reason: "Mailbox credential replaced; secret remains encrypted and write-only.",
        outcome: "succeeded",
      });
      return redactCredential(record);
    }, {
      organizationId,
      collections: ["emailCredentials", "audits"],
      locks: [{ collection: "emailCredentials", ids: [record.id] }],
      appendOnlyCollections: ["audits"],
    });
    return saved;
  }

  async revokeCredential(id: string, organizationId: string, actor: string): Promise<EmailCredentialSummary | undefined> {
    return this.context.mutate((data) => {
      const record = data.emailCredentials.find((candidate) => candidate.organizationId === organizationId && candidate.id === id);
      if (!record) return undefined;
      record.revokedAt = new Date().toISOString();
      record.updatedAt = record.revokedAt;
      appendAudit(data, {
        organizationId,
        actor,
        action: "email-credential.revoke",
        targetType: "email-credential",
        targetId: id,
        reason: "Mailbox credential revoked.",
        outcome: "succeeded",
      });
      return redactCredential(record);
    }, {
      organizationId,
      collections: ["emailCredentials", "audits"],
      locks: [{ collection: "emailCredentials", ids: [id] }],
      appendOnlyCollections: ["audits"],
    });
  }

  async markCredentialVerified(id: string, organizationId: string): Promise<EmailCredentialSummary | undefined> {
    return this.context.mutate((data) => {
      const record = data.emailCredentials.find((candidate) => candidate.organizationId === organizationId && candidate.id === id && !candidate.revokedAt);
      if (!record) return undefined;
      record.lastVerifiedAt = new Date().toISOString();
      record.updatedAt = record.lastVerifiedAt;
      return redactCredential(record);
    }, { organizationId, collections: ["emailCredentials"], locks: [{ collection: "emailCredentials", ids: [id] }] });
  }

  async resetAccountHealth(organizationId: string, accountId: string): Promise<EmailAccountState | undefined> {
    const now = new Date().toISOString();
    return this.context.mutate((data) => {
      const current = data.emailAccountStates.find((candidate) =>
        candidate.organizationId === organizationId && candidate.accountId === accountId,
      );
      if (!current) return undefined;
      const next = EmailAccountStateSchema.parse({
        ...current,
        health: {
          state: "healthy",
          consecutiveFailures: 0,
          lastCheckedAt: now,
          ...(current.health.lastSuccessfulPollAt
            ? { lastSuccessfulPollAt: current.health.lastSuccessfulPollAt }
            : {}),
        },
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        updatedAt: now,
      });
      data.emailAccountStates = data.emailAccountStates.filter((candidate) =>
        candidate.organizationId !== organizationId || candidate.accountId !== accountId,
      );
      data.emailAccountStates.push(next);
      return next;
    }, {
      organizationId,
      collections: ["emailAccountStates"],
      locks: [{ collection: "emailAccountStates", ids: [accountId] }],
    });
  }

  async saveAccountState(
    state: EmailAccountState,
    expectedLeaseOwner?: string,
    now = new Date().toISOString(),
  ): Promise<EmailAccountState | undefined> {
    const parsed = EmailAccountStateSchema.parse(state);
    return this.context.mutate((data) => {
      const current = data.emailAccountStates.find((candidate) =>
        candidate.organizationId === parsed.organizationId
        && candidate.accountId === parsed.accountId,
      );
      if (expectedLeaseOwner && (
        current?.leaseOwner !== expectedLeaseOwner
        || !current.leaseExpiresAt
        || Date.parse(current.leaseExpiresAt) <= Date.parse(now)
      )) return undefined;
      data.emailAccountStates = data.emailAccountStates.filter((candidate) => candidate.organizationId !== parsed.organizationId || candidate.accountId !== parsed.accountId);
      data.emailAccountStates.push(parsed);
      return parsed;
    }, { organizationId: parsed.organizationId, collections: ["emailAccountStates"], locks: [{ collection: "emailAccountStates", ids: [parsed.accountId] }] });
  }

  async claimAccountLease(input: {
    organizationId: string;
    accountId: string;
    owner: string;
    leaseSeconds: number;
    now?: string;
  }): Promise<EmailAccountState | undefined> {
    const now = input.now ?? new Date().toISOString();
    const expiresAt = new Date(Date.parse(now) + Math.max(5, Math.min(300, input.leaseSeconds)) * 1_000).toISOString();
    return this.context.mutate((data) => {
      const current = data.emailAccountStates.find((candidate) => candidate.organizationId === input.organizationId && candidate.accountId === input.accountId);
      if (current?.leaseExpiresAt && current.leaseExpiresAt > now && current.leaseOwner !== input.owner) return undefined;
      const next = EmailAccountStateSchema.parse({
        ...(current ?? {
          organizationId: input.organizationId,
          accountId: input.accountId,
          health: { state: "unknown", consecutiveFailures: 0 },
          updatedAt: now,
        }),
        leaseOwner: input.owner,
        leaseExpiresAt: expiresAt,
        updatedAt: now,
      });
      data.emailAccountStates = data.emailAccountStates.filter((candidate) => candidate.organizationId !== input.organizationId || candidate.accountId !== input.accountId);
      data.emailAccountStates.push(next);
      return next;
    }, {
      organizationId: input.organizationId,
      collections: ["emailAccountStates"],
      locks: [{ collection: "emailAccountStates", ids: [input.accountId] }],
    });
  }

  async getWorkerCredential(organizationId: string, credentialId: string): Promise<{ adapterId: EmailCredentialRecord["adapterId"]; identity: string; secret: string } | undefined> {
    if (!this.credentialKey) throw new Error("Email credential encryption is not configured.");
    const parsed = EmailCredentialRecordSchema.safeParse(
      await this.context.findEmailCredentialById(organizationId, credentialId),
    );
    if (!parsed.success || parsed.data.organizationId !== organizationId || parsed.data.revokedAt) return undefined;
    const record = parsed.data;
    return {
      adapterId: record.adapterId,
      identity: record.identity,
      secret: decryptEmailCredential(record.ciphertext, this.credentialKey, {
        organizationId,
        credentialId: record.id,
        adapterId: record.adapterId,
      }),
    };
  }

  async saveDeliveryReceipt(receipt: EmailDeliveryReceipt): Promise<EmailDeliveryReceipt> {
    const parsed = EmailDeliveryReceiptSchema.parse(receipt);
    return this.context.mutate((data) => {
      data.emailDeliveryReceipts = data.emailDeliveryReceipts.filter((candidate) => candidate.organizationId !== parsed.organizationId || candidate.id !== parsed.id);
      data.emailDeliveryReceipts.push(parsed);
      return parsed;
    }, { organizationId: parsed.organizationId, collections: ["emailDeliveryReceipts"], locks: [{ collection: "emailDeliveryReceipts", ids: [parsed.id] }] });
  }

  /** Durable stage-one check-and-record. The transaction lock covers all
   * delivery receipts so two broker instances cannot classify the same
   * delivery concurrently. */
  async recordEmailDelivery(
    receipt: EmailDeliveryReceipt,
    leaseOwner = "",
    now = new Date().toISOString(),
    accountLeaseExpiresAt?: string,
  ): Promise<EmailDeliveryReceipt> {
    const parsed = EmailDeliveryReceiptSchema.parse(receipt);
    const owner = leaseOwner.trim();
    const nowMs = Date.parse(now);
    const requestedLeaseExpiry = accountLeaseExpiresAt
      ? Date.parse(accountLeaseExpiresAt)
      : Number.NaN;
    if (owner && (!Number.isFinite(nowMs)
      || !Number.isFinite(requestedLeaseExpiry)
      || requestedLeaseExpiry <= nowMs)) {
      throw new Error("Email account lease is not active for delivery processing.");
    }
    const leaseExpiresAt = owner
      ? new Date(Math.min(nowMs + 120_000, requestedLeaseExpiry)).toISOString()
      : undefined;
    return this.context.mutate((data) => {
      const same = data.emailDeliveryReceipts.find((candidate) => candidate.organizationId === parsed.organizationId && sameDeliveryIdentity(candidate.identity, parsed.identity));
      if (same) {
        if (owner && same.status === "received" && (!same.leaseExpiresAt || same.leaseExpiresAt <= now || same.leaseOwner === owner)) {
          const resumed = EmailDeliveryReceiptSchema.parse({ ...same, leaseOwner: owner, leaseExpiresAt });
          data.emailDeliveryReceipts = data.emailDeliveryReceipts.filter((candidate) => candidate.id !== same.id);
          data.emailDeliveryReceipts.push(resumed);
          return resumed;
        }
        if (same.status === "received" && same.leaseExpiresAt && same.leaseExpiresAt > now) return same;
        return EmailDeliveryReceiptSchema.parse({
          ...parsed,
          status: "duplicate",
          canonicalReceiptId: same.id,
        });
      }
      const keys = new Set(deliveryKeys(parsed.identity));
      const conflict = data.emailDeliveryReceipts.find((candidate) => candidate.organizationId === parsed.organizationId && deliveryKeys(candidate.identity).some((key) => keys.has(key)));
      if (conflict) {
        const result = EmailDeliveryReceiptSchema.parse({ ...parsed, status: "conflict", canonicalReceiptId: conflict.id });
        data.emailDeliveryReceipts.push(result);
        return result;
      }
      const result = EmailDeliveryReceiptSchema.parse({ ...parsed, status: "received", ...(owner ? { leaseOwner: owner, leaseExpiresAt } : {}) });
      data.emailDeliveryReceipts.push(result);
      return result;
    }, {
      organizationId: parsed.organizationId,
      collections: ["emailDeliveryReceipts"],
      locks: [{ collection: "emailDeliveryReceipts" }],
    });
  }

  async saveAttachment(attachment: EmailAttachmentRecord): Promise<EmailAttachmentRecord> {
    const parsed = EmailAttachmentRecordSchema.parse(attachment);
    return this.context.mutate((data) => {
      data.emailAttachments = data.emailAttachments.filter((candidate) => candidate.id !== parsed.id);
      data.emailAttachments.push(parsed);
      return parsed;
    }, { organizationId: parsed.organizationId, collections: ["emailAttachments"], locks: [{ collection: "emailAttachments", ids: [parsed.id] }] });
  }

  async saveConversation(conversation: EmailConversationRecord): Promise<EmailConversationRecord> {
    const parsed = EmailConversationRecordSchema.parse(conversation);
    return this.context.mutate((data) => {
      data.emailConversations = data.emailConversations.filter((candidate) => candidate.organizationId !== parsed.organizationId || candidate.accountId !== parsed.accountId || candidate.id !== parsed.id);
      data.emailConversations.push(parsed);
      return parsed;
    }, { organizationId: parsed.organizationId, collections: ["emailConversations"], locks: [{ collection: "emailConversations", ids: [`${parsed.accountId}:${parsed.id}`] }] });
  }

  async saveConversationActivity(input: {
    organizationId: string;
    accountId: string;
    conversationId: string;
    providerConversationId?: string;
    messageId?: string;
    deliveryId?: string;
    incidentIds: readonly string[];
    occurredAt: string;
  }): Promise<EmailConversationRecord> {
    return this.context.mutate((data) => {
      const existing = data.emailConversations.find((candidate) => candidate.organizationId === input.organizationId && candidate.accountId === input.accountId && candidate.id === input.conversationId);
      const activityKey = input.messageId ?? input.deliveryId;
      const alreadyRecorded = Boolean(activityKey && existing?.messageIds.includes(activityKey));
      const messageIds = [...new Set([...(existing?.messageIds ?? []), ...(activityKey ? [activityKey] : [])])].slice(-500);
      const linkedIncidentIds = [...new Set([...(existing?.linkedIncidentIds ?? []), ...input.incidentIds])].slice(-100);
      const record = EmailConversationRecordSchema.parse({
        id: input.conversationId,
        organizationId: input.organizationId,
        accountId: input.accountId,
        ...(input.providerConversationId ?? existing?.providerConversationId ? { providerConversationId: input.providerConversationId ?? existing?.providerConversationId } : {}),
        messageIds,
        linkedIncidentIds,
        lastActivityAt: alreadyRecorded ? existing!.lastActivityAt : input.occurredAt,
        activityCount: alreadyRecorded ? existing!.activityCount : (existing?.activityCount ?? 0) + 1,
      });
      data.emailConversations = data.emailConversations.filter((candidate) => candidate.organizationId !== input.organizationId || candidate.accountId !== input.accountId || candidate.id !== input.conversationId);
      data.emailConversations.push(record);
      return record;
    }, {
      organizationId: input.organizationId,
      collections: ["emailConversations"],
      locks: [{ collection: "emailConversations", ids: [`${input.accountId}:${input.conversationId}`] }],
    });
  }

  async saveIntake(intake: EmailIntakeRecord): Promise<EmailIntakeRecord> {
    const parsed = EmailIntakeRecordSchema.parse(intake);
    return this.context.mutate((data) => {
      data.emailIntakes = data.emailIntakes.filter((candidate) => candidate.id !== parsed.id);
      data.emailIntakes.push(parsed);
      return parsed;
    }, { organizationId: parsed.organizationId, collections: ["emailIntakes"], locks: [{ collection: "emailIntakes", ids: [parsed.id] }] });
  }

  async getIntakeByReceipt(
    organizationId: string,
    receiptId: string,
  ): Promise<EmailIntakeRecord | undefined> {
    const parsed = EmailIntakeRecordSchema.safeParse(
      await this.context.findEmailIntakeByReceipt(organizationId, receiptId),
    );
    return parsed.success && parsed.data.organizationId === organizationId
      ? parsed.data
      : undefined;
  }

  async saveFilterAssessment(
    organizationId: string,
    intakeId: string,
    assessment: EmailFilterAssessment,
    actor?: string,
  ): Promise<EmailIntakeRecord | undefined> {
    const parsed = EmailFilterAssessmentSchema.parse(assessment);
    return this.context.mutate((data) => {
      const intake = data.emailIntakes.find((candidate) =>
        candidate.organizationId === organizationId && candidate.id === intakeId);
      if (!intake) return undefined;
      const previousMatchCount = intake.filterAssessment?.matches.length ?? 0;
      intake.filterAssessment = parsed;
      intake.status = parsed.matches.length
        ? intake.status === "unmatched" ? "pending" : intake.status
        : "unmatched";
      intake.failureReason = parsed.matches.length
        ? intake.failureReason === "routing-filter-unmatched" ? undefined : intake.failureReason
        : "routing-filter-unmatched";
      intake.updatedAt = parsed.evaluatedAt;
      if (actor) {
        appendAudit(data, {
          organizationId,
          actor,
          action: "email-intake.filters-rerun",
          targetType: "email-intake",
          targetId: intakeId,
          reason: `Routing matches changed from ${previousMatchCount} to ${parsed.matches.length}.`,
          outcome: "succeeded",
        });
      }
      return EmailIntakeRecordSchema.parse(intake);
    }, {
      organizationId,
      collections: ["emailIntakes", "audits"],
      locks: [{ collection: "emailIntakes", ids: [intakeId] }],
      appendOnlyCollections: ["audits"],
    });
  }

  async setAttachmentRelevance(input: {
    organizationId: string;
    intakeId: string;
    attachmentId: string;
    relevance: "incident-evidence" | "signature-or-boilerplate";
    reason?: string;
    actor: string;
  }): Promise<EmailAttachmentRecord | undefined> {
    return this.context.mutate((data) => {
      const intake = data.emailIntakes.find((candidate) =>
        candidate.organizationId === input.organizationId && candidate.id === input.intakeId);
      const attachment = data.emailAttachments.find((candidate) =>
        candidate.organizationId === input.organizationId && candidate.id === input.attachmentId);
      if (!intake?.attachmentIds.includes(input.attachmentId) || !attachment) return undefined;
      const now = new Date().toISOString();
      const previous = attachment.operatorRelevance ?? attachment.relevance ?? "unclassified";
      attachment.operatorRelevance = input.relevance;
      attachment.operatorRelevanceReason = input.reason?.trim().slice(0, 1_000) || "Corrected during intake review";
      attachment.operatorRelevanceUpdatedAt = now;
      attachment.operatorRelevanceUpdatedBy = input.actor.slice(0, 240);
      appendAudit(data, {
        organizationId: input.organizationId,
        actor: input.actor,
        action: "email-attachment.relevance",
        targetType: "email-attachment",
        targetId: input.attachmentId,
        reason: `${previous} -> ${input.relevance}`,
        outcome: "succeeded",
      });
      return EmailAttachmentRecordSchema.parse(attachment);
    }, {
      organizationId: input.organizationId,
      collections: ["emailIntakes", "emailAttachments", "audits"],
      locks: [
        { collection: "emailIntakes", ids: [input.intakeId] },
        { collection: "emailAttachments", ids: [input.attachmentId] },
      ],
      appendOnlyCollections: ["audits"],
    });
  }

  async getIntakeDetail(organizationId: string, intakeId: string): Promise<{
    intake: EmailIntakeRecord;
    attachments: EmailAttachmentRecord[];
    conversation?: EmailConversationRecord;
  } | undefined> {
    const data = await this.context.read({ organizationId, collections: ["emailIntakes", "emailAttachments", "emailConversations"] });
    const intake = data.emailIntakes.find((candidate) => candidate.organizationId === organizationId && candidate.id === intakeId);
    if (!intake) return undefined;
    return {
      intake,
      attachments: data.emailAttachments.filter((candidate) => candidate.organizationId === organizationId && intake.attachmentIds.includes(candidate.id)),
      conversation: intake.conversationId ? data.emailConversations.find((candidate) => candidate.organizationId === organizationId && candidate.accountId === intake.accountId && candidate.id === intake.conversationId) : undefined,
    };
  }

  async getIncidentEvidenceAttachments(
    organizationId: string,
    incidentId: string,
  ): Promise<EmailAttachmentRecord[] | undefined> {
    const value = await this.context.findIncidentEmailEvidence(
      organizationId,
      incidentId,
    );
    if (typeof value !== "object" || value === null) return undefined;
    const candidate = value as Record<string, unknown>;
    const incident = IncidentSchema.safeParse(candidate.incident);
    const intake = EmailIntakeRecordSchema.safeParse(candidate.intake);
    const email = incident.success ? incident.data.email : undefined;
    if (
      !incident.success
      || !intake.success
      || incident.data.organizationId !== organizationId
      || intake.data.organizationId !== organizationId
      || email?.intakeId !== intake.data.id
      || !intake.data.incidentIds.includes(incidentId)
    ) return undefined;
    const attachments = Array.isArray(candidate.attachments)
      ? candidate.attachments.flatMap((attachment) => {
          const parsed = EmailAttachmentRecordSchema.safeParse(attachment);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    const byId = new Map(attachments
      .filter((attachment) =>
        (attachment.operatorRelevance ?? attachment.relevance) === "incident-evidence")
      .map((attachment) => [attachment.id, attachment]));
    return intake.data.attachmentIds.flatMap((id) => {
      const attachment = byId.get(id);
      return attachment ? [attachment] : [];
    });
  }

  /**
   * The original message behind an email incident: sender, date, subject,
   * message ids, and how it was split. Undefined for non-email incidents or
   * an intake that does not own this incident.
   */
  async getIncidentEmailSource(
    organizationId: string,
    incidentId: string,
  ): Promise<Omit<IncidentEmailSourceResponse, "links"> | undefined> {
    const value = await this.context.findIncidentEmailEvidence(organizationId, incidentId);
    if (typeof value !== "object" || value === null) return undefined;
    const candidate = value as Record<string, unknown>;
    const incident = IncidentSchema.safeParse(candidate.incident);
    const intake = EmailIntakeRecordSchema.safeParse(candidate.intake);
    if (
      !incident.success
      || !intake.success
      || incident.data.organizationId !== organizationId
      || intake.data.organizationId !== organizationId
      || incident.data.email?.intakeId !== intake.data.id
      || !intake.data.incidentIds.includes(incidentId)
    ) return undefined;
    const receipt = EmailDeliveryReceiptSchema.safeParse(candidate.receipt);
    const identity = receipt.success ? receipt.data.identity : undefined;
    const configuration = await this.listConfiguration(organizationId, { includeRuntimeDetails: false });
    const account = configuration.accounts.find((entry) => entry.id === intake.data.accountId);
    return {
      intakeId: intake.data.id,
      accountId: intake.data.accountId,
      ...(account
        ? {
            adapterId: account.adapterId,
            mailbox: "mailbox" in account ? account.mailbox : account.label,
          }
        : {}),
      sender: intake.data.sender,
      recipients: intake.data.recipients,
      subject: intake.data.subject,
      receivedAt: intake.data.receivedAt ?? (receipt.success ? receipt.data.receivedAt : undefined),
      ...(identity?.messageId ? { messageId: identity.messageId } : {}),
      ...(identity?.providerMessageId ? { providerMessageId: identity.providerMessageId } : {}),
      incidentCount: intake.data.incidentIds.length,
      issueCount: intake.data.issues.length,
    };
  }

  async overrideIntake(organizationId: string, intakeId: string, actor: string, reason: string): Promise<EmailIntakeRecord | undefined> {
    return this.context.mutate((data) => {
      const intake = data.emailIntakes.find((candidate) => candidate.organizationId === organizationId && candidate.id === intakeId);
      if (!intake) return undefined;
      const now = new Date().toISOString();
      intake.status = "overridden";
      intake.failureReason = reason.trim().slice(0, 2_000) || "Administrator override";
      intake.updatedAt = now;
      appendAudit(data, { organizationId, actor, action: "email-intake.override", targetType: "email-intake", targetId: intakeId, reason: intake.failureReason, outcome: "succeeded" });
      return intake;
    }, { organizationId, collections: ["emailIntakes", "audits"], locks: [{ collection: "emailIntakes", ids: [intakeId] }], appendOnlyCollections: ["audits"] });
  }

  async attachConversationUpdate(organizationId: string, accountId: string, conversationId: string, incidentId: string, intakeId: string): Promise<boolean> {
    return this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) => candidate.organizationId === organizationId && candidate.id === incidentId);
      const intake = data.emailIntakes.find((candidate) => candidate.organizationId === organizationId && candidate.id === intakeId);
      const conversation = data.emailConversations.find((candidate) => candidate.organizationId === organizationId && candidate.accountId === accountId && candidate.id === conversationId);
      if (!incident || !intake || !conversation || intake.organizationId !== organizationId || intake.accountId !== accountId || intake.conversationId !== conversationId || !conversation.linkedIncidentIds.includes(incidentId)) return false;
      const detail = `${intake.id} · ${intake.subject}`.slice(0, 240);
      if (incident.timeline.some((entry) => entry.label === "Email conversation update" && entry.detail === detail)) return true;
      incident.timeline.unshift({ id: randomUUID(), at: new Date().toISOString(), kind: "observed", label: "Email conversation update", detail });
      incident.timeline = incident.timeline.slice(0, 60);
      return true;
    }, { organizationId, collections: ["incidents", "emailIntakes", "emailConversations"], locks: [{ collection: "incidents", ids: [incidentId] }, { collection: "emailConversations", ids: [`${accountId}:${conversationId}`] }] });
  }

  async linkEmailIncidentOccurrence(organizationId: string, incidentId: string, intakeId: string): Promise<boolean> {
    return this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) => candidate.organizationId === organizationId && candidate.id === incidentId);
      const intake = data.emailIntakes.find((candidate) => candidate.organizationId === organizationId && candidate.id === intakeId);
      if (!incident || !intake) return false;
      if (intake.incidentIds.includes(incident.id)) return true;
      const now = new Date().toISOString();
      incident.timeline.unshift({ id: randomUUID(), at: now, kind: "observed", label: "Email delivery matched existing incident", detail: `${intake.id} · ${intake.subject}`.slice(0, 240) });
      incident.timeline = incident.timeline.slice(0, 60);
      intake.incidentIds = [...new Set([...intake.incidentIds, incident.id])].slice(0, 10);
      intake.updatedAt = now;
      return true;
    }, { organizationId, collections: ["incidents", "emailIntakes"], locks: [{ collection: "incidents", ids: [incidentId] }, { collection: "emailIntakes", ids: [intakeId] }] });
  }

  async createEmailIncident(incident: Incident): Promise<{ incident: Incident; created: boolean }> {
    return this.context.mutateIncidentIngestion({
      organizationId: incident.organizationId,
      fingerprint: fingerprintError(incident.error),
      repositorySlug: incident.error.repository?.slug,
      service: incident.error.service,
      environment: incident.error.environment,
      email: {
        receiptId: incident.email?.receiptId,
        issueId: incident.email?.issueId,
      },
    }, (data, pendingTriageCount) => {
      if (incident.organizationId !== incident.error.organizationId) throw new Error("Email incident tenant mismatch.");
      const priorProjection = data.incidents.find((candidate) =>
        candidate.organizationId === incident.organizationId
        && candidate.origin === "email"
        && candidate.email?.receiptId === incident.email?.receiptId
        && candidate.email?.issueId === incident.email?.issueId,
      );
      if (priorProjection) {
        const related = [priorProjection];
        if (priorProjection.duplicateOfIncidentId) {
          const primary = data.incidents.find((candidate) =>
            candidate.organizationId === incident.organizationId
            && candidate.id === priorProjection.duplicateOfIncidentId
            && candidate.origin === "email"
            && candidate.email?.intakeId === incident.email?.intakeId
            && candidate.email?.receiptId === incident.email?.receiptId);
          if (primary) related.push(primary);
        }
        const now = new Date().toISOString();
        for (const existing of related) {
          const changed = JSON.stringify(existing.email) !== JSON.stringify(incident.email)
            || existing.title !== incident.title;
          existing.email = incident.email;
          existing.title = incident.title;
          existing.error = incident.error;
          existing.severity = incident.severity;
          existing.priority = incident.priority;
          if (changed) {
            existing.timeline.unshift({
              id: randomUUID(),
              at: now,
              kind: "status",
              label: "Email classification refreshed",
              detail: "Incident evidence and classifier metadata were reconciled from the source email.",
            });
            existing.timeline = existing.timeline.slice(0, 60);
          }
        }
        return { incident: priorProjection, created: false };
      }
      const result = recordErrorInDocument(data, incident.error, 24 * 60, {
        correlationId: incident.correlationId,
        traceId: incident.traceId,
      }, this.context.tenantLimits.pendingTriage, pendingTriageCount);
      if (result.created) {
        // Preserve the standard fingerprint/occurrence/triage construction,
        // then enrich the newly-created document with the email projection.
        result.incident.title = incident.title;
        result.incident.error = incident.error;
        result.incident.severity = incident.severity;
        result.incident.priority = incident.priority;
        result.incident.origin = "email";
        result.incident.email = incident.email;
        result.incident.timeline = incident.timeline;
      }
      return result;
    });
  }

  async listIntakes(organizationId: string, limit = 100): Promise<EmailIntakeRecord[]> {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const intakes = this.context.backend.listEmailIntakeDocuments
      ? normalizeData({
          emailIntakes: await this.context.backend.listEmailIntakeDocuments(
            organizationId,
            boundedLimit,
            false,
          ),
        }, organizationId, false).emailIntakes
      : (await this.context.read({ organizationId, collections: ["emailIntakes"] })).emailIntakes;
    return intakes
      .filter((intake) => intake.organizationId === organizationId)
      .sort(compareEmailReceivedNewest)
      .slice(0, boundedLimit)
      .map((intake) => ({
        ...intake,
        // The list is for triage navigation, not full raw-mail review. Keep
        // response size bounded; the authorized detail route is explicit.
        normalizedBody: intake.normalizedBody.slice(0, 2_000),
        authoredContribution: intake.authoredContribution.slice(0, 2_000),
      }));
  }

  async listReviewIntakes(organizationId: string, limit = 100): Promise<EmailIntakeReviewItem[]> {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const intakes = this.context.backend.listEmailIntakeDocuments
      ? normalizeData({
          emailIntakes: await this.context.backend.listEmailIntakeDocuments(
            organizationId,
            boundedLimit,
            true,
          ),
        }, organizationId, false).emailIntakes
      : (await this.context.read({ organizationId, collections: ["emailIntakes"] })).emailIntakes;
    return intakes
      .filter((intake) => intake.organizationId === organizationId && intake.status !== "unmatched")
      .sort(compareEmailReceivedNewest)
      .slice(0, boundedLimit)
      .map((intake) => EmailIntakeReviewItemSchema.parse({
        id: intake.id,
        accountId: intake.accountId,
        sender: intake.sender,
        subject: intake.subject,
        recipientRole: intake.recipientRole,
        disposition: intake.disposition,
        status: intake.status,
        ...(intake.receivedAt ? { receivedAt: intake.receivedAt } : {}),
        firstSeenAt: intake.createdAt,
        updatedAt: intake.updatedAt,
        issueCount: intake.issues.length,
        attachmentCount: intake.attachmentIds.length,
        incidentIds: intake.incidentIds,
        targets: intake.filterAssessment?.matches.map((match) => ({
          id: match.targetId,
          label: match.label,
          repositorySlug: match.repositorySlug,
        })) ?? [...new Set(intake.issues.map((issue) => issue.targetId))].map((targetId) => ({
          id: targetId,
          label: targetId,
          repositorySlug: targetId,
        })).filter((target) => /^[\w.-]+\/[\w.-]+$/u.test(target.repositorySlug)),
      }));
  }

  async saveReprocessJob(job: EmailReprocessJob): Promise<EmailReprocessJob> {
    const parsed = EmailReprocessJobSchema.parse(job);
    return this.context.mutate((data) => {
      data.emailReprocessJobs = data.emailReprocessJobs.filter((candidate) =>
        candidate.organizationId !== parsed.organizationId || candidate.id !== parsed.id);
      data.emailReprocessJobs.push(parsed);
      return parsed;
    }, {
      organizationId: parsed.organizationId,
      collections: ["emailReprocessJobs"],
      locks: [{ collection: "emailReprocessJobs", ids: [parsed.id] }],
    });
  }

  async getReprocessJob(organizationId: string, jobId: string): Promise<EmailReprocessJob | undefined> {
    const parsed = EmailReprocessJobSchema.safeParse(
      await this.context.findEmailReprocessJobById(organizationId, jobId),
    );
    return parsed.success && parsed.data.organizationId === organizationId
      ? parsed.data
      : undefined;
  }

  async listReprocessJobs(organizationId: string): Promise<EmailReprocessJob[]> {
    const data = await this.context.read({ organizationId, collections: ["emailReprocessJobs"] });
    return data.emailReprocessJobs
      .filter((candidate) => candidate.organizationId === organizationId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, 100);
  }

  async applySemanticDedupe(
    incidentId: string,
    assessment: EmailSemanticDedupeResult,
    organizationId: string,
  ): Promise<{ suppressPromotion: boolean; linkedPrimaryId?: string } | undefined> {
    return this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) => candidate.id === incidentId && candidate.organizationId === organizationId && candidate.origin === "email");
      if (!incident) return undefined;
      if (incident.clusterAssessment) {
        return {
          suppressPromotion: Boolean(incident.duplicateOfIncidentId),
          ...(incident.duplicateOfIncidentId
            ? { linkedPrimaryId: incident.duplicateOfIncidentId }
            : {}),
        };
      }
      return applyEmailSemanticDedupeToDocument(data, incident, assessment);
    }, {
      organizationId,
      collections: ["incidents", "jobs"],
      locks: [{ collection: "incidents" }, { collection: "jobs" }],
    });
  }

  /** Remap incidents stranded on superseded issue ids after a
   * reclassification rewrote the intake's issue candidates, regenerating
   * their classifier-derived metadata from the current issue list. */
  async refreshIncidentsForIntake(
    organizationId: string,
    intakeId: string,
  ): Promise<{ refreshedIncidentIds: string[] } | undefined> {
    return this.context.mutate((data) => {
      const intake = data.emailIntakes.find((candidate) => candidate.organizationId === organizationId && candidate.id === intakeId);
      if (!intake) return undefined;
      const result = refreshEmailIncidentsFromClassification(data, intake, new Date().toISOString());
      if (result.refreshedIncidentIds.length) {
        intake.issueIncidentIds = result.issueIncidentIds;
        intake.updatedAt = new Date().toISOString();
      }
      return { refreshedIncidentIds: result.refreshedIncidentIds };
    }, {
      organizationId,
      collections: ["incidents", "emailIntakes"],
      locks: [{ collection: "incidents" }, { collection: "emailIntakes", ids: [intakeId] }],
    });
  }
}

function compareEmailReceivedNewest(
  left: Pick<EmailIntakeRecord, "receivedAt">,
  right: Pick<EmailIntakeRecord, "receivedAt">,
): number {
  if (left.receivedAt && right.receivedAt)
    return right.receivedAt.localeCompare(left.receivedAt);
  if (left.receivedAt) return -1;
  if (right.receivedAt) return 1;
  return 0;
}

function redactCredential(record: EmailCredentialRecord): EmailCredentialSummary {
  return {
    id: record.id,
    adapterId: record.adapterId,
    identity: record.identity,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    revokedAt: record.revokedAt,
    lastVerifiedAt: record.lastVerifiedAt,
  };
}
