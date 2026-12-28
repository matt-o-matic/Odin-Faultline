import { randomUUID } from "node:crypto";
import {
  EmailFilterAssessmentSchema,
  EmailIncidentCreationResultSchema,
  EmailIntakeRecordSchema,
  EmailReprocessCountersSchema,
  EmailReprocessJobSchema,
  type EmailAccountConfig,
  type EmailFilter,
  type EmailFilterAssessment,
  type EmailIncidentCreationResult,
  type EmailIntakeRecord,
  type EmailReprocessCounters,
  type EmailReprocessFailure,
  type EmailReprocessJob,
  type EmailReprocessRequest,
  type Incident,
} from "@faultline/contracts";
import type { ArtifactStorage } from "../artifact-storage.js";
import type { BrokerStore } from "../store.js";
import type { BrokerData } from "../store-data.js";
import { collectAllowedEmailTargets } from "./email-filters.js";
import { refreshEmailOAuthCredential } from "./email-oauth.js";
import { projectEmailIncidents, validateClassifierForProjection } from "./email-incidents.js";
import type { AdapterMessage } from "./email-adapters.js";
import type { EmailResponsesClassifier } from "./email-classifier.js";
import {
  classifierEndpoint,
  classifierModel,
  configuredImapHosts,
  createAdapter,
  parseAdapterCredential,
  resolveTarget,
} from "./worker-support.js";

type ReviewStore = Pick<BrokerStore,
  | "backend"
  | "listEmailConfiguration"
  | "listPendingEmailReclassificationRefs"
  | "getEmailIntakeDetail"
  | "getArtifact"
  | "recordAudit"
  | "saveEmailAttachment"
  | "saveEmailIntake"
  | "saveEmailFilterAssessment"
  | "createEmailIncident"
  | "linkEmailIncidentOccurrence"
  | "refreshEmailIncidentsForIntake"
  | "getWorkerEmailCredential"
  | "saveEmailReprocessJob"
  | "getEmailReprocessJob"
  | "listEmailReprocessJobs">;

export interface EmailAccountProcessOptions {
  messages?: AdapterMessage[];
  maxMessages?: number;
  counters?: EmailReprocessCounters;
  failures?: EmailReprocessFailure[];
  reprocessExisting?: boolean;
}

interface Dependencies {
  store: ReviewStore;
  artifactStorage: ArtifactStorage;
  classifier?: EmailResponsesClassifier;
  now(): string;
  processAccount(
    organizationId: string,
    account: EmailAccountConfig,
    configuration: Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>,
    options?: EmailAccountProcessOptions,
  ): Promise<void>;
  semanticDedupe(organizationId: string, incidents: readonly Incident[]): Promise<void>;
}

export class EmailReviewService {
  private readonly activeReprocessJobs = new Set<string>();
  private readonly activeReclassifications = new Set<string>();

  constructor(private readonly dependencies: Dependencies) {}

