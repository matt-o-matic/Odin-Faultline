import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJson,
  DuplicateClassificationResultSchema,
  EmailClassifierResultSchema,
  type EmailClassifierResult,
  type EmailDeliveryReceipt,
  type EmailIncidentMetadata,
  type EmailIntakeRecord,
  type EmailIssueCandidate,
  type Incident,
} from "@faultline/contracts";
import { applyDuplicateClassification } from "../store-duplicate-classification.js";
import { computePriority } from "../store-data.js";
import type { BrokerData } from "../store-data.js";

export interface EmailIncidentProjectionInput {
  intake: Pick<EmailIntakeRecord, "id" | "organizationId" | "accountId" | "subject" | "sender" | "receiptId" | "conversationId">;
  receipt: Pick<EmailDeliveryReceipt, "id">;
  issue: EmailIssueCandidate;
  repositorySlug: string;
  occurredAt?: string;
}

export function projectEmailIncidents(input: EmailIncidentProjectionInput): Incident {
  const occurredAt = input.occurredAt ?? new Date().toISOString();
  const targetError = {
    organizationId: input.intake.organizationId,
    source: "manual" as const,
    service: "email",
    environment: "email",
    severity: input.issue.category.startsWith("bug-") ? "error" as const : "warning" as const,
    message: input.issue.summary,
    occurredAt,
    repository: { slug: input.repositorySlug },
    attributes: {
      emailCategory: input.issue.category,
      emailIntakeId: input.intake.id,
      emailIssueId: input.issue.id,
    },
  };
  const fingerprint = createHash("sha256")
    .update(`${input.intake.organizationId}\0${input.repositorySlug}\0${input.issue.category}\0${input.issue.title}\0${input.issue.summary}`)
    .digest("hex");
  const metadata: EmailIncidentMetadata = {
    intakeId: input.intake.id,
    issueId: input.issue.id,
    accountId: input.intake.accountId,
    receiptId: input.receipt.id,
    conversationId: input.intake.conversationId,
    sender: input.intake.sender,
    subject: input.intake.subject,
    category: input.issue.category,
    targetId: input.issue.targetId,
    summary: input.issue.summary,
    rationale: input.issue.rationale,
    attachmentIds: input.issue.attachments
      .filter((attachment) =>
        attachment.relevance === "incident-evidence"
        && attachment.selectedByDefault)
      .map((attachment) => attachment.attachmentId),
  };
  const incident: Incident = {
    id: `inc_${randomUUID()}`,
    organizationId: input.intake.organizationId,
    correlationId: `cor_${randomUUID()}`,
    traceId: `trace_${randomUUID()}`,
    fingerprint,
    state: "open",
    status: "new",
    severity: targetError.severity,
    title: input.issue.title,
    error: targetError,
    occurrences: 1,
    firstSeenAt: occurredAt,
    lastSeenAt: occurredAt,
    timeline: [{ id: randomUUID(), at: occurredAt, kind: "observed", label: "Email incident opened", detail: `${input.issue.category} · ${input.intake.sender}` }],
    priority: undefined,
    origin: "email",
    email: metadata,
  };
  incident.priority = computePriority(incident);
  return incident;
}

export interface IncidentSemanticCandidate {
  id: string;
  repositorySlug?: string;
  title: string;
  summary: string;
}

export type EmailSemanticDedupeResult =
  | { verdict: "unique"; rationale: string }
  | { verdict: "possible-duplicate" | "likely-duplicate"; candidateIncidentId: string; rationale: string };

/**
 * Select only same-tenant/same-repository candidates. The caller invokes the
 * configured Hub Responses classifier after the new incident exists; this
 * helper never calls a Device/Codex classifier and never merges by thread,
 * sender, subject, or attachment alone.
 */
export function selectEmailSemanticCandidates(
  incidents: readonly Incident[],
  created: Incident,
  maxCandidates = 8,
): IncidentSemanticCandidate[] {
  return incidents
    .filter((incident) => incident.organizationId === created.organizationId
      && incident.id !== created.id
      && incident.error.repository?.slug === created.error.repository?.slug
      && (created.origin !== "email"
        || incident.origin !== "email"
        || incident.email?.targetId === created.email?.targetId)
      && !incident.duplicateOfIncidentId)
    .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt))
    .slice(0, maxCandidates)
    .map((incident) => ({
      id: incident.id,
      repositorySlug: incident.error.repository?.slug,
      title: incident.title,
      summary: incident.email?.summary ?? incident.error.message,
    }));
}

