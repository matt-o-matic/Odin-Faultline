import { createHash } from "node:crypto";
import {
  EmailAttachmentRecordSchema,
  EmailClassifierResultSchema,
  EmailDeliveryReceiptSchema,
  EmailIntakeRecordSchema,
  type EmailAttachmentLimits,
  type EmailAttachmentRecord,
  type EmailClassifierResult,
  type EmailDeliveryIdentity,
  type EmailDeliveryReceipt,
  type EmailFilter,
  type EmailIntakeRecord,
  type Incident,
} from "@faultline/contracts";
import type { AdapterMessage } from "./email-adapters.js";
import {
  decodeCleanAttachmentAsync,
  normalizeEmailMessage,
  normalizeEmailMessageAsync,
  validateAttachmentForStorage,
  type NormalizedEmail,
} from "./email-normalize.js";
import {
  collectAllowedEmailTargets,
  type EmailFilterInput,
  type ResolvedEmailTarget,
} from "./email-filters.js";
import { deliveryIdentityFromRaw } from "./email-dedupe.js";
import { validateClassifierForProjection } from "./email-incidents.js";

export interface ScannedAttachment {
  state: "clean" | "infected" | "failed";
  retryable?: boolean;
  signature?: string;
  reason?: string;
}

export interface EmailPipelineDependencies {
  organizationId: string;
  accountId: string;
  filters: readonly EmailFilter[];
  attachmentLimits: EmailAttachmentLimits;
  resolveTarget(target: EmailFilter["target"]): ResolvedEmailTarget | undefined;
  scanAttachment(
    bytes: Uint8Array,
    filename: string,
  ): Promise<ScannedAttachment>;
  classify(input: {
    normalized: NormalizedEmail;
    targets: readonly ResolvedEmailTarget[];
    cleanAttachments: NormalizedEmail["attachments"];
    allowedConversationIncidentIds: readonly string[];
  }): Promise<EmailClassifierResult>;
  /** Atomically records a delivery receipt and returns its durable decision. */
  recordDelivery(
    receipt: EmailDeliveryReceipt,
    leaseOwner?: string,
    now?: string,
    leaseExpiresAt?: string,
  ): Promise<EmailDeliveryReceipt>;
  persistReceipt?(receipt: EmailDeliveryReceipt): Promise<void>;
  persistAttachment?(attachment: EmailAttachmentRecord): Promise<void>;
  persistCleanAttachment?(input: {
    record: EmailAttachmentRecord;
    bytes: Uint8Array;
    decodedText?: string;
  }): Promise<{ artifactId: string; decodedArtifactId?: string }>;
  persistIntake?(intake: EmailIntakeRecord): Promise<void>;
  getIntakeByReceipt?(
    receiptId: string,
  ): Promise<EmailIntakeRecord | undefined>;
  resolveConversationId?(input: {
    organizationId: string;
    accountId: string;
    providerConversationId?: string;
    messageId?: string;
    inReplyTo?: string;
    references: readonly string[];
  }): string | undefined;
  resolveAllowedConversationIncidentIds?(
    normalized: NormalizedEmail,
    targetRepositories: readonly string[],
  ): Promise<readonly string[]>;
  persistConversationActivity?(input: {
    organizationId: string;
    accountId: string;
    conversationId: string;
    providerConversationId?: string;
    messageId?: string;
    deliveryId?: string;
    incidentIds: readonly string[];
    occurredAt: string;
  }): Promise<void>;
  createIncident(input: {
    intake: EmailIntakeRecord;
    issue: EmailClassifierResult["issues"][number];
    target: ResolvedEmailTarget;
  }): Promise<
    Incident | { incident: Incident; skipSemanticDedupe: true } | undefined
  >;
  semanticDedupe(incidents: readonly Incident[]): Promise<void>;
  attachConversationUpdate?(
    intake: EmailIntakeRecord,
    incidentId: string,
  ): Promise<boolean | void>;
  allowedConversationIncidentIds?: readonly string[];
  deliveryLeaseOwner?: string;
  deliveryLeaseExpiresAt?: string;
  reprocessExisting?: boolean;
  confidenceThreshold?: number;
  classificationModel?: string;
  now?(): string;
  stageLog?: string[];
}