  async createIncidents(input: {
    organizationId: string;
    intakeId: string;
    actor: string;
    reason: string;
    targetOverrides?: Record<string, string>;
  }): Promise<EmailIncidentCreationResult | undefined> {
    const detail = await this.dependencies.store.getEmailIntakeDetail(input.organizationId, input.intakeId);
    if (!detail) return undefined;
    const { intake } = detail;
    if (intake.failureReason && /scanner|clamav|infected|malware/iu.test(intake.failureReason))
      throw new Error("Scanner failures must be retried by the email worker.");
    if (intake.disposition !== "actionable" || !intake.issues.length)
      throw new Error("Only actionable reviewable email issues can be accepted.");
    const configuration = await this.dependencies.store.listEmailConfiguration(input.organizationId, { includeRuntimeDetails: false });
    const allowedTargets = new Set(configuration.repositories.map((repository) => repository.slug));
    const projectedIssues = intake.issues.map((issue) => {
      const targetId = input.targetOverrides?.[issue.id] ?? issue.targetId;
      if (!allowedTargets.has(targetId)) throw new Error("Email issue reroute must select an existing tenant repository.");
      return { ...issue, targetId };
    });
    validateClassifierForProjection(
      { disposition: "actionable", rationale: intake.classificationRationale ?? input.reason, issues: projectedIssues, conversationUpdateIncidentId: null },
      [...allowedTargets],
      detail.attachments.filter((attachment) => attachment.scanState === "clean").map((attachment) => attachment.id),
      [],
      intake.normalizedBody.length,
    );
    const mappings: EmailIncidentCreationResult["mappings"] = [];
    const issueIncidentIds = { ...(intake.issueIncidentIds ?? {}) };
    for (const issue of projectedIssues) {
      if (issue.category === "spam") continue;
      if (issueIncidentIds[issue.id]?.length) continue;
      const projected = projectEmailIncidents({ intake, receipt: { id: intake.receiptId }, issue, repositorySlug: issue.targetId, occurredAt: intake.createdAt });
      const saved = await this.dependencies.store.createEmailIncident(projected);
      mappings.push({ issueId: issue.id, incidentId: saved.incident.id, repositorySlug: issue.targetId, created: saved.created });
      issueIncidentIds[issue.id] = [...new Set([...(issueIncidentIds[issue.id] ?? []), saved.incident.id])].slice(0, 10);
      if (saved.created) await this.dependencies.semanticDedupe(input.organizationId, [saved.incident]);
      else if (saved.incident.origin === "email" && saved.incident.email?.receiptId === intake.receiptId && saved.incident.email.issueId === issue.id) {
        if (!saved.incident.clusterAssessment) await this.dependencies.semanticDedupe(input.organizationId, [saved.incident]);
      } else {
        await this.dependencies.store.linkEmailIncidentOccurrence(input.organizationId, saved.incident.id, intake.id);
      }
    }
    if (!mappings.length) throw new Error("The reviewable email has no actionable issue to accept.");
    await this.dependencies.store.saveEmailIntake(EmailIntakeRecordSchema.parse({
      ...intake,
      status: "classified",
      issues: projectedIssues,
      issueIds: projectedIssues.map((issue) => issue.id),
      issueIncidentIds,
      incidentIds: [...new Set([...intake.incidentIds, ...mappings.map((mapping) => mapping.incidentId)])].slice(0, 10),
      updatedAt: this.dependencies.now(),
      failureReason: undefined,
    }));
    await this.dependencies.store.recordAudit({
      organizationId: input.organizationId,
      actor: input.actor,
      action: "email-intake.incidents-create",
      targetType: "email-intake",
      targetId: intake.id,
      reason: `${mappings.length} classifier-proposed issue${mappings.length === 1 ? "" : "s"} mapped to incidents.`,
      outcome: "succeeded",
    });
    return EmailIncidentCreationResultSchema.parse({ intakeId: intake.id, mappings });
  }

  async evaluateFilters(input: { organizationId: string; intakeId: string; actor: string }): Promise<{ intake: EmailIntakeRecord; assessment: EmailFilterAssessment } | undefined> {
    const detail = await this.dependencies.store.getEmailIntakeDetail(input.organizationId, input.intakeId);
    if (!detail) return undefined;
    const configuration = await this.dependencies.store.listEmailConfiguration(input.organizationId, { includeRuntimeDetails: false });
    const account = configuration.accounts.find((candidate) => candidate.id === detail.intake.accountId);
    if (!account) throw new Error("The intake mailbox account is no longer configured.");
    const assessment = this.filterAssessment(detail.intake, configuration.filters.filter((filter) => account.filterIds.includes(filter.id)), configuration);
    const intake = await this.dependencies.store.saveEmailFilterAssessment(input.organizationId, input.intakeId, assessment, input.actor);
    return intake ? { intake, assessment } : undefined;
  }

  async reclassify(input: { organizationId: string; intakeId: string; actor: string }): Promise<EmailIntakeRecord | undefined> {
    if (!this.dependencies.classifier) throw new Error("Email classifier is not configured.");
    const detail = await this.dependencies.store.getEmailIntakeDetail(input.organizationId, input.intakeId);
    if (!detail) return undefined;
    if (!detail.intake.filterAssessment?.matches.length)
      throw new Error("This email does not match the current routing filters.");
    if (detail.intake.reclassification?.status === "queued" || detail.intake.reclassification?.status === "running")
      return detail.intake;
    const now = this.dependencies.now();
    const queued = await this.dependencies.store.saveEmailIntake(EmailIntakeRecordSchema.parse({
      ...detail.intake,
      status: "pending",
      failureReason: undefined,
      reclassification: {
        status: "queued",
        requestedAt: now,
        requestedBy: input.actor,
        updatedAt: now,
      },
      updatedAt: now,
    }));
    await this.dependencies.store.recordAudit({
      organizationId: input.organizationId,
      actor: input.actor,
      action: "email-intake.reclassify",
      targetType: "email-intake",
      targetId: detail.intake.id,
      reason: "Email reclassification queued.",
      outcome: "attempted",
    });
    queueMicrotask(() => void this.runReclassification(input.organizationId, input.intakeId).catch(() => undefined));
    return queued;
  }