/**
 * Apply a Hub email semantic verdict through the existing guarded incident
 * cluster implementation. This is intentionally a document-level helper so
 * callers can keep the new incident creation transaction separate from the
 * second dedupe stage while retaining correction, stale-primary, active-run,
 * and collapsed-child safeguards.
 */
export function applyEmailSemanticDedupeToDocument(
  data: BrokerData,
  created: Incident,
  assessment: EmailSemanticDedupeResult,
  now = new Date().toISOString(),
): { suppressPromotion: boolean; linkedPrimaryId?: string } {
  const candidateRecords = selectEmailSemanticCandidates(data.incidents, created, 8)
    .map((candidate) => data.incidents.find((incident) => incident.id === candidate.id))
    .filter((candidate): candidate is Incident => Boolean(candidate));
  const offered = new Set(candidateRecords.map((candidate) => candidate.id));
  const candidateIncidentId = assessment.verdict === "unique" ? undefined : assessment.candidateIncidentId;
  const result = DuplicateClassificationResultSchema.parse({
    verdict: assessment.verdict,
    ...(candidateIncidentId ? { candidateIncidentId } : {}),
    ...(assessment.verdict !== "unique" ? { causalEvidence: assessment.rationale } : {}),
    rationale: assessment.rationale,
    modelId: "hub-email",
    classifiedAt: now,
  });
  const task = {
    id: `tri_email_${randomUUID()}`,
    organizationId: created.organizationId,
    incidentId: created.id,
    state: "complete" as const,
    error: created.error,
    includeMini: false,
    duplicateCandidates: candidateRecords.map((candidate) => ({
      incidentId: candidate.id,
      fingerprint: candidate.fingerprint,
      title: candidate.title,
      ...(candidate.canonicalTitle ? { canonicalTitle: candidate.canonicalTitle } : {}),
      occurrences: candidate.occurrences,
      lastSeenAt: candidate.lastSeenAt,
      error: candidate.error,
    })),
    createdAt: now,
    updatedAt: now,
    attempts: 1,
  };
  if (candidateIncidentId && !offered.has(candidateIncidentId)) {
    return applyDuplicateClassification(data, task, created, {
      ...result,
      verdict: "unique",
      candidateIncidentId: undefined,
      causalEvidence: undefined,
      rationale: "The Hub returned a candidate outside the bounded same-tenant pool; proceeding as unique.",
      failOpen: true,
    }, now);
  }
  const applied = applyDuplicateClassification(data, task, created, result, now);
  if (applied.linkedPrimaryId && created.email) {
    const primary = data.incidents.find((incident) =>
      incident.organizationId === created.organizationId
      && incident.id === applied.linkedPrimaryId);
    if (
      primary?.origin === "email"
      && primary.email?.intakeId === created.email.intakeId
      && primary.email.receiptId === created.email.receiptId
    ) {
      primary.email = created.email;
      primary.title = created.title;
      primary.error = created.error;
      primary.severity = created.severity;
      primary.priority = created.priority;
      primary.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: "Email classification refreshed",
        detail: "Incident evidence and classifier metadata were reconciled from the source email.",
      });
      primary.timeline = primary.timeline.slice(0, 60);
    }
  }
  return applied;
}

/**
 * Reclassification rewrites an intake's issue candidates, which can strand an
 * already-projected incident on an issue id that no longer exists. Remap every
 * such incident onto the current classification (same routing target, same
 * category preferred) and regenerate its title, summary, severity, evidence
 * selection, and priority from the winning candidate. Incidents whose target
 * no longer matches any current issue are left untouched; the promotion routes
 * fall back to the incident's own email snapshot for those.
 */