export type EmailPipelineResult =
  | { state: "duplicate"; receipt: EmailDeliveryReceipt }
  | {
      state: "unmatched";
      receipt: EmailDeliveryReceipt;
      intake: EmailIntakeRecord;
    }
  | {
      state: "pending";
      receipt: EmailDeliveryReceipt;
      intake: EmailIntakeRecord;
      reason: string;
    }
  | {
      state: "classified";
      receipt: EmailDeliveryReceipt;
      intake: EmailIntakeRecord;
      incidents: Incident[];
    };

export class EmailIntakePipeline {
  async process(
    message: AdapterMessage,
    identity: EmailDeliveryIdentity,
    dependencies: EmailPipelineDependencies,
  ): Promise<EmailPipelineResult> {
    if (
      identity.organizationId !== dependencies.organizationId ||
      identity.accountId !== dependencies.accountId
    ) {
      throw new Error(
        "Email delivery identity does not belong to the requested tenant/account.",
      );
    }
    const now = dependencies.now?.() ?? new Date().toISOString();
    const stage = (value: string) => dependencies.stageLog?.push(value);
    stage("delivery-dedupe");
    const deliveryIdentity = deliveryIdentityFromRaw({
      organizationId: dependencies.organizationId,
      accountId: dependencies.accountId,
      providerMessageId:
        identity.providerMessageId ?? message.providerMessageId,
      messageId: identity.messageId ?? message.messageId,
      senderIdentity: identity.senderIdentity ?? message.sender,
      raw: message.raw,
    });
    const receiptId = deterministicId(
      "email_receipt",
      dependencies.organizationId,
      dependencies.accountId,
      JSON.stringify(deliveryIdentity),
    );
    const provisionalReceipt = EmailDeliveryReceiptSchema.parse({
      id: receiptId,
      organizationId: dependencies.organizationId,
      identity: deliveryIdentity,
      receivedAt: now,
      status: "received",
    });
    let receipt = await dependencies.recordDelivery(
      provisionalReceipt,
      dependencies.deliveryLeaseOwner,
      now,
      dependencies.deliveryLeaseExpiresAt,
    );
    const previousIntake = await dependencies.getIntakeByReceipt?.(
      receipt.canonicalReceiptId ?? receipt.id,
    );
    if (receipt.status === "duplicate") {
      if (!dependencies.reprocessExisting || !previousIntake)
        return { state: "duplicate", receipt };
      const { canonicalReceiptId, ...duplicateReceipt } = receipt;
      receipt = EmailDeliveryReceiptSchema.parse({
        ...duplicateReceipt,
        id: canonicalReceiptId ?? receipt.id,
        status: "received",
        receivedAt: previousIntake.receivedAt ?? previousIntake.createdAt,
        leaseOwner: dependencies.deliveryLeaseOwner,
        leaseExpiresAt: dependencies.deliveryLeaseExpiresAt,
      });
    }

    if (
      receipt.status === "received" &&
      receipt.leaseOwner !== dependencies.deliveryLeaseOwner &&
      receipt.leaseExpiresAt &&
      receipt.leaseExpiresAt > now
    ) {
      const fallback = normalizeEmailMessage(
        { ...message, raw: undefined, attachments: [], body: message.body ?? "" },
        dependencies.attachmentLimits,
        false,
      );
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        fallback,
        "failed",
        "delivery-in-progress",
        [],
        [],
        previousIntake?.classificationResult,
        previousIntake?.conversationId,
        previousIntake,
        previousIntake?.processingAttempts ?? 0,
      );
      return { state: "pending", receipt, intake, reason: "delivery-in-progress" };
    }

