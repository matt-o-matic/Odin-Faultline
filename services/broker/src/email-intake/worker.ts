import { randomUUID } from "node:crypto";
import {
  EmailAccountStateSchema,
  IncidentSchema,
  type EmailAccountConfig,
  type EmailAttachmentRecord,
  type EmailFilterAssessment,
  type EmailIncidentCreationResult,
  type EmailReprocessJob,
  type EmailReprocessRequest,
  type EmailIntakeRecord,
  type Incident,
} from "@faultline/contracts";
import type { ArtifactStorage } from "../artifact-storage.js";
import type { BrokerStore } from "../store.js";
import type { BrokerData } from "../store-data.js";
import { artifactRetentionDays } from "../t3-retention.js";
import { ClamavInstreamScanner } from "./clamav.js";
import type { AdapterMessage } from "./email-adapters.js";
import {
  EmailResponsesClassifier,
  readEmailClassifierConfig,
} from "./email-classifier.js";
import {
  beginEmailOAuth,
  completeEmailOAuth,
  testEmailConnection,
} from "./email-account-lifecycle.js";
import { refreshEmailOAuthCredential } from "./email-oauth.js";
import { EmailIntakePipeline } from "./pipeline.js";
import { EmailPoller } from "./poller.js";
import { EmailReviewService, type EmailAccountProcessOptions } from "./email-review-service.js";
import {
  projectEmailIncidents,
  selectEmailSemanticCandidates,
} from "./email-incidents.js";
import { deliveryIdentityFromRaw } from "./email-dedupe.js";
import {
  configuredImapHosts,
  createAdapter,
  createScannerFromEnvironment,
  classifierEndpoint,
  classifierModel,
  messageLineageKeys,
  normalizedLineageMessage,
  parseAdapterCredential,
  resolveTarget,
} from "./worker-support.js";
import {
  boundedWorkerFailure,
  recordReprocessFailure,
} from "./worker-failures.js";

const WORKER_ACTOR = "email-ingestion-worker";

export interface EmailIngestionWorkerOptions {
  intervalMs?: number;
  leaseSeconds?: number;
  workerId?: string;
  classifier?: EmailResponsesClassifier | false;
  scanner?: ClamavInstreamScanner;
  now?: () => string;
}

/**
 * Broker-owned mailbox loop. The worker is deliberately the only production
 * composition point for polling, classification, incident creation, and
 * semantic comparison. A cursor is committed only after every returned
 * message has a durable receipt/intake outcome.
 */
export class EmailIngestionWorker {
  private readonly intervalMs: number;
  private readonly leaseSeconds: number;
  private readonly workerId: string;
  private readonly now: () => string;
  private readonly classifier?: EmailResponsesClassifier;
  private readonly scanner?: ClamavInstreamScanner;
  private readonly reviewService: EmailReviewService;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private tickInProgress = false;
  private scannerReady: boolean | undefined;
  private scannerReadyAt = 0;
  constructor(
    private readonly store: Pick<
      BrokerStore,
      | "backend"
      | "getRepositoryDesiredState"
      | "listEmailConfiguration"
      | "listDueEmailAccountRefs"
      | "listPendingEmailReclassificationRefs"
      | "claimEmailAccountLease"
      | "getWorkerEmailCredential"
      | "saveEmailCredential"
      | "markEmailCredentialVerified"
      | "resetEmailAccountHealth"
      | "revokeEmailCredential"
      | "publishRepositoryConfiguration"
      | "recordAudit"
      | "saveEmailAccountState"
      | "getEmailIntakeDetail"
      | "getArtifact"
      | "recordEmailDelivery"
      | "saveEmailDeliveryReceipt"
      | "saveEmailAttachment"
      | "saveEmailConversationActivity"
      | "saveEmailIntake"
      | "getEmailIntakeByReceipt"
      | "saveEmailFilterAssessment"
      | "createEmailIncident"
      | "applyEmailSemanticDedupe"
      | "refreshEmailIncidentsForIntake"
      | "getIncident"
      | "linkEmailIncidentOccurrence"
      | "attachEmailConversationUpdate"
      | "createArtifact"
      | "getArtifactByOperationKey"
      | "overrideEmailIntake"
      | "saveEmailReprocessJob"
      | "getEmailReprocessJob"
      | "listEmailReprocessJobs"
    >,
    private readonly artifactStorage: ArtifactStorage,
    options: EmailIngestionWorkerOptions = {},
  ) {
    this.intervalMs = Math.max(
      5_000,
      Math.min(300_000, options.intervalMs ?? 30_000),
    );
    this.leaseSeconds = Math.max(10, Math.min(300, options.leaseSeconds ?? 90));
    this.workerId = options.workerId?.trim() || `email_worker_${randomUUID()}`;
    this.now = options.now ?? (() => new Date().toISOString());
    this.classifier = options.classifier === false
      ? undefined
      : options.classifier
        ?? (() => {
          const config = readEmailClassifierConfig();
          return config ? new EmailResponsesClassifier(config) : undefined;
        })();
    this.scanner = options.scanner ?? createScannerFromEnvironment();
    this.reviewService = new EmailReviewService({
      store: this.store,
      artifactStorage: this.artifactStorage,
      classifier: this.classifier,
      now: this.now,
      processAccount: (organizationId, account, configuration, processOptions) =>
        this.processAccount(organizationId, account, configuration, processOptions),
      semanticDedupe: (organizationId, incidents) =>
        this.semanticDedupe(organizationId, incidents),
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => void this.runOnce(), this.intervalMs);
    this.timer.unref?.();
    void this.runOnce();
    void this.reviewService.resumeReprocessJobs();
    void this.reviewService.resumeReclassifications();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.tickInProgress)
      await new Promise((resolve) => setTimeout(resolve, 25));
  }

