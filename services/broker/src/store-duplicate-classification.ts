import { randomUUID } from "node:crypto";
import type {
  DuplicateClassificationResult,
  Incident,
  ObservedError,
  TriageTask,
} from "@faultline/contracts";
import type { BrokerData } from "./store-data.js";
import { hasEngineSession } from "./store-work-helpers.js";
import { hasOdinReportIdentity } from "./odin-report-identity.js";

const CANDIDATE_LIMIT = 8;
const ALIAS_LIMIT = 200;
const VARIANT_LIMIT = 50;
const CHAIN_LIMIT = 16;

/**
 * Selects the bounded candidate pool a semantic duplicate classification
 * may choose from: incidents in the same organization, repository,
 * service, and environment, excluding the incident being triaged,
 * already-linked duplicates, and resolved incidents. Newest activity
 * first, capped at the contract limit.
 */
export function selectDuplicateCandidates(
  data: BrokerData,
  incident: Incident,
  error: ObservedError,
): TriageTask["duplicateCandidates"] {
  if (hasOdinReportIdentity(incident)) return undefined;
  const linkedByPrimary = new Map<string, Incident[]>();
  for (const candidate of data.incidents) {
    if (!candidate.duplicateOfIncidentId) continue;
    const linked = linkedByPrimary.get(candidate.duplicateOfIncidentId) ?? [];
    linked.push(candidate);
    linkedByPrimary.set(candidate.duplicateOfIncidentId, linked);
  }
  const linkedCount = (candidate: Incident) =>
    linkedByPrimary.get(candidate.id)?.length ?? 0;
  const aggregateOccurrences = (candidate: Incident) =>
    candidate.occurrences
    + (linkedByPrimary.get(candidate.id) ?? [])
      .reduce((sum, linked) => sum + linked.occurrences, 0);
  const candidates = data.incidents
    .filter((candidate) =>
      candidate.organizationId === incident.organizationId
      && !hasOdinReportIdentity(candidate)
      && candidate.id !== incident.id
      && !candidate.duplicateOfIncidentId
      && candidate.state !== "closed"
      && candidate.state !== "blocked"
      && candidate.error.repository?.slug === error.repository?.slug
      && candidate.error.service === error.service
      && candidate.error.environment === error.environment)
    // Prefer an established cluster primary over an ungrouped peer when both
    // are plausible. This keeps later variants converging on one cluster.
    .sort((left, right) => linkedCount(right) - linkedCount(left)
      || aggregateOccurrences(right) - aggregateOccurrences(left)
      || right.lastSeenAt.localeCompare(left.lastSeenAt))
    .slice(0, CANDIDATE_LIMIT)
    .map((candidate) => ({
      incidentId: candidate.id,
      fingerprint: candidate.fingerprint,
      title: candidate.title,
      ...(candidate.canonicalTitle
        ? { canonicalTitle: candidate.canonicalTitle }
        : {}),
      occurrences: candidate.occurrences,
      linkedDuplicateCount: linkedCount(candidate),
      aggregateOccurrences: aggregateOccurrences(candidate),
      lastSeenAt: candidate.lastSeenAt,
      error: candidate.error,
    }));
  return candidates.length ? candidates : undefined;
}

/**
 * Whether a triage task created for this incident should carry the
 * candidate pool. Once an incident is classified or linked there is
 * nothing left to decide, so later occurrence tasks skip the model
 * call — except after a fail-open result, which the next occurrence
 * may retry.
 */
export function needsDuplicateClassification(incident: Incident): boolean {
  if (incident.duplicateOfIncidentId) return false;
  return !incident.clusterAssessment || incident.clusterAssessment.failOpen;
}

/**
 * Follows duplicate links to the primary incident. Returns undefined on
 * a dangling link, a cross-organization link, or a cycle.
 */
export function resolvePrimaryIncident(
  data: BrokerData,
  start: Incident,
): Incident | undefined {
  const seen = new Set<string>();
  let current = start;
  for (let hop = 0; hop < CHAIN_LIMIT; hop += 1) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    if (!current.duplicateOfIncidentId) return current;
    const next = data.incidents.find((candidate) =>
      candidate.id === current.duplicateOfIncidentId
      && candidate.organizationId === start.organizationId);
    if (!next) return undefined;
    current = next;
  }
  return undefined;
}