  async resumeReclassifications(): Promise<void> {
    for (const ref of await this.dependencies.store.listPendingEmailReclassificationRefs())
      queueMicrotask(() => void this.runReclassification(ref.organizationId, ref.intakeId).catch(() => undefined));
  }

  private async runReclassification(organizationId: string, intakeId: string): Promise<void> {
    const key = `${organizationId}:${intakeId}`;
    if (this.activeReclassifications.has(key)) return;
    this.activeReclassifications.add(key);
    try {
      const classifier = this.dependencies.classifier;
      if (!classifier) throw new Error("Email classifier is not configured.");
      let detail = await this.dependencies.store.getEmailIntakeDetail(organizationId, intakeId);
      if (!detail || (detail.intake.reclassification?.status !== "queued" && detail.intake.reclassification?.status !== "running")) return;
      const startedAt = this.dependencies.now();
      const running = await this.dependencies.store.saveEmailIntake(EmailIntakeRecordSchema.parse({
        ...detail.intake,
        reclassification: {
          ...detail.intake.reclassification,
          status: "running",
          updatedAt: startedAt,
          error: undefined,
        },
        updatedAt: startedAt,
      }));
      detail = { ...detail, intake: running };
      const configuration = await this.dependencies.store.listEmailConfiguration(organizationId, { includeRuntimeDetails: false });
      const account = configuration.accounts.find((candidate) => candidate.id === detail.intake.accountId);
      const assessment = this.filterAssessment(
        detail.intake,
        configuration.filters.filter((filter) => account?.filterIds.includes(filter.id)),
        configuration,
      );
      if (!assessment.matches.length) throw new Error("This email does not match the current routing filters.");
      const targets = [...new Map(assessment.matches.map((match) => [match.targetId, { id: match.targetId, label: match.label, repositorySlug: match.repositorySlug }])).values()];
      const attachments = await Promise.all(detail.attachments.filter((attachment) => attachment.scanState === "clean" && attachment.artifactId).map(async (attachment) => {
        let text: string | undefined;
        let imageDataUrl: string | undefined;
        if (attachment.decodedArtifactId) {
          const artifact = await this.dependencies.store.getArtifact(organizationId, attachment.decodedArtifactId);
          if (artifact?.category === "email-decoded-evidence" && Date.parse(artifact.expiresAt) > Date.now())
            text = new TextDecoder().decode(await this.dependencies.artifactStorage.get(artifact.objectKey)).slice(0, 100_000);
        } else if ((attachment.detectedMime ?? attachment.declaredMime)?.startsWith("image/")) {
          const artifact = await this.dependencies.store.getArtifact(organizationId, attachment.artifactId!);
          if (artifact?.category === "email-attachment" && Date.parse(artifact.expiresAt) > Date.now()) {
            const bytes = await this.dependencies.artifactStorage.get(artifact.objectKey);
            imageDataUrl = `data:${attachment.detectedMime ?? attachment.declaredMime};base64,${Buffer.from(bytes).toString("base64")}`;
          }
        }
        return { id: attachment.id, filename: attachment.filename, mime: attachment.detectedMime ?? attachment.declaredMime ?? "application/octet-stream", ...(text ? { text } : {}), ...(imageDataUrl ? { imageDataUrl } : {}) };
      }));
      const result = validateClassifierForProjection((await classifier.classify({
        model: classifierModel(classifier),
        endpoint: classifierEndpoint(classifier),
        sender: detail.intake.sender,
        subject: detail.intake.subject,
        recipientRole: detail.intake.recipientRole,
        normalizedBody: detail.intake.normalizedBody,
        authoredContribution: detail.intake.authoredContribution,
        allowedConversationIncidentIds: [],
        allowedTargets: targets,
        attachments,
      })).result, targets.map((target) => target.id), attachments.map((attachment) => attachment.id), [], detail.intake.normalizedBody.length);
      const decisions = new Map<string, "incident-evidence" | "signature-or-boilerplate">();
      const attachmentDecisions = result.attachmentDecisions?.length > 0
        ? result.attachmentDecisions
        : result.issues.flatMap((issue) => issue.attachments);
      for (const decision of attachmentDecisions) {
        if (decision.relevance === "incident-evidence" || !decisions.has(decision.attachmentId))
          decisions.set(decision.attachmentId, decision.relevance);
      }
      for (const offered of attachments) {
        const attachment = detail.attachments.find((candidate) => candidate.id === offered.id);
        if (attachment) await this.dependencies.store.saveEmailAttachment({
          ...attachment,
          relevance: decisions.get(attachment.id) ?? "incident-evidence",
        });
      }
      const lowConfidence = result.issues.some((issue) => issue.confidence < configuration.confidenceThreshold);
      const completedAt = this.dependencies.now();
      await this.dependencies.store.saveEmailIntake(EmailIntakeRecordSchema.parse({
        ...detail.intake,
        disposition: result.disposition,
        status: lowConfidence ? "pending" : "classified",
        issues: result.issues,
        issueIds: result.issues.map((issue) => issue.id),
        classificationResult: result,
        classificationModel: classifierModel(classifier),
        classificationRationale: result.rationale,
        processingAttempts: detail.intake.processingAttempts + 1,
        failureReason: lowConfidence ? "low-confidence" : undefined,
        reclassification: {
          ...detail.intake.reclassification,
          status: "succeeded",
          updatedAt: completedAt,
          error: undefined,
        },
        updatedAt: completedAt,
      }));
      // The rewritten issue list may have renamed the issues that already
      // produced incidents. Remap those incidents and regenerate their
      // classifier-derived summaries so promotion never dangles on a
      // superseded issue id.
      if (!lowConfidence && result.disposition === "actionable")
        await this.dependencies.store.refreshEmailIncidentsForIntake(organizationId, intakeId);
      await this.dependencies.store.recordAudit({
        organizationId,
        actor: detail.intake.reclassification?.requestedBy ?? "email-ingestion-worker",
        action: "email-intake.reclassify",
        targetType: "email-intake",
        targetId: detail.intake.id,
        reason: `${result.disposition}; ${result.issues.length} proposed issue${result.issues.length === 1 ? "" : "s"}.`,
        outcome: "succeeded",
      });
    } catch (error) {
      const detail = await this.dependencies.store.getEmailIntakeDetail(organizationId, intakeId).catch(() => undefined);
      if (detail) {
        const reason = boundedFailureReason(error, "Email classification failed.");
        const failedAt = this.dependencies.now();
        await this.dependencies.store.saveEmailIntake(EmailIntakeRecordSchema.parse({
          ...detail.intake,
          status: "pending",
          processingAttempts: detail.intake.processingAttempts + 1,
          failureReason: reason,
          reclassification: {
            ...(detail.intake.reclassification ?? {
              requestedAt: failedAt,
              requestedBy: "email-ingestion-worker",
            }),
            status: "failed",
            updatedAt: failedAt,
            error: reason,
          },
          updatedAt: failedAt,
        }));
        await this.dependencies.store.recordAudit({
          organizationId,
          actor: detail.intake.reclassification?.requestedBy ?? "email-ingestion-worker",
          action: "email-intake.reclassify",
          targetType: "email-intake",
          targetId: intakeId,
          reason,
          outcome: "failed",
        });
      }
    } finally {
      this.activeReclassifications.delete(key);
    }
  }

