import { randomUUID } from "node:crypto";
import type {
  Incident,
  IncidentActions,
  IncidentCorrection,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import { appendAudit, type BrokerData } from "./store-data.js";
import { resolvePrimaryIncident } from "./store-duplicate-classification.js";

const CORRECTION_LIMIT = 100;

/**
 * Projects the authoritative incident correction actions the console
 * renders from. Availability is computed store-side so every surface
 * shows the same verbs for the same incident state.
 */
export function projectIncidentActions(
  data: BrokerData,
  incident: Incident,
  hasLinkedDuplicates = data.incidents.some((candidate) =>
    (candidate.duplicateOfIncidentId === incident.id
      || candidate.combinedInvestigation?.primaryIncidentId === incident.id)
    && candidate.organizationId === incident.organizationId),
): IncidentActions {
  const linked = Boolean(incident.duplicateOfIncidentId);
  const hasVariants = Boolean(incident.variants?.length);
  const suggestion = incident.duplicateSuggestion
    && !incident.duplicateSuggestion.dismissedAt
    ? incident.duplicateSuggestion
    : undefined;
  const collapseDenied = linked
    ? "This incident is already collapsed under another incident; separate it first."
    : hasLinkedDuplicates
      ? "Other incidents are grouped under this one; separate them first."
      : undefined;
  return {
    // Merge is the one-click acceptance of the active suggestion; the
    // general operator-chosen collapse is markDuplicate.
    merge: collapseDenied
      ? { allowed: false, reason: collapseDenied }
      : suggestion
        ? {
            allowed: true,
            reason: "Merge this incident under the suggested duplicate.",
          }
        : {
            allowed: false,
            reason: "Merge accepts an active possible-duplicate suggestion; use mark-as-duplicate to pick a primary.",
          },
    markDuplicate: collapseDenied
      ? { allowed: false, reason: collapseDenied }
      : {
          allowed: true,
          reason: "Collapse this incident under the primary it duplicates.",
        },
    separate: linked
      ? {
          allowed: true,
          reason: "Restore this incident as its own top-level incident.",
        }
      : hasVariants
        ? {
            allowed: true,
            reason: "Detach a grouped fingerprint so its next occurrence opens a new incident.",
          }
        : {
            allowed: false,
            reason: "This incident is not collapsed under another incident and has no grouped variants.",
          },
    dismissSuggestion: suggestion
      ? { allowed: true, reason: "Dismiss the possible-duplicate suggestion." }
      : {
          allowed: false,
          reason: "There is no active possible-duplicate suggestion.",
        },
  };
}

export class IncidentCorrectionsStore {
  constructor(private readonly context: StoreContext) {}

  /**
   * Collapses `incidentId` under the cluster primary of
   * `otherIncidentId`. Merge (chip-driven) and mark-duplicate
   * (operator-chosen) produce the same structure — a
   * duplicateOfIncidentId link, a fingerprint alias, and a variant on
   * the primary — differing only in the recorded correction kind.
   */
  async linkIncidentDuplicate(
    organizationId: string,
    incidentId: string,
    otherIncidentId: string,
    actor: string,
    kind: "merge" | "mark-duplicate",
  ): Promise<Incident | undefined> {
    return this.mutateIncident(organizationId, incidentId, (data, incident) => {
      const target = data.incidents.find((candidate) =>
        candidate.id === otherIncidentId
        && candidate.organizationId === organizationId);
      if (!target) {
        throw new Error("The other incident does not exist in this organization.");
      }
      const primary = resolvePrimaryIncident(data, target);
      if (!primary) {
        throw new Error("The other incident does not resolve to a cluster primary.");
      }
      if (primary.state === "closed") {
        throw new Error("A closed incident cannot accept linked duplicates.");
      }
      if (primary.id === incident.id) {
        throw new Error("An incident cannot be collapsed under itself or its own duplicate.");
      }
      if (data.incidents.some((candidate) =>
        (candidate.duplicateOfIncidentId === incident.id
          || candidate.combinedInvestigation?.primaryIncidentId === incident.id)
        && candidate.organizationId === organizationId)) {
        throw new Error("Separate the incidents grouped under this one first.");
      }
      if (kind === "merge") {
        const suggestion = incident.duplicateSuggestion
          && !incident.duplicateSuggestion.dismissedAt
          ? incident.duplicateSuggestion
          : undefined;
        if (!suggestion || suggestion.incidentId !== otherIncidentId) {
          throw new Error(
            "Merge accepts the active possible-duplicate suggestion; use mark-as-duplicate to choose a different primary.",
          );
        }
      }
      if (incident.duplicateOfIncidentId === primary.id) return incident;
      const now = new Date().toISOString();
      // Re-parenting must detach the old primary's alias and variant
      // first, or the same fingerprint would belong to two clusters.
      const previousPrimary = incident.duplicateOfIncidentId
        ? data.incidents.find((candidate) =>
            candidate.id === incident.duplicateOfIncidentId
            && candidate.organizationId === organizationId)
        : undefined;
      if (previousPrimary) {
        removeAliasAndVariant(previousPrimary, incident.fingerprint);
        pushTimeline(previousPrimary, now, "Duplicate separated", `“${incident.title}” was re-linked under a different incident.`);
      }
      incident.duplicateOfIncidentId = primary.id;
      incident.duplicateSuggestion = undefined;
      addAlias(primary, incident.fingerprint);
      addVariant(primary, incident);
      if (incident.lastSeenAt > primary.lastSeenAt) {
        primary.lastSeenAt = incident.lastSeenAt;
      }
      recordCorrection(incident, {
        id: randomUUID(),
        kind,
        actor,
        at: now,
        otherIncidentId: primary.id,
      });
      const primaryTitle = primary.canonicalTitle ?? primary.title;
      pushTimeline(incident, now, kind === "merge"
        ? "Merged into another incident"
        : "Marked as duplicate", `Collapsed under “${primaryTitle}”.`);
      pushTimeline(primary, now, "Duplicate linked", `“${incident.title}” was collapsed under this incident.`);
      appendAudit(data, {
        organizationId,
        actor,
        action: `incident.${kind}`,
        targetType: "incident",
        targetId: incident.id,
        outcome: "succeeded",
        reason: `Collapsed under ${primary.id}.`,
      });
      return incident;
    });
  }

  /**
   * Separates a linked duplicate back into a top-level incident, or
   * detaches a grouped variant fingerprint from a primary so its next
   * occurrence opens a fresh incident. Exactly one form applies per
   * call.
   */
  async separateIncident(
    organizationId: string,
    incidentId: string,
    input: { fingerprint?: string },
    actor: string,
  ): Promise<Incident | undefined> {
    return this.mutateIncident(organizationId, incidentId, (data, incident) => {
      const now = new Date().toISOString();
      if (input.fingerprint) {
        if (incident.fingerprint === input.fingerprint) {
          throw new Error("The incident's own fingerprint cannot be detached from itself.");
        }
        const hadAlias = incident.fingerprintAliases?.includes(input.fingerprint);
        const hadVariant = incident.variants?.some((variant) =>
          variant.fingerprint === input.fingerprint);
        if (!hadAlias && !hadVariant) {
          throw new Error("The fingerprint is not grouped under this incident.");
        }
        removeAliasAndVariant(incident, input.fingerprint);
        // A linked child carrying this fingerprint must be unlinked
        // with it, or intake would immediately route the next
        // occurrence back through the child to this primary.
        const linkedChild = data.incidents.find((candidate) =>
          candidate.organizationId === organizationId
          && candidate.duplicateOfIncidentId === incident.id
          && candidate.fingerprint === input.fingerprint);
        if (linkedChild) {
          linkedChild.duplicateOfIncidentId = undefined;
          recordCorrection(linkedChild, {
            id: randomUUID(),
            kind: "separate",
            actor,
            at: now,
            otherIncidentId: incident.id,
          });
          pushTimeline(linkedChild, now, "Separated", "Restored as a top-level incident.");
        }
        recordCorrection(incident, {
          id: randomUUID(),
          kind: "separate",
          actor,
          at: now,
          fingerprint: input.fingerprint,
        });
        pushTimeline(incident, now, "Variant separated", linkedChild
          ? "The detached fingerprint accrues on its own incident again."
          : "The detached fingerprint will open a new incident on its next occurrence.");
        appendAudit(data, {
          organizationId,
          actor,
          action: "incident.separate",
          targetType: "incident",
          targetId: incident.id,
          outcome: "succeeded",
          reason: `Detached fingerprint ${input.fingerprint}.`,
        });
        return incident;
      }
      const primaryId = incident.duplicateOfIncidentId;
      if (!primaryId) {
        throw new Error("This incident is not collapsed under another incident.");
      }
      const primary = data.incidents.find((candidate) =>
        candidate.id === primaryId
        && candidate.organizationId === organizationId);
      incident.duplicateOfIncidentId = undefined;
      if (primary) {
        removeAliasAndVariant(primary, incident.fingerprint);
        pushTimeline(primary, now, "Duplicate separated", `“${incident.title}” was restored as its own incident.`);
      }
      recordCorrection(incident, {
        id: randomUUID(),
        kind: "separate",
        actor,
        at: now,
        ...(primary ? { otherIncidentId: primary.id } : {}),
      });
      pushTimeline(incident, now, "Separated", "Restored as a top-level incident.");
      appendAudit(data, {
        organizationId,
        actor,
        action: "incident.separate",
        targetType: "incident",
        targetId: incident.id,
        outcome: "succeeded",
      });
      return incident;
    });
  }

  async dismissDuplicateSuggestion(
    organizationId: string,
    incidentId: string,
    actor: string,
  ): Promise<Incident | undefined> {
    return this.mutateIncident(organizationId, incidentId, (data, incident) => {
      const suggestion = incident.duplicateSuggestion;
      if (!suggestion || suggestion.dismissedAt) {
        throw new Error("There is no active possible-duplicate suggestion.");
      }
      const now = new Date().toISOString();
      suggestion.dismissedAt = now;
      suggestion.dismissedBy = actor;
      recordCorrection(incident, {
        id: randomUUID(),
        kind: "dismiss-suggestion",
        actor,
        at: now,
        otherIncidentId: suggestion.incidentId,
      });
      pushTimeline(incident, now, "Duplicate suggestion dismissed", "The incidents were judged distinct.");
      appendAudit(data, {
        organizationId,
        actor,
        action: "incident.dismiss-suggestion",
        targetType: "incident",
        targetId: incident.id,
        outcome: "succeeded",
      });
      return incident;
    });
  }

  private mutateIncident(
    organizationId: string,
    incidentId: string,
    apply: (data: BrokerData, incident: Incident) => Incident | undefined,
  ): Promise<Incident | undefined> {
    return this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === incidentId
        && candidate.organizationId === organizationId);
      if (!incident) return undefined;
      return apply(data, incident);
    }, {
      organizationId,
      collections: ["incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "incidents" }],
    });
  }
}