    if (receipt.status === "conflict") {
      // A conflicting delivery identity is reviewable, but it must not make
      // the expensive/raw MIME path observable before the stage-one decision.
      // Keep only bounded adapter metadata so an operator can investigate the
      // conflict without scanning or sending the conflicting payload onward.
      const normalized = normalizeEmailMessage(
        {
          ...message,
          raw: undefined,
          attachments: [],
          body: message.body ?? "",
        },
        dependencies.attachmentLimits,
        false,
      );
      const conversationKey =
        normalized.threadId ??
        normalized.inReplyTo ??
        normalized.references[0] ??
        normalized.messageId;
      const conversationId =
        dependencies.resolveConversationId?.({
          organizationId: dependencies.organizationId,
          accountId: dependencies.accountId,
          providerConversationId: normalized.threadId,
          messageId: normalized.messageId,
          inReplyTo: normalized.inReplyTo,
          references: normalized.references,
        }) ??
        (conversationKey
          ? conversationIdForThread(
              dependencies.organizationId,
              dependencies.accountId,
              conversationKey,
            )
          : undefined);
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        normalized,
        "pending",
        "delivery-identity-conflict",
        [],
        [],
        undefined,
        conversationId,
      );
      await dependencies.persistIntake?.(intake);
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return {
        state: "pending",
        receipt,
        intake,
        reason: "delivery-identity-conflict",
      };
    }

    // Parsing MIME, quoted history, and attachment bytes happens only after
    // the durable delivery identity decision. A conflicting identity remains
    // reviewable, but cannot enter classification or incident projection.
    stage("normalize-headers");
    let normalized: NormalizedEmail;
    try {
      normalized = await normalizeEmailMessageAsync(
        message,
        dependencies.attachmentLimits,
        false,
      );
    } catch {
      // A malformed MIME delivery is a bounded poison message. Preserve only
      // safe adapter metadata while retrying it three times; after that the
      // receipt is reviewable and the provider cursor may advance.
      const fallback = normalizeEmailMessage(
        {
          ...message,
          raw: undefined,
          attachments: [],
          body: message.body ?? "",
        },
        dependencies.attachmentLimits,
        false,
      );
      const attempts = (previousIntake?.processingAttempts ?? 0) + 1;
      const exhausted = attempts >= 3;
      const conversationKey =
        fallback.threadId ??
        fallback.inReplyTo ??
        fallback.references[0] ??
        fallback.messageId;
      const fallbackConversationId =
        dependencies.resolveConversationId?.({
          organizationId: dependencies.organizationId,
          accountId: dependencies.accountId,
          providerConversationId: fallback.threadId,
          messageId: fallback.messageId,
          inReplyTo: fallback.inReplyTo,
          references: fallback.references,
        }) ??
        (conversationKey
          ? conversationIdForThread(
              dependencies.organizationId,
              dependencies.accountId,
              conversationKey,
            )
          : undefined);
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        fallback,
        exhausted ? "pending" : "failed",
        "message-normalization-failed",
        [],
        [],
        undefined,
        fallbackConversationId,
        previousIntake,
        attempts,
      );
      await dependencies.persistIntake?.(intake);
      await this.persistConversationActivity(
        dependencies,
        fallback,
        fallbackConversationId,
        [],
        now,
        receipt.id,
      );
      if (exhausted)
        await this.markReceiptProcessed(dependencies, receipt, now);
      return {
        state: "pending",
        receipt,
        intake,
        reason: "message-normalization-failed",
      };
    }
    const conversationKey =
      normalized.threadId ??
      normalized.inReplyTo ??
      normalized.references[0] ??
      normalized.messageId;
    const conversationId =
      dependencies.resolveConversationId?.({
        organizationId: dependencies.organizationId,
        accountId: dependencies.accountId,
        providerConversationId: normalized.threadId,
        messageId: normalized.messageId,
        inReplyTo: normalized.inReplyTo,
        references: normalized.references,
      }) ??
      (conversationKey
        ? conversationIdForThread(dependencies.organizationId, dependencies.accountId, conversationKey)
        : undefined);
    stage("filter");
    const filterInput: EmailFilterInput = {
      senders: [normalized.sender],
      recipients: normalized.recipients,
      subject: normalized.subject,
      body: normalized.normalizedBody,
    };
    const routing = collectAllowedEmailTargets(
      dependencies.filters,
      filterInput,
      dependencies.resolveTarget,
    );
    if (routing.unmatched || routing.targets.length === 0) {
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        normalized,
        "unmatched",
        undefined,
        [],
        [],
        undefined,
        conversationId,
        previousIntake,
      );
      await dependencies.persistIntake?.(intake);
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "unmatched", receipt, intake };
    }
    const allowedConversationIncidentIds =
      dependencies.resolveAllowedConversationIncidentIds
        ? await dependencies.resolveAllowedConversationIncidentIds(
            normalized,
            routing.targets.map((target) => target.repositorySlug),
          )
        : (dependencies.allowedConversationIncidentIds ?? []);

    stage("scan");
    const cleanAttachments: NormalizedEmail["attachments"] = [];
    const attachmentIds: string[] = [];
    let scannerFailed = false;
    let scannerTransient = false;
    let attachmentBytes = 0;
    for (const attachment of normalized.attachments) {
      const scan = await dependencies.scanAttachment(
        attachment.bytes,
        attachment.filename,
      );
      if (scan.state === "failed") scannerFailed = true;
      if (scan.state === "failed" && scan.retryable !== false)
        scannerTransient = true;
      attachmentBytes += attachment.sizeBytes;
      const support =
        attachmentBytes > dependencies.attachmentLimits.maxMessageBytes
          ? { supported: false, reason: "message-attachment-size-limit" }
          : await validateAttachmentForStorage(
              attachment,
              dependencies.attachmentLimits,
            );
      const scanState =
        scan.state === "clean"
          ? "clean"
          : scan.state === "infected"
            ? "infected"
            : scan.state === "failed"
              ? "failed"
              : "unsupported";
      const id = deterministicId(
        "email_attachment",
        receipt.id,
        String(attachmentIds.length),
        attachment.sha256,
      );
      attachmentIds.push(id);
      const record = EmailAttachmentRecordSchema.parse({
        id,
        organizationId: dependencies.organizationId,
        receiptId,
        filename: attachment.filename,
        declaredMime: attachment.declaredMime,
        detectedMime: attachment.detectedMime,
        sizeBytes: attachment.sizeBytes,
        sha256: attachment.sha256,
        scanState,
        decodeState:
          scanState === "clean" && support.supported
            ? "not-requested"
            : scanState === "clean"
              ? "unsupported"
              : "not-requested",
        reason:
          scanState === "infected"
            ? "malware-detected"
            : (scan.reason ?? support.reason),
        createdAt: now,
      });
      await dependencies.persistAttachment?.(record);
      if (scanState === "clean" && support.supported) {
        const decoded = await decodeCleanAttachmentAsync(
          attachment,
          dependencies.attachmentLimits,
        );
        const decodedRecord = {
          ...record,
          decodeState:
            decoded.text !== undefined || decoded.imageDataUrl !== undefined
              ? ("decoded" as const)
              : ("failed" as const),
        };
        const stored = dependencies.persistCleanAttachment
          ? await dependencies.persistCleanAttachment({
              record: EmailAttachmentRecordSchema.parse(decodedRecord),
              bytes: attachment.bytes,
              decodedText: decoded.text,
            })
          : undefined;
        const finalRecord = EmailAttachmentRecordSchema.parse({
          ...decodedRecord,
          ...(stored?.artifactId ? { artifactId: stored.artifactId } : {}),
          ...(stored?.decodedArtifactId
            ? { decodedArtifactId: stored.decodedArtifactId }
            : {}),
        });
        await dependencies.persistAttachment?.(finalRecord);
        cleanAttachments.push({ ...decoded, id, record: finalRecord });
      }
    }
    if (scannerFailed) {
      // Infected attachments are visible in intake but never sent to the
      // model. Only a scanner failure blocks the whole message, preserving
      // fail-closed retry behavior while allowing infected mail to classify.
      const attempts = (previousIntake?.processingAttempts ?? 0) + 1;
      const exhausted = attempts >= 3;
      const transientReason = scannerTransient
        ? "scanner-transient-failure"
        : "scanner-failure";
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        normalized,
        exhausted ? "pending" : "failed",
        transientReason,
        [],
        attachmentIds,
        undefined,
        conversationId,
        previousIntake,
        attempts,
      );
      await dependencies.persistIntake?.(intake);
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      if (exhausted) await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "pending", receipt, intake, reason: transientReason };
    }

    stage("classify");
    let classification: EmailClassifierResult;
    const resumed = !dependencies.reprocessExisting && previousIntake?.classificationResult
      ? EmailClassifierResultSchema.safeParse(previousIntake.classificationResult)
      : undefined;
    try {
      classification = resumed?.success
        ? validateClassifierForProjection(
            resumed.data,
            routing.targets.map((target) => target.id),
            cleanAttachments
              .map((attachment) => attachment.id)
              .filter((id): id is string => Boolean(id)),
            allowedConversationIncidentIds,
            normalized.normalizedBody.length,
          )
        : validateClassifierForProjection(
            await dependencies.classify({
              normalized,
              targets: routing.targets,
              cleanAttachments,
              allowedConversationIncidentIds,
            }),
            routing.targets.map((target) => target.id),
            cleanAttachments
              .map((attachment) => attachment.id)
              .filter((id): id is string => Boolean(id)),
            allowedConversationIncidentIds,
            normalized.normalizedBody.length,
          );
    } catch (error) {
      const reason = classifierFailureReason(error);
      const attempts = (previousIntake?.processingAttempts ?? 0) + 1;
      const exhausted = attempts >= 3;
      const intake = this.intakeRecord(
        dependencies,
        receipt,
        normalized,
        exhausted ? "pending" : "failed",
        exhausted ? "classifier-review-required" : reason,
        [],
        attachmentIds,
        undefined,
        conversationId,
        previousIntake,
        attempts,
      );
      await dependencies.persistIntake?.(intake);
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      if (exhausted)
        await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "pending", receipt, intake, reason };
    }
    const attachmentDecisions = classification.attachmentDecisions?.length > 0
      ? classification.attachmentDecisions
      : classification.issues.flatMap((issue) => issue.attachments);
    for (const attachment of attachmentDecisions) {
      const record = cleanAttachments.find(
        (candidate) => candidate.id === attachment.attachmentId,
      )?.record;
      if (record)
        await dependencies.persistAttachment?.(
          EmailAttachmentRecordSchema.parse({
            ...record,
            relevance: attachment.relevance,
          }),
        );
    }
    const lowConfidence = classification.issues.some(
      (issue) => issue.confidence < (dependencies.confidenceThreshold ?? 0.65),
    );
    const issueIds = classification.issues.map((issue) => issue.id);
    const intake = this.intakeRecord(
      dependencies,
      receipt,
      normalized,
      lowConfidence ? "pending" : "classified",
      classification.rationale,
      issueIds,
      attachmentIds,
      classification,
      conversationId,
      previousIntake,
    );
    await dependencies.persistIntake?.(intake);
    if (lowConfidence) {
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "pending", receipt, intake, reason: "low-confidence" };
    }
    if (classification.disposition === "conversation-update") {
      const targetIncidentId = classification.conversationUpdateIncidentId;
      if (
        !targetIncidentId ||
        !allowedConversationIncidentIds.includes(targetIncidentId)
      ) {
        const pending = EmailIntakeRecordSchema.parse({
          ...intake,
          status: "pending",
          failureReason: "conversation-update-target-unavailable",
          updatedAt: dependencies.now?.() ?? now,
        });
        await dependencies.persistIntake?.(pending);
        await this.persistConversationActivity(
          dependencies,
          normalized,
          conversationId,
          [],
          now,
          receipt.id,
        );
        await this.markReceiptProcessed(dependencies, receipt, now);
        return {
          state: "pending",
          receipt,
          intake: pending,
          reason: "conversation-update-target-unavailable",
        };
      }
      const attached = dependencies.attachConversationUpdate
        ? await dependencies.attachConversationUpdate(intake, targetIncidentId)
        : false;
      if (attached === false) {
        const pending = EmailIntakeRecordSchema.parse({
          ...intake,
          status: "pending",
          failureReason: "conversation-update-target-unavailable",
          updatedAt: dependencies.now?.() ?? now,
        });
        await dependencies.persistIntake?.(pending);
        await this.persistConversationActivity(
          dependencies,
          normalized,
          conversationId,
          [],
          now,
          receipt.id,
        );
        await this.markReceiptProcessed(dependencies, receipt, now);
        return {
          state: "pending",
          receipt,
          intake: pending,
          reason: "conversation-update-target-unavailable",
        };
      }
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [targetIncidentId],
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "classified", receipt, intake, incidents: [] };
    }
    if (
      classification.disposition === "spam" ||
      classification.disposition === "discussion-only"
    ) {
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        [],
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "classified", receipt, intake, incidents: [] };
    }

    stage("incident-projection");
    const incidents: Incident[] = [];
    const issueIncidentIds = { ...(intake.issueIncidentIds ?? {}) };
    stage("incident-semantic-dedupe");
    for (const issue of classification.issues) {
      if (issue.category === "spam") continue;
      const target = routing.targets.find(
        (candidate) => candidate.id === issue.targetId,
      );
      if (!target) continue;
      const created = await dependencies.createIncident({
        intake,
        issue,
        target,
      });
      if (created) {
        const incident =
          "skipSemanticDedupe" in created ? created.incident : created;
        incidents.push(incident);
        issueIncidentIds[issue.id] = [
          ...new Set([...(issueIncidentIds[issue.id] ?? []), incident.id]),
        ].slice(0, 10);
        // Keep semantic stage two after each durable incident exists. This
        // lets the second issue in one message see the first while preserving
        // the existing tracker duplicate gates in the store.
        if (!("skipSemanticDedupe" in created))
          await dependencies.semanticDedupe([incident]);
      }
    }
    if (incidents.length) {
      const linkedIntake = EmailIntakeRecordSchema.parse({
        ...intake,
        issueIncidentIds,
        incidentIds: [...new Set([
          ...intake.incidentIds,
          ...incidents.map((incident) => incident.id),
        ])].slice(0, 10),
        updatedAt: dependencies.now?.() ?? new Date().toISOString(),
      });
      await dependencies.persistIntake?.(linkedIntake);
      await this.persistConversationActivity(
        dependencies,
        normalized,
        conversationId,
        incidents.map((incident) => incident.id),
        now,
        receipt.id,
      );
      await this.markReceiptProcessed(dependencies, receipt, now);
      return { state: "classified", receipt, intake: linkedIntake, incidents };
    }
    await this.persistConversationActivity(
      dependencies,
      normalized,
      conversationId,
      [],
      now,
      receipt.id,
    );
    await this.markReceiptProcessed(dependencies, receipt, now);
    return { state: "classified", receipt, intake, incidents };
  }

  private intakeRecord(
    dependencies: EmailPipelineDependencies,
    receipt: EmailDeliveryReceipt,
    normalized: NormalizedEmail,
    status: EmailIntakeRecord["status"],
    failureReason: string | undefined,
    issueIds: string[],
    attachmentIds: string[],
    classification?: EmailClassifierResult,
    conversationId?: string,
    previousIntake?: EmailIntakeRecord,
    processingAttempts?: number,
  ): EmailIntakeRecord {
    const now = dependencies.now?.() ?? new Date().toISOString();
    return EmailIntakeRecordSchema.parse({
      id: deterministicId(
        "email_intake",
        dependencies.organizationId,
        dependencies.accountId,
        receipt.id,
      ),
      organizationId: dependencies.organizationId,
      receiptId: receipt.id,
      accountId: dependencies.accountId,
      sender: normalized.sender,
      recipients: normalized.recipients,
      recipientRole: normalized.recipientRole,
      subject: normalized.subject,
      normalizedBody: normalized.normalizedBody,
      authoredContribution: normalized.authoredContribution,
      conversationId: conversationId ?? previousIntake?.conversationId,
      disposition: classification?.disposition ?? previousIntake?.disposition ?? "actionable",
      status,
      issues: classification?.issues ?? previousIntake?.issues ?? [],
      issueIds: (issueIds.length ? issueIds : previousIntake?.issueIds ?? []) as EmailIntakeRecord["issueIds"],
      incidentIds: previousIntake?.incidentIds ?? [],
      ...(previousIntake?.issueIncidentIds
        ? { issueIncidentIds: previousIntake.issueIncidentIds }
        : {}),
      attachmentIds: [...new Set([
        ...(previousIntake?.attachmentIds ?? []),
        ...attachmentIds,
      ])] as EmailIntakeRecord["attachmentIds"],
      ...(classification?.issues.length || classification?.disposition !== undefined
        ? { classificationResult: classification }
        : previousIntake?.classificationResult
          ? { classificationResult: previousIntake.classificationResult }
          : {}),
      classificationRationale: classification?.rationale ?? previousIntake?.classificationRationale,
      classificationModel: classification ? dependencies.classificationModel : previousIntake?.classificationModel,
      receivedAt: previousIntake?.receivedAt ?? normalized.receivedAt ?? receipt.receivedAt,
      createdAt: previousIntake?.createdAt ?? now,
      updatedAt: now,
      processingAttempts:
        processingAttempts ?? (previousIntake?.processingAttempts ?? 0) + 1,
      failureReason,
    });
  }

  private async markReceiptProcessed(
    dependencies: EmailPipelineDependencies,
    receipt: EmailDeliveryReceipt,
    now: string,
  ): Promise<void> {
    if (receipt.status === "processed" || !dependencies.persistReceipt) return;
    await dependencies.persistReceipt(
      EmailDeliveryReceiptSchema.parse({
        ...receipt,
        status: "processed",
        receivedAt: receipt.receivedAt ?? now,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      }),
    );
  }

  private async persistConversationActivity(
    dependencies: EmailPipelineDependencies,
    normalized: NormalizedEmail,
    conversationId: string | undefined,
    incidentIds: readonly string[],
    occurredAt: string,
    deliveryId?: string,
  ): Promise<void> {
    if (!conversationId || !dependencies.persistConversationActivity) return;
    await dependencies.persistConversationActivity({
      organizationId: dependencies.organizationId,
      accountId: dependencies.accountId,
      conversationId,
      providerConversationId: normalized.threadId,
      messageId: normalized.messageId,
      deliveryId,
      incidentIds,
      occurredAt,
    });
  }
}

function conversationIdForThread(
  organizationId: string,
  accountId: string,
  threadId: string,
): string {
  return `email_conversation_${createHash("sha256").update(`${organizationId}\0${accountId}\0${threadId}`).digest("hex")}`;
}

function deterministicId(prefix: string, ...parts: string[]): string {
  return `${prefix}_${createHash("sha256").update(parts.join("\0"), "utf8").digest("hex").slice(0, 48)}`;
}

function classifierFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (
    /conversation.*(?:incident|candidate).*(?:allowed|offered)|not an allowed tenant-scoped candidate/iu.test(
      message,
    )
  )
    return "conversation-update-target-unavailable";
  if (/attachment/iu.test(message)) return "classifier-attachment-invalid";
  if (/source span/iu.test(message)) return "classifier-source-span-invalid";
  if (/target/iu.test(message)) return "classifier-target-invalid";
  if (/refusal/iu.test(message)) return "classifier-refusal";
  if (/incomplete/iu.test(message)) return "classifier-incomplete";
  if (/timed out/iu.test(message)) return "classifier-timeout";
  if (/provider HTTP/iu.test(message)) return "classifier-provider-error";
  if (/transport/iu.test(message)) return "classifier-transport-failure";
  return "classifier-response-invalid";
}