  filterAssessment(intake: EmailIntakeRecord, filters: readonly EmailFilter[], configuration: Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>): EmailFilterAssessment {
    return emailFilterAssessment(intake, filters, configuration, this.dependencies.now());
  }

  async startReprocess(input: { organizationId: string; actor: string; request: EmailReprocessRequest }): Promise<EmailReprocessJob> {
    const configuration = await this.dependencies.store.listEmailConfiguration(input.organizationId, { includeRuntimeDetails: false });
    const inProgress = (await this.dependencies.store.listEmailReprocessJobs(input.organizationId))
      .some((job) => job.status === "queued" || job.status === "running");
    if (inProgress) throw new Error("An email reprocess job is already running.");
    const enabled = new Set(configuration.accounts.filter((account) => account.enabled).map((account) => account.id));
    if (input.request.accountIds.some((id) => !enabled.has(id))) throw new Error("Reprocessing may use only enabled tenant mailbox accounts.");
    if (input.request.mode === "lookback") {
      const start = Date.parse(input.request.startAt!);
      const end = Date.parse(input.request.endAt!);
      const now = Date.parse(this.dependencies.now());
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("The lookback range is invalid.");
      if (end > now) throw new Error("Email lookback cannot end in the future.");
    }
    const now = this.dependencies.now();
    const job = EmailReprocessJobSchema.parse({ id: `email_reprocess_${randomUUID()}`, organizationId: input.organizationId, request: input.request, status: "queued", counters: emptyCounters(), createdAt: now, updatedAt: now, createdBy: input.actor });
    await this.dependencies.store.saveEmailReprocessJob(job);
    await this.dependencies.store.recordAudit({
      organizationId: input.organizationId,
      actor: input.actor,
      action: "email-intake.reprocess",
      targetType: "email-reprocess-job",
      targetId: job.id,
      reason: `${input.request.mode}; ${input.request.accountIds.length} mailbox${input.request.accountIds.length === 1 ? "" : "es"}; maximum ${input.request.maxMessages}.`,
      outcome: "attempted",
    });
    queueMicrotask(() => void this.runReprocessJob(job.id, input.organizationId));
    return job;
  }