function addAlias(primary: Incident, fingerprint: string): void {
  const aliases = primary.fingerprintAliases ?? [];
  if (!aliases.includes(fingerprint) && aliases.length < 200) {
    aliases.push(fingerprint);
  }
  primary.fingerprintAliases = aliases;
}

function addVariant(primary: Incident, incident: Incident): void {
  const variants = primary.variants ?? [];
  const existing = variants.find((variant) =>
    variant.fingerprint === incident.fingerprint);
  if (existing) {
    existing.occurrences += incident.occurrences;
    if (incident.lastSeenAt > existing.lastSeenAt) {
      existing.lastSeenAt = incident.lastSeenAt;
    }
  } else if (variants.length < 50) {
    variants.push({
      fingerprint: incident.fingerprint,
      occurrences: incident.occurrences,
      firstSeenAt: incident.firstSeenAt,
      lastSeenAt: incident.lastSeenAt,
      error: incident.error,
    });
  }
  primary.variants = variants;
}

function removeAliasAndVariant(incident: Incident, fingerprint: string): void {
  incident.fingerprintAliases = incident.fingerprintAliases
    ?.filter((alias) => alias !== fingerprint);
  if (!incident.fingerprintAliases?.length) {
    incident.fingerprintAliases = undefined;
  }
  incident.variants = incident.variants
    ?.filter((variant) => variant.fingerprint !== fingerprint);
  if (!incident.variants?.length) incident.variants = undefined;
}

function recordCorrection(
  incident: Incident,
  correction: IncidentCorrection,
): void {
  incident.corrections = [correction, ...(incident.corrections ?? [])]
    .slice(0, CORRECTION_LIMIT);
}

function pushTimeline(
  incident: Incident,
  at: string,
  label: string,
  detail?: string,
): void {
  incident.timeline.unshift({ id: randomUUID(), at, kind: "status", label, detail });
  incident.timeline = incident.timeline.slice(0, 60);
}