function timelineEvent(at: string, label: string, detail?: string) {
  return { id: randomUUID(), at, kind: "status" as const, label, detail };
}

/**
 * Rewrites a fingerprint across a primary's cluster metadata when a
 * member's legacy fingerprint is re-normalized at intake, so a later
 * separation removes the live key instead of leaving the stale one
 * behind.
 */
export function migrateClusterFingerprint(
  primary: Incident,
  previous: string,
  next: string,
): void {
  if (previous === next) return;
  if (primary.fingerprintAliases?.includes(previous)) {
    primary.fingerprintAliases = primary.fingerprintAliases.map((alias) =>
      alias === previous ? next : alias);
  }
  for (const variant of primary.variants ?? []) {
    if (variant.fingerprint === previous) variant.fingerprint = next;
  }
}

function recordVariant(primary: Incident, incident: Incident): void {
  const variants = primary.variants ?? [];
  const existing = variants.find((variant) =>
    variant.fingerprint === incident.fingerprint);
  if (existing) {
    existing.occurrences += incident.occurrences;
    if (incident.lastSeenAt > existing.lastSeenAt) {
      existing.lastSeenAt = incident.lastSeenAt;
    }
    if (incident.firstSeenAt < existing.firstSeenAt) {
      existing.firstSeenAt = incident.firstSeenAt;
    }
  } else {
    variants.push({
      fingerprint: incident.fingerprint,
      occurrences: incident.occurrences,
      firstSeenAt: incident.firstSeenAt,
      lastSeenAt: incident.lastSeenAt,
      error: incident.error,
    });
    if (variants.length > VARIANT_LIMIT) {
      variants.sort((left, right) =>
        left.lastSeenAt.localeCompare(right.lastSeenAt));
      variants.splice(0, variants.length - VARIANT_LIMIT);
    }
  }
  primary.variants = variants;
}

function failOpenAssessment(
  original: DuplicateClassificationResult,
  reason: string,
): DuplicateClassificationResult {
  return {
    verdict: "unique",
    rationale: `${reason} Original verdict: ${original.verdict} — ${original.rationale}`.slice(0, 4_000),
    ...(original.modelId ? { modelId: original.modelId } : {}),
    failOpen: true,
    classifiedAt: original.classifiedAt,
  };
}

function recordSuggestion(
  incident: Incident,
  primary: Incident,
  result: DuplicateClassificationResult,
  now: string,
  downgraded: boolean,
): void {
  const active = incident.duplicateSuggestion
    && !incident.duplicateSuggestion.dismissedAt;
  if (!active) {
    incident.duplicateSuggestion = {
      incidentId: primary.id,
      rationale: result.rationale,
      createdAt: now,
    };
  }
  incident.timeline.unshift(timelineEvent(
    now,
    downgraded
      ? "Possible duplicate suggested (auto-link skipped)"
      : "Possible duplicate suggested",
    `May be the same failure as “${primary.canonicalTitle ?? primary.title}”.`,
  ));
}

/**
 * Applies a duplicate classification verdict inside the
 * triage-completion transaction. `likely-duplicate` collapses the
 * triaged incident under the primary (link, alias, variant, canonical
 * title), suppresses promotion, and reports the primary so the caller
 * can fold the cluster evidence; `possible-duplicate` records a
 * non-blocking suggestion; anything unverifiable is recorded fail-open
 * as unique. Model failure never merges incidents, and a verdict that
 * predates an operator correction is discarded — the operator's
 * decision supersedes any in-flight classification.
 */