  async runOnce(): Promise<void> {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      const due = await this.store.listDueEmailAccountRefs(this.now());
      const byOrganization = new Map<string, typeof due>();
      for (const account of due) {
        const accounts = byOrganization.get(account.organizationId) ?? [];
        accounts.push(account);
        byOrganization.set(account.organizationId, accounts);
      }
      for (const [organizationId, accountRefs] of byOrganization) {
        const configuration =
          await this.store.listEmailConfiguration(organizationId);
        for (const { accountId } of accountRefs) {
          const account = configuration.accounts.find((candidate) =>
            candidate.id === accountId && candidate.enabled);
          if (!account) continue;
          await this.processAccount(
            organizationId,
            account,
            configuration,
          ).catch(() => undefined);
        }
      }
    } finally {
      this.tickInProgress = false;
    }
  }

  async testConnection(
    organizationId: string,
    credentialId: string,
  ): Promise<{ ok: boolean; detail: string }> {
    return testEmailConnection(this.store, organizationId, credentialId);
  }

  async beginOAuth(
    organizationId: string,
    credentialId: string,
    redirectUri: string,
    accountDraft?: EmailAccountConfig,
    expectedRevisionId?: string,
  ): Promise<
    | { state: string; authorizationUrl: string; scopes: readonly string[] }
    | undefined
  > {
    return beginEmailOAuth(
      this.store,
      organizationId,
      credentialId,
      redirectUri,
      accountDraft,
      expectedRevisionId,
    );
  }

  async completeOAuth(
    organizationId: string,
    state: string,
    code: string,
  ): Promise<{ ok: true; accountId?: string; credentialId: string; identity: string } | undefined> {
    return completeEmailOAuth(this.store, organizationId, state, code);
  }

  async reprocessEmailIntake(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
    reason: string;
    targetOverrides?: Record<string, string>;
  }): Promise<EmailIncidentCreationResult | undefined> {
    return this.reviewService.createIncidents(input);
  }

  async evaluateEmailIntakeFilters(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
  }): Promise<{ intake: EmailIntakeRecord; assessment: EmailFilterAssessment } | undefined> {
    return this.reviewService.evaluateFilters(input);
  }

  async reclassifyEmailIntake(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
  }): Promise<EmailIntakeRecord | undefined> {
    return this.reviewService.reclassify(input);
  }

  async startEmailReprocess(input: {
    organizationId: string;
    actor: string;
    request: EmailReprocessRequest;
  }): Promise<EmailReprocessJob> {
    return this.reviewService.startReprocess(input);
  }

  private async processAccount(
    organizationId: string,
    account: EmailAccountConfig,
    configuration: Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>,
    options?: EmailAccountProcessOptions,
  ): Promise<void> {
    const lease = await this.store.claimEmailAccountLease({
      organizationId,
      accountId: account.id,
      owner: this.workerId,
      leaseSeconds: this.leaseSeconds,
      now: this.now(),
    });
    if (!lease) {
      recordReprocessFailure(options, account.id, "Mailbox is currently being processed. Try again shortly.");
      return;
    }
    const failAccount = async (reason: string) => {
      const boundedReason = boundedWorkerFailure(reason);
      recordReprocessFailure(options, account.id, boundedReason);
      await this.saveFailure(lease, boundedReason);
    };
    let currentLease = lease;
    let leaseLost = false;
    const leaseHeartbeat = setInterval(
      () => {
        void this.store
          .claimEmailAccountLease({
            organizationId,
            accountId: account.id,
            owner: this.workerId,
            leaseSeconds: this.leaseSeconds,
            now: this.now(),
          })
          .then((renewed) => {
            if (!renewed) leaseLost = true;
            else currentLease = renewed;
          })
          .catch(() => {
            leaseLost = true;
          });
      },
      Math.max(1_000, Math.floor((this.leaseSeconds * 1_000) / 3)),
    );
    leaseHeartbeat.unref?.();
    try {
      const credentialId = account.credentialId;
      if (!credentialId) {
        await failAccount("Mailbox credential is not configured.");
        return;
      }
      const stored = await this.store.getWorkerEmailCredential(
        organizationId,
        credentialId,
      );
      if (!stored || stored.adapterId !== account.adapterId) {
        await failAccount("Mailbox credential is unavailable.");
        return;
      }
      if (!this.classifier) {
        await failAccount("Email classifier is not configured.");
        return;
      }
      let credential = parseAdapterCredential(
        account.adapterId,
        stored.identity,
        stored.secret,
      );
      if (account.adapterId !== "imap") {
        const previousCredential = credential;
        const refreshed = await refreshEmailOAuthCredential(
          account.adapterId,
          credential,
        );
        if (!refreshed) {
          await failAccount("Mailbox OAuth connection is unavailable.");
          return;
        }
        credential = refreshed;
        if (
          refreshed.accessToken !== previousCredential.accessToken ||
          refreshed.refreshToken !== previousCredential.refreshToken ||
          refreshed.expiresAt !== previousCredential.expiresAt
        ) {
          await this.store.saveEmailCredential(
            {
              id: credentialId,
              adapterId: account.adapterId,
              identity: stored.identity,
              secret: JSON.stringify(refreshed),
            },
            organizationId,
            WORKER_ACTOR,
          );
          const verified = await this.store.markEmailCredentialVerified(
            credentialId,
            organizationId,
          );
          if (!verified) {
            await failAccount("Mailbox credential could not be verified.");
            return;
          }
        }
      }
      const adapter = createAdapter(account, credential, configuredImapHosts());
      const poller = new EmailPoller([adapter], this.now);
      const discovered = options?.messages
        ? {
            accountId: account.id,
            messages: options.messages.slice(0, options.maxMessages ?? 50),
            cursor: lease.cursor,
            nextCursor: lease.cursor,
            state: EmailAccountStateSchema.parse({
              ...lease,
              health: { ...lease.health, state: "healthy", consecutiveFailures: 0, lastCheckedAt: this.now() },
              updatedAt: this.now(),
            }),
          }
        : await poller.discover({
            organizationId,
            config: account,
            state: lease,
            credential,
          });
      if (!options?.messages && options?.maxMessages !== undefined)
        discovered.messages = discovered.messages.slice(0, options.maxMessages);
      if (leaseLost) return;
      if (discovered.state.health.state !== "healthy") {
        await this.store.saveEmailAccountState({
          ...discovered.state,
          leaseOwner: undefined,
          leaseExpiresAt: undefined,
        }, this.workerId, this.now());
        recordReprocessFailure(
          options,
          account.id,
          discovered.state.health.detail || "Mailbox polling did not complete.",
        );
        return;
      }
      const filters = configuration.filters.filter((filter) =>
        account.filterIds.includes(filter.id),
      );
      const pipeline = new EmailIntakePipeline();
      for (const message of discovered.messages) {
        if (leaseLost) return;
        const result = await pipeline.process(
          message,
          deliveryIdentityFromRaw({
            organizationId,
            accountId: account.id,
            providerMessageId: message.providerMessageId,
            messageId: message.messageId,
            senderIdentity: message.sender,
            raw: message.raw,
          }),
          {
            organizationId,
            accountId: account.id,
            filters,
            attachmentLimits: configuration.attachmentLimits,
            confidenceThreshold: configuration.confidenceThreshold,
            resolveTarget: (target) => resolveTarget(configuration, target),
            scanAttachment: (bytes, filename) =>
              this.scanAttachment(bytes, filename),
            recordDelivery: (receipt, leaseOwner, now, leaseExpiresAt) =>
              this.store.recordEmailDelivery(
                receipt,
                leaseOwner ?? this.workerId,
                now ?? this.now(),
                leaseExpiresAt,
              ),
            deliveryLeaseOwner: this.workerId,
            deliveryLeaseExpiresAt: currentLease.leaseExpiresAt,
            reprocessExisting: options?.reprocessExisting,
            persistReceipt: (receipt) =>
              this.store
                .saveEmailDeliveryReceipt(receipt)
                .then(() => undefined),
            persistAttachment: (attachment) =>
              this.store.saveEmailAttachment(attachment).then(() => undefined),
            persistCleanAttachment: (input) =>
              this.persistCleanAttachment(organizationId, input),
            persistIntake: (intake) =>
              this.store.saveEmailIntake(intake).then(() => undefined),
            getIntakeByReceipt: (receiptId) =>
              this.store.getEmailIntakeByReceipt(organizationId, receiptId),
            persistConversationActivity: (input) =>
              this.store
                .saveEmailConversationActivity(input)
                .then(() => undefined),
            resolveAllowedConversationIncidentIds: (normalized, targetRepositories) =>
              this.allowedConversationIncidentIds(
                organizationId,
                account.id,
                normalizedLineageMessage(message, normalized),
                targetRepositories,
              ),
            classify: async ({ normalized, targets, cleanAttachments, allowedConversationIncidentIds }) => {
              const lineageMessage = normalizedLineageMessage(
                message,
                normalized,
              );
              const result = await this.classifier!.classify({
                model: classifierModel(this.classifier),
                endpoint: classifierEndpoint(this.classifier),
                sender: normalized.sender,
                subject: normalized.subject,
                recipientRole: normalized.recipientRole,
                normalizedBody: normalized.normalizedBody,
                authoredContribution: normalized.authoredContribution,
                conversationContext: await this.conversationContext(
                  organizationId,
                  account.id,
                  lineageMessage,
                  allowedConversationIncidentIds,
                ),
                allowedConversationIncidentIds: [...allowedConversationIncidentIds],
                allowedTargets: targets.map((target) => ({
                  id: target.id,
                  label: target.label,
                  repositorySlug: target.repositorySlug,
                })),
                attachments: cleanAttachments.map((attachment) => ({
                  id: attachment.id!,
                  filename: attachment.filename,
                  mime:
                    attachment.detectedMime ??
                    attachment.declaredMime ??
                    "application/octet-stream",
                  text: attachment.text,
                  imageDataUrl: attachment.imageDataUrl,
                })),
              });
              return result.result;
            },
            classificationModel: classifierModel(this.classifier),
            createIncident: async ({ intake, issue, target }) => {
              const projected = projectEmailIncidents({
                intake,
                receipt: { id: intake.receiptId },
                issue,
                repositorySlug: target.repositorySlug,
                occurredAt: intake.createdAt,
              });
              const saved = await this.store.createEmailIncident(projected);
              // A retry after semantic comparison failed may find the same
              // durable email-origin incident through the existing fingerprint
              // gate. Return it only when its receipt/issue lineage proves this is
              // the unfinished second-stage attempt; never reinterpret a
              // pre-existing telemetry incident as email evidence.
              if (saved.created) return saved.incident;
              if (
                saved.incident.origin === "email" &&
                saved.incident.email?.receiptId === intake.receiptId &&
                saved.incident.email.issueId === issue.id
              ) {
                if (saved.incident.clusterAssessment)
                  return { incident: saved.incident, skipSemanticDedupe: true };
                return saved.incident;
              }
              await this.store.linkEmailIncidentOccurrence(
                organizationId,
                saved.incident.id,
                intake.id,
              );
              return { incident: saved.incident, skipSemanticDedupe: true };
            },
            semanticDedupe: async (incidents) =>
              this.semanticDedupe(organizationId, incidents),
            attachConversationUpdate: (intake, incidentId) =>
              this.attachConversationUpdate(organizationId, intake, incidentId),
            now: this.now,
          },
        );
        if (options?.counters) {
          options.counters.examined += 1;
          if (result.state === "duplicate") options.counters.duplicates += 1;
          else if (result.state === "unmatched") options.counters.hiddenUnmatched += 1;
          else {
            options.counters.matched += 1;
            if (result.state === "classified") {
              options.counters.classified += 1;
              options.counters.incidents += result.incidents.length;
            }
          }
        }
        if (result.state !== "duplicate") {
          await this.store.saveEmailFilterAssessment(
            organizationId,
            result.intake.id,
            this.reviewService.filterAssessment(result.intake, filters, configuration),
          );
        }
        // A failed classifier/validation intake is durable but not complete.
        // Keep the provider cursor at the last committed position so the next
        // leased pass can reclaim the receipt after its delivery lease expires.
        if (result.state === "pending" && result.intake.status === "failed") {
          if (leaseLost) return;
          await failAccount(result.reason || "Email classification failed.");
          return;
        }
      }
      if (leaseLost) return;
      const committed = options?.messages ? discovered.state : poller.commit(discovered);
      await this.store.saveEmailAccountState({
        ...committed,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      }, this.workerId, this.now());
    } catch (error) {
      if (!leaseLost) await failAccount(boundedWorkerFailure(error));
    } finally {
      clearInterval(leaseHeartbeat);
    }
  }

  private async saveFailure(
    state: Awaited<ReturnType<BrokerStore["claimEmailAccountLease"]>>,
    detail: string,
  ): Promise<void> {
    if (!state) return;
    const failures = state.health.consecutiveFailures + 1;
    await this.store.saveEmailAccountState(
      EmailAccountStateSchema.parse({
        ...state,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        health: {
          ...state.health,
          state: failures >= 3 ? "failed" : "degraded",
          consecutiveFailures: failures,
          detail,
          lastCheckedAt: this.now(),
        },
        updatedAt: this.now(),
      }),
      this.workerId,
      this.now(),
    );
  }

  private async scanAttachment(
    bytes: Uint8Array,
    _filename: string,
  ): Promise<{
    state: "clean" | "infected" | "failed";
    retryable?: boolean;
    signature?: string;
    reason?: string;
  }> {
    if (!this.scanner)
      return {
        state: "failed",
        retryable: true,
        reason: "clamav-not-configured",
      };
    if (
      this.scannerReady !== true ||
      Date.now() - this.scannerReadyAt > 5 * 60_000
    ) {
      const readiness = await this.scanner.readiness();
      this.scannerReady = readiness.state === "clean";
      this.scannerReadyAt = this.scannerReady ? Date.now() : 0;
      if (!this.scannerReady)
        return {
          state: "failed",
          retryable: readiness.state !== "infected",
          reason:
            readiness.state === "infected"
              ? readiness.signature
              : readiness.state === "failed"
                ? readiness.reason
                : "clamav-not-ready",
        };
    }
    const result = await this.scanner.scan(bytes);
    return result.state === "clean"
      ? result
      : result.state === "infected"
        ? result
        : { state: "failed", retryable: true, reason: result.reason };
  }

  private async persistCleanAttachment(
    organizationId: string,
    input: { record: EmailAttachmentRecord; bytes: Uint8Array; decodedText?: string },
  ): Promise<{ artifactId: string; decodedArtifactId?: string }> {
    const desiredState =
      await this.store.getRepositoryDesiredState(organizationId);
    const retentionDays = artifactRetentionDays(
      "email-attachment",
      desiredState.configuration.retention.detailedDays,
    );
    const expiresAt = new Date(
      Date.now() + retentionDays * 24 * 60 * 60 * 1_000,
    ).toISOString();
    const operationKey = `email-attachment:${input.record.id}`;
    const existing = await this.store.getArtifactByOperationKey(
      organizationId,
      operationKey,
    );
    if (existing) {
      if (existing.sha256 !== input.record.sha256)
        throw new Error(
          "Existing email attachment artifact does not match the deterministic attachment hash.",
        );
      if (input.decodedText === undefined) return { artifactId: existing.id };
      const decoded = await this.store.getArtifactByOperationKey(
        organizationId,
        `email-decoded:${input.record.id}`,
      );
      if (decoded) {
        return { artifactId: existing.id, decodedArtifactId: decoded.id };
      }
      const decodedBytes = Buffer.from(input.decodedText, "utf8");
      const decodedStored = await this.artifactStorage.put(
        organizationId,
        decodedBytes,
        "text/plain; charset=utf-8",
      );
      try {
        const repaired = await this.store.createArtifact({
          organizationId,
          actor: WORKER_ACTOR,
          category: "email-decoded-evidence",
          operationKey: `email-decoded:${input.record.id}`,
          objectKey: decodedStored.objectKey,
          contentType: "text/plain; charset=utf-8",
          byteLength: decodedStored.byteLength,
          sha256: decodedStored.sha256,
          expiresAt,
        });
        if (repaired.objectKey !== decodedStored.objectKey) {
          await this.artifactStorage
            .delete(decodedStored.objectKey)
            .catch(() => undefined);
        }
        return { artifactId: existing.id, decodedArtifactId: repaired.id };
      } catch (error) {
        await this.artifactStorage
          .delete(decodedStored.objectKey)
          .catch(() => undefined);
        throw error;
      }
    }
    const stored = await this.artifactStorage.put(
      organizationId,
      input.bytes,
      input.record.detectedMime ?? "application/octet-stream",
    );
    let decodedObjectKey: string | undefined;
    let originalArtifactCommitted = false;
    let decodedArtifactCommitted = false;
    try {
      if (
        stored.sha256 !== input.record.sha256 ||
        stored.byteLength !== input.bytes.byteLength
      ) {
        throw new Error(
          "Email attachment storage hash did not match the scanned bytes.",
        );
      }
      const original = await this.store.createArtifact({
        organizationId,
        actor: WORKER_ACTOR,
        category: "email-attachment",
        operationKey,
        objectKey: stored.objectKey,
        contentType: input.record.detectedMime ?? "application/octet-stream",
        byteLength: stored.byteLength,
        sha256: stored.sha256,
        expiresAt,
      });
      originalArtifactCommitted = true;
      if (original.objectKey !== stored.objectKey) {
        await this.artifactStorage
          .delete(stored.objectKey)
          .catch(() => undefined);
      }
      let decodedArtifactId: string | undefined;
      if (input.decodedText !== undefined) {
        const decodedBytes = Buffer.from(input.decodedText, "utf8");
        const decodedStored = await this.artifactStorage.put(
          organizationId,
          decodedBytes,
          "text/plain; charset=utf-8",
        );
        decodedObjectKey = decodedStored.objectKey;
        const decoded = await this.store.createArtifact({
          organizationId,
          actor: WORKER_ACTOR,
          category: "email-decoded-evidence",
          operationKey: `email-decoded:${input.record.id}`,
          objectKey: decodedStored.objectKey,
          contentType: "text/plain; charset=utf-8",
          byteLength: decodedStored.byteLength,
          sha256: decodedStored.sha256,
          expiresAt,
        });
        decodedArtifactCommitted = true;
        if (decoded.objectKey !== decodedStored.objectKey) {
          await this.artifactStorage
            .delete(decodedStored.objectKey)
            .catch(() => undefined);
          decodedObjectKey = undefined;
        }
        decodedArtifactId = decoded.id;
      }
      return {
        artifactId: original.id,
        ...(decodedArtifactId ? { decodedArtifactId } : {}),
      };
    } catch (error) {
      if (!originalArtifactCommitted)
        await this.artifactStorage
          .delete(stored.objectKey)
          .catch(() => undefined);
      if (decodedObjectKey && !decodedArtifactCommitted)
        await this.artifactStorage
          .delete(decodedObjectKey)
          .catch(() => undefined);
      throw error;
    }
  }

  private async allowedConversationIncidentIds(
    organizationId: string,
    accountId: string,
    message: AdapterMessage,
    targetRepositories: readonly string[],
  ): Promise<string[]> {
    const targeted = this.store.backend.emailReader?.listConversationIncidents;
    if (targeted) {
      return (await targeted(
        organizationId,
        accountId,
        messageLineageKeys(message),
        [...targetRepositories],
      )).flatMap((document) => {
        const parsed = IncidentSchema.safeParse(document);
        return parsed.success ? [parsed.data.id] : [];
      });
    }
    const data = (await this.store.backend.read({
      organizationId,
      collections: ["emailConversations", "incidents"],
    })) as BrokerData;
    const ids = new Set<string>();
    const lineage = messageLineageKeys(message);
    for (const conversation of data.emailConversations) {
      if (
        conversation.organizationId === organizationId
        && conversation.accountId === accountId
        && lineage.some(
          (key) =>
            conversation.providerConversationId === key ||
            conversation.messageIds.includes(key),
        )
      ) {
        for (const id of conversation.linkedIncidentIds) ids.add(id);
      }
    }
    const repositories = new Set(targetRepositories);
    return data.incidents
      .filter(
        (incident) =>
          ids.has(incident.id) &&
          repositories.has(incident.error.repository?.slug ?? ""),
      )
      .slice(0, 8)
      .map((incident) => incident.id);
  }

  private async conversationContext(
    organizationId: string,
    accountId: string,
    message: AdapterMessage,
    allowedConversationIncidentIds: readonly string[],
  ): Promise<string | undefined> {
    const targeted = this.store.backend.emailReader?.listConversationIncidents;
    if (targeted) {
      const repositories = new Set(allowedConversationIncidentIds);
      const incidents = (await targeted(
        organizationId,
        accountId,
        messageLineageKeys(message),
        // The first targeted read already applied repository authorization;
        // the incident ids preserve that exact bounded result here.
        [],
      )).flatMap((document) => {
        const parsed = IncidentSchema.safeParse(document);
        return parsed.success && repositories.has(parsed.data.id)
          ? [parsed.data]
          : [];
      });
      return incidents.length ? JSON.stringify(incidents.map((incident) => ({
        id: incident.id,
        title: incident.title,
        summary: incident.email?.summary ?? incident.error.message,
      }))) : undefined;
    }
    const data = (await this.store.backend.read({
      organizationId,
      collections: ["emailConversations", "incidents"],
    })) as BrokerData;
    const lineage = messageLineageKeys(message);
    const linked = data.emailConversations.find((conversation) =>
      conversation.organizationId === organizationId
      && conversation.accountId === accountId
      &&
      lineage.some(
        (key) =>
          conversation.providerConversationId === key ||
          conversation.messageIds.includes(key),
      ),
    );
    if (!linked) return undefined;
    return JSON.stringify(
      data.incidents
        .filter((incident) =>
          linked.linkedIncidentIds.includes(incident.id) &&
          allowedConversationIncidentIds.includes(incident.id),
        )
        .slice(0, 8)
        .map((incident) => ({
          id: incident.id,
          title: incident.title,
          summary: incident.email?.summary ?? incident.error.message,
        })),
    );
  }

  private async semanticDedupe(
    organizationId: string,
    incidents: readonly Incident[],
  ): Promise<void> {
    if (!this.classifier) return;
    for (const created of incidents) {
      if (created.clusterAssessment) continue;
      const targeted = this.store.backend.emailReader
        ?.listEmailSemanticCandidates;
      const candidateIncidents = targeted
        ? (await targeted(
            organizationId,
            created.id,
            created.error.repository?.slug ?? "",
            created.origin === "email" ? created.email?.targetId : undefined,
          )).flatMap((document) => {
            const parsed = IncidentSchema.safeParse(document);
            return parsed.success ? [parsed.data] : [];
          })
        : ((await this.store.backend.read({
            organizationId,
            collections: ["incidents"],
          })) as BrokerData).incidents;
      const candidates = selectEmailSemanticCandidates(
        candidateIncidents,
        created,
        8,
      );
      if (!candidates.length) continue;
      const assessment = await this.classifier.compareEmailIncidents({
        created: {
          id: created.id,
          title: created.title,
          summary: created.email?.summary ?? created.error.message,
        },
        candidates: candidates.map((candidate) => ({
          id: candidate.id,
          title: candidate.title,
          summary: candidate.summary,
        })),
      });
      await this.store.applyEmailSemanticDedupe(
        created.id,
        assessment.verdict === "unique"
          ? { verdict: "unique", rationale: assessment.rationale }
          : assessment.candidateIncidentId
            ? {
                verdict: assessment.verdict,
                candidateIncidentId: assessment.candidateIncidentId,
                rationale: assessment.rationale,
              }
            : {
                verdict: "unique",
                rationale: "The Hub comparison returned no candidate.",
              },
        organizationId,
      );
    }
  }

  private async attachConversationUpdate(
    organizationId: string,
    _intake: EmailIntakeRecord,
    incidentId: string,
  ): Promise<boolean> {
    const incident = await this.store.getIncident(incidentId, organizationId);
    if (!incident || incident.organizationId !== organizationId) return false;
    if (!_intake.conversationId) return false;
    return this.store.attachEmailConversationUpdate(
      organizationId,
      _intake.accountId,
      _intake.conversationId,
      incidentId,
      _intake.id,
    );
  }

}