  async resumeReprocessJobs(): Promise<void> {
    const data = (await this.dependencies.store.backend.read({ collections: ["emailReprocessJobs"] })) as BrokerData;
    for (const organizationId of new Set(data.emailReprocessJobs.map((job) => job.organizationId))) {
      for (const job of await this.dependencies.store.listEmailReprocessJobs(organizationId))
        if (job.status === "queued" || job.status === "running") queueMicrotask(() => void this.runReprocessJob(job.id, organizationId));
    }
  }

  private async runReprocessJob(jobId: string, organizationId: string): Promise<void> {
    if (this.activeReprocessJobs.has(jobId)) return;
    this.activeReprocessJobs.add(jobId);
    try {
      const existing = await this.dependencies.store.getEmailReprocessJob(organizationId, jobId);
      if (!existing || existing.status === "succeeded" || existing.status === "failed") return;
      let job = EmailReprocessJobSchema.parse({
        ...existing,
        status: "running",
        counters: emptyCounters(),
        failures: [],
        updatedAt: this.dependencies.now(),
        error: undefined,
      });
      await this.dependencies.store.saveEmailReprocessJob(job);
      const configuration = await this.dependencies.store.listEmailConfiguration(organizationId, { includeRuntimeDetails: false });
      const accounts = configuration.accounts.filter((account) => account.enabled && job.request.accountIds.includes(account.id));
      if (accounts.length !== job.request.accountIds.length) throw new Error("A selected mailbox is no longer enabled.");
      const counters = { ...job.counters };
      const failures = [...job.failures];
      const routableAccounts = accounts.filter((account) => {
        const routable = configuration.filters.some((filter) =>
          filter.enabled && account.filterIds.includes(filter.id));
        if (!routable) {
          counters.failed += 1;
          appendReprocessFailure(failures, account.id, "configuration", "No enabled routing filters are assigned to this mailbox.");
        }
        return routable;
      });
      const saveProgress = async () => {
        job = EmailReprocessJobSchema.parse({ ...job, counters, failures, updatedAt: this.dependencies.now() });
        await this.dependencies.store.saveEmailReprocessJob(job);
      };
      if (routableAccounts.length !== accounts.length) await saveProgress();
      if (job.request.mode === "lookback") {
        const selected: Array<{ account: EmailAccountConfig; message: AdapterMessage }> = [];
        for (const account of routableAccounts) {
          try {
            const messages = await this.fetchLookbackMessages(organizationId, account, job.request.startAt!, job.request.endAt!, job.request.maxMessages);
            selected.push(...messages.map((message) => ({ account, message })));
          } catch (error) {
            counters.failed += 1;
            appendReprocessFailure(failures, account.id, "fetch", boundedFailureReason(error, "Mailbox messages could not be retrieved."));
            await saveProgress();
          }
        }
        selected.sort((left, right) => Date.parse(right.message.receivedAt ?? "") - Date.parse(left.message.receivedAt ?? ""));
        const newest = selected.slice(0, job.request.maxMessages);
        for (const account of routableAccounts) {
          const messages = newest.filter((entry) => entry.account.id === account.id).map((entry) => entry.message);
          if (messages.length) {
            await this.dependencies.processAccount(organizationId, account, configuration, { messages, counters, failures, reprocessExisting: true });
            await saveProgress();
          }
        }
      } else {
        for (const account of routableAccounts) {
          const remaining = job.request.maxMessages - counters.examined;
          if (remaining <= 0) break;
          await this.dependencies.processAccount(organizationId, account, configuration, { maxMessages: remaining, counters, failures });
          await saveProgress();
        }
      }
      const failedWithoutExaminingMessages = counters.failed > 0 && counters.examined === 0;
      job = EmailReprocessJobSchema.parse({
        ...job,
        status: failedWithoutExaminingMessages ? "failed" : "succeeded",
        counters,
        failures,
        ...(failedWithoutExaminingMessages ? { error: "No messages could be processed." } : { error: undefined }),
        updatedAt: this.dependencies.now(),
      });
      await this.dependencies.store.saveEmailReprocessJob(job);
    } catch (error) {
      const current = await this.dependencies.store.getEmailReprocessJob(organizationId, jobId);
      if (current) await this.dependencies.store.saveEmailReprocessJob(EmailReprocessJobSchema.parse({ ...current, status: "failed", error: error instanceof Error ? error.message.slice(0, 2_000) : "Email reprocessing failed.", updatedAt: this.dependencies.now() }));
    } finally { this.activeReprocessJobs.delete(jobId); }
  }