export function applyDuplicateClassification(
  data: BrokerData,
  task: TriageTask,
  incident: Incident,
  result: DuplicateClassificationResult,
  now: string,
): { suppressPromotion: boolean; linkedPrimaryId?: string } {
  const correctedSinceTask = incident.corrections?.some((correction) =>
    correction.at > task.createdAt);
  if (correctedSinceTask) {
    // The verdict predates an operator correction. Discard it without
    // touching the operator-era cluster state.
    incident.timeline.unshift(timelineEvent(
      now,
      "Duplicate classification discarded",
      "An operator correction was recorded after this classification started; the operator's decision stands.",
    ));
    incident.timeline = incident.timeline.slice(0, 60);
    return { suppressPromotion: false };
  }
  if (result.verdict === "unique") {
    if (incident.duplicateOfIncidentId) {
      // A racing unique verdict never unlinks an established cluster;
      // the collapsed incident still must not promote its own run.
      return { suppressPromotion: true };
    }
    incident.clusterAssessment = result;
    if (result.canonicalTitle) incident.canonicalTitle = result.canonicalTitle;
    if (result.failOpen) {
      incident.timeline.unshift(timelineEvent(
        now,
        "Duplicate classification failed open",
        result.rationale,
      ));
    }
    return { suppressPromotion: false };
  }

  const offered = new Set(
    (task.duplicateCandidates ?? []).map((candidate) => candidate.incidentId),
  );
  const candidateId = result.candidateIncidentId;
  const candidate = candidateId && offered.has(candidateId)
    ? data.incidents.find((record) =>
        record.id === candidateId
        && record.organizationId === incident.organizationId)
    : undefined;
  const primary = candidate
    ? resolvePrimaryIncident(data, candidate)
    : undefined;
  if (!primary || primary.id === incident.id) {
    incident.clusterAssessment = failOpenAssessment(
      result,
      "The classified candidate was not in the offered pool or no longer resolves to a primary incident; proceeding as unique.",
    );
    incident.timeline.unshift(timelineEvent(
      now,
      "Duplicate classification failed open",
      incident.clusterAssessment.rationale,
    ));
    return { suppressPromotion: false };
  }

  if (result.verdict === "possible-duplicate") {
    incident.clusterAssessment = result;
    if (result.canonicalTitle) incident.canonicalTitle = result.canonicalTitle;
    recordSuggestion(incident, primary, result, now, false);
    return { suppressPromotion: false };
  }

  const incidentJobs = data.jobs.filter((job) =>
    job.incidentId === incident.id);
  const hasRun = incidentJobs.some(hasEngineSession);
  const isPrimaryItself = data.incidents.some((record) =>
    record.duplicateOfIncidentId === incident.id
    || record.combinedInvestigation?.primaryIncidentId === incident.id);
  const alreadyLinked = Boolean(incident.duplicateOfIncidentId || incident.combinedInvestigation);
  if (alreadyLinked) {
    incident.clusterAssessment = result;
    return { suppressPromotion: true };
  }
  // Candidate eligibility can go stale while the model runs: a primary
  // resolved since selection must not silently absorb an active
  // failure, so the verdict downgrades to a suggestion.
  if (hasRun || isPrimaryItself || primary.state === "closed") {
    incident.clusterAssessment = result;
    recordSuggestion(incident, primary, result, now, true);
    return { suppressPromotion: false };
  }

  incident.duplicateOfIncidentId = primary.id;
  incident.clusterAssessment = result;
  incident.duplicateSuggestion = undefined;
  const aliases = primary.fingerprintAliases ?? [];
  if (
    !aliases.includes(incident.fingerprint)
    && aliases.length < ALIAS_LIMIT
  ) {
    aliases.push(incident.fingerprint);
  }
  primary.fingerprintAliases = aliases;
  recordVariant(primary, incident);
  if (result.canonicalTitle) primary.canonicalTitle = result.canonicalTitle;
  if (incident.lastSeenAt > primary.lastSeenAt) {
    primary.lastSeenAt = incident.lastSeenAt;
  }
  const primaryTitle = primary.canonicalTitle ?? primary.title;
  incident.timeline.unshift(timelineEvent(
    now,
    "Linked as duplicate",
    `Classified as the same failure as “${primaryTitle}”.`,
  ));
  incident.timeline = incident.timeline.slice(0, 60);
  primary.timeline.unshift(timelineEvent(
    now,
    "Duplicate linked",
    `“${incident.title}” was classified as the same failure and collapsed under this incident.`,
  ));
  primary.timeline = primary.timeline.slice(0, 60);
  for (const job of incidentJobs) {
    if (hasEngineSession(job)) continue;
    job.state = "duplicate";
    job.updatedAt = now;
    job.message = `Semantic duplicate of incident ${primary.id}; no developer session was started.`;
    job.claimedBy = undefined;
    job.leasedAt = undefined;
    job.leaseExpiresAt = undefined;
  }
  return { suppressPromotion: true, linkedPrimaryId: primary.id };
}