export function refreshEmailIncidentsFromClassification(
  data: Pick<BrokerData, "incidents">,
  intake: EmailIntakeRecord,
  now = new Date().toISOString(),
): { refreshedIncidentIds: string[]; issueIncidentIds: NonNullable<EmailIntakeRecord["issueIncidentIds"]> } {
  const issueIncidentIds: NonNullable<EmailIntakeRecord["issueIncidentIds"]> = { ...(intake.issueIncidentIds ?? {}) };
  const refreshedIncidentIds: string[] = [];
  if (intake.disposition !== "actionable" || !intake.issues.length) return { refreshedIncidentIds, issueIncidentIds };
  const issueById = new Map(intake.issues.map((issue) => [issue.id, issue]));
  for (const incident of data.incidents) {
    if (
      incident.organizationId !== intake.organizationId
      || incident.origin !== "email"
      || incident.email?.intakeId !== intake.id
      || incident.state === "closed"
    ) continue;
    const issue = issueById.get(incident.email.issueId)
      ?? intake.issues.find((candidate) => candidate.category !== "spam"
        && candidate.targetId === incident.email?.targetId
        && candidate.category === incident.email?.category)
      ?? intake.issues.find((candidate) => candidate.category !== "spam"
        && candidate.targetId === incident.email?.targetId);
    if (!issue || issue.category === "spam") continue;
    const metadata: EmailIncidentMetadata = {
      intakeId: intake.id,
      issueId: issue.id,
      accountId: intake.accountId,
      receiptId: intake.receiptId,
      conversationId: intake.conversationId,
      sender: intake.sender,
      subject: intake.subject,
      category: issue.category,
      targetId: issue.targetId,
      summary: issue.summary,
      rationale: issue.rationale,
      attachmentIds: issue.attachments
        .filter((attachment) => attachment.relevance === "incident-evidence" && attachment.selectedByDefault)
        .map((attachment) => attachment.attachmentId),
    };
    const changed = canonicalJson(incident.email) !== canonicalJson(metadata) || incident.title !== issue.title;
    if (!changed) {
      issueIncidentIds[issue.id] = [...new Set([...(issueIncidentIds[issue.id] ?? []), incident.id])].slice(0, 10);
      continue;
    }
    incident.email = metadata;
    incident.title = issue.title;
    incident.severity = issue.category.startsWith("bug-") ? "error" : "warning";
    incident.error = {
      ...incident.error,
      severity: incident.severity,
      message: issue.summary,
      attributes: {
        ...incident.error.attributes,
        emailCategory: issue.category,
        emailIntakeId: intake.id,
        emailIssueId: issue.id,
      },
    };
    incident.priority = computePriority(incident);
    incident.timeline.unshift({
      id: randomUUID(),
      at: now,
      kind: "status",
      label: "Email classification refreshed",
      detail: "Incident evidence and classifier metadata were reconciled from the source email.",
    });
    incident.timeline = incident.timeline.slice(0, 60);
    issueIncidentIds[issue.id] = [...new Set([...(issueIncidentIds[issue.id] ?? []), incident.id])].slice(0, 10);
    refreshedIncidentIds.push(incident.id);
  }
  return { refreshedIncidentIds, issueIncidentIds };
}

export function validateClassifierForProjection(
  result: unknown,
  allowedTargetIds: readonly string[],
  allowedAttachmentIds: readonly string[] = [],
  allowedConversationIncidentIds: readonly string[] = [],
  normalizedBodyLength?: number,
): EmailClassifierResult {
  const parsed = EmailClassifierResultSchema.parse(result);
  const allowed = new Set(allowedTargetIds);
  const attachments = new Set(allowedAttachmentIds);
  const conversations = new Set(allowedConversationIncidentIds);
  // An empty offered set is still a set: a model may not invent a linked
  // incident merely because the caller had no bounded conversation matches.
  if (parsed.conversationUpdateIncidentId !== null && !conversations.has(parsed.conversationUpdateIncidentId)) {
    throw new Error("Email conversation incident is not an allowed tenant-scoped candidate.");
  }
  for (const issue of parsed.issues) {
    if (!allowed.has(issue.targetId)) throw new Error("Email issue target is not an allowed routing target.");
    if (normalizedBodyLength !== undefined && issue.sourceSpans.some((span) => span.end > normalizedBodyLength)) {
      throw new Error("Email issue source span is outside the normalized message.");
    }
    for (const attachment of issue.attachments) {
      if (!attachments.has(attachment.attachmentId)) throw new Error("Email issue attachment is not a clean offered attachment.");
    }
  }
  return parsed;
}