  private async fetchLookbackMessages(organizationId: string, account: EmailAccountConfig, startAt: string, endAt: string, limit: number): Promise<AdapterMessage[]> {
    if (!account.credentialId) throw new Error("Mailbox credential is not configured.");
    const stored = await this.dependencies.store.getWorkerEmailCredential(organizationId, account.credentialId);
    if (!stored || stored.adapterId !== account.adapterId) throw new Error("Mailbox credential is unavailable.");
    let credential = parseAdapterCredential(account.adapterId, stored.identity, stored.secret);
    if (account.adapterId !== "imap") {
      const refreshed = await refreshEmailOAuthCredential(account.adapterId, credential);
      if (!refreshed) throw new Error("Mailbox OAuth connection is unavailable.");
      credential = refreshed;
    }
    const adapter = createAdapter(account, credential, configuredImapHosts());
    if (!adapter.lookback) throw new Error("Mailbox adapter does not support lookback.");
    return adapter.lookback(account, startAt, endAt, limit, credential);
  }
}

function emptyCounters(): EmailReprocessCounters {
  return EmailReprocessCountersSchema.parse({ examined: 0, duplicates: 0, matched: 0, classified: 0, incidents: 0, hiddenUnmatched: 0, failed: 0 });
}

function appendReprocessFailure(
  failures: EmailReprocessFailure[],
  accountId: EmailAccountConfig["id"],
  stage: EmailReprocessFailure["stage"],
  reason: string,
): void {
  if (failures.length >= 100) return;
  const bounded = reason.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 500);
  failures.push({ accountId, stage, reason: bounded || "Mailbox processing failed." });
}

function boundedFailureReason(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return (message || fallback).replace(/[\u0000-\u001f\u007f]+/gu, " ").slice(0, 500);
}

/** Pure filter evaluation shared by saved assessments and the dry run. */
export function emailFilterAssessment(
  intake: EmailIntakeRecord,
  filters: readonly EmailFilter[],
  configuration: Awaited<ReturnType<BrokerStore["listEmailConfiguration"]>>,
  evaluatedAt: string,
): EmailFilterAssessment {
  const routing = collectAllowedEmailTargets(filters, { senders: [intake.sender], recipients: intake.recipients, subject: intake.subject, body: intake.normalizedBody }, (target) => resolveTarget(configuration, target));
  const byFilter = new Map(filters.map((filter) => [filter.id, filter.label]));
  return EmailFilterAssessmentSchema.parse({
    revisionId: configuration.revisionId,
    evaluatedAt,
    matches: routing.matches.map((match) => ({ filterId: match.filterId, label: byFilter.get(match.filterId) ?? match.target.label, targetId: match.target.id, repositorySlug: match.target.repositorySlug })),
  });
}
