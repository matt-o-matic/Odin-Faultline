import { randomUUID } from "node:crypto";
import {
  CommandEnvelopeSchema,
  CONTRACT_VERSION,
  eventSignatureScope,
  eventSignatureScopesEqual,
  eventSignatureSuppressionState,
  type EventSignatureSuppression,
  type EventSignatureSuppressionPreview,
  type Incident,
  type IncidentBulkUpdateRequest,
  type IncidentBulkUpdateResult,
  type IncidentClosureRequest,
  type IncidentState,
  type IncidentStatus,
  type CommandEnvelope,
} from "@faultline/contracts";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  desiredStateFor,
  type BrokerData,
} from "./store-data.js";
import { invalidateJobApprovals } from "./approval-lifecycle.js";
import {
  hasEngineSession,
  isAuthoritativeInvestigation,
} from "./store-work-helpers.js";

export class IncidentLifecycleStore {
  constructor(
    private readonly context: StoreContext,
    private readonly createCommands: (
      commands: CommandEnvelope[],
    ) => Promise<unknown>,
  ) {}

  async setIncidentRepositoryOverride(
    organizationId: string,
    incidentId: string,
    repositorySlug: string | undefined,
    actor: string,
  ): Promise<Incident | undefined> {
    if (repositorySlug) {
      const configuration = await this.context.read({
        organizationId,
        collections: ["repositoryDesiredStates"],
      });
      if (!desiredStateFor(configuration, organizationId)
        .configuration.repositories.some((repository) =>
          repository.slug === repositorySlug)) {
        throw new Error(`Repository ${repositorySlug} is not configured.`);
      }
    }

    const incident = await this.context.mutateIncidentWorkset(
      organizationId,
      incidentId,
      (data) => {
        const incident = data.incidents.find((candidate) =>
          candidate.id === incidentId
          && candidate.organizationId === organizationId);
        if (!incident) return undefined;

        const investigation = data.jobs
          .filter((job) =>
            job.incidentId === incidentId
            && job.organizationId === organizationId)
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .find(isAuthoritativeInvestigation);
        const canRetargetQueued = investigation?.state === "queued"
          && !investigation.claimedBy
          && !hasEngineSession(investigation);
        if (investigation && !canRetargetQueued) {
          throw new Error(
            `Repository cannot be changed while investigation ${investigation.id} is ${investigation.state}.`,
          );
        }

        const sourceRepository = incident.error.repository?.slug;
        const normalizedOverride = repositorySlug === sourceRepository
          ? undefined
          : repositorySlug;
        const previousRepository = incident.repositoryOverride?.slug
          ?? sourceRepository;
        const nextRepository = normalizedOverride ?? sourceRepository;
        if (
          previousRepository === nextRepository
          && incident.repositoryOverride?.slug === normalizedOverride
        ) return incident;

        const now = new Date().toISOString();
        incident.repositoryOverride = normalizedOverride
          ? { slug: normalizedOverride, updatedAt: now, updatedBy: actor }
          : undefined;
        if (canRetargetQueued) {
          investigation.repositorySlug = nextRepository;
          investigation.updatedAt = now;
        }
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "status",
          label: normalizedOverride
            ? "Repository overridden"
            : "Repository override removed",
          detail: `${previousRepository ?? "Unmapped"} → ${nextRepository ?? "Unmapped"} · ${actor}`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        appendAudit(data, {
          organizationId,
          actor,
          action: normalizedOverride
            ? "incident.repository-override.set"
            : "incident.repository-override.clear",
          targetType: "incident",
          targetId: incident.id,
          reason: `${previousRepository ?? "unmapped"} -> ${nextRepository ?? "unmapped"}`,
          outcome: "succeeded",
          correlationId: incident.correlationId,
          traceId: incident.traceId,
        });
        return incident;
      },
    );
    if (incident) this.context.notifyDeveloperWorkAvailable(organizationId);
    return incident;
  }

  async closeIncident(
    organizationId: string,
    incidentId: string,
    input: IncidentClosureRequest,
    actor: string,
  ): Promise<Incident | undefined> {
    return this.updateIncidentWorkset(
      organizationId,
      incidentId,
      "closed",
      actor,
      undefined,
      input,
    );
  }

  async reopenIncident(
    organizationId: string,
    incidentId: string,
    actor: string,
  ): Promise<Incident | undefined> {
    const incident = await this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === incidentId
        && candidate.organizationId === organizationId);
      if (!incident || incident.state !== "closed") return incident;

      const now = new Date().toISOString();
      incident.state = "open";
      incident.closure = undefined;
      incident.timeline.unshift({
        id: randomUUID(),
        at: now,
        kind: "status",
        label: "Incident reopened",
        detail: actor,
      });
      incident.timeline = incident.timeline.slice(0, 60);
      appendAudit(data, {
        organizationId,
        actor,
        action: "incident.reopen",
        targetType: "incident",
        targetId: incident.id,
        outcome: "succeeded",
        correlationId: incident.correlationId,
        traceId: incident.traceId,
      });
      return incident;
    }, {
      organizationId,
      collections: ["incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "incidents", ids: [incidentId] }],
    });
    return incident;
  }

  async bulkUpdateIncidents(
    organizationId: string,
    input: IncidentBulkUpdateRequest,
    actor: string,
  ): Promise<IncidentBulkUpdateResult> {
    if (input.state === "closed" || input.state === "blocked") {
      const updated: IncidentBulkUpdateResult["updated"] = [];
      const missingIds: string[] = [];
      const cancellationTargets: CancellationTarget[] = [];
      let mutationFailed = false;
      let mutationFailure: unknown;
      try {
        for (const incidentId of input.incidentIds) {
          const worksetCancellationTargets: CancellationTarget[] = [];
          const incident = await this.updateIncidentWorkset(
            organizationId,
            incidentId,
            input.state,
            actor,
            input.status,
            input.closure,
            worksetCancellationTargets,
          );
          cancellationTargets.push(...worksetCancellationTargets);
          if (!incident) missingIds.push(incidentId);
          else updated.push(projectBulkResult(incident));
        }
      } catch (caught) {
        mutationFailed = true;
        mutationFailure = caught;
      }
      try {
        await this.enqueueCancellationCommands(
          organizationId,
          actor,
          cancellationTargets,
        );
      } catch (enqueueFailure) {
        if (mutationFailed) {
          throw new AggregateError(
            [mutationFailure, enqueueFailure],
            "Incident bulk update and cancellation enqueue both failed.",
          );
        }
        throw enqueueFailure;
      }
      if (mutationFailed) throw mutationFailure;
      return { updated, missingIds };
    }

    const found = await this.context.mutate((data) => {
      const selected = new Set(input.incidentIds);
      const now = new Date().toISOString();
      const updated: IncidentBulkUpdateResult["updated"] = [];
      for (const incident of data.incidents) {
        if (
          incident.organizationId !== organizationId
          || !selected.has(incident.id)
        ) continue;
        const before = `${incident.state}/${incident.status}`;
        if (input.state) {
          incident.state = input.state;
          incident.closure = undefined;
        }
        if (input.status) incident.status = input.status;
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "status",
          label: "Incident classification updated",
          detail: `${before} → ${incident.state}/${incident.status} · ${actor}`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        appendAudit(data, {
          organizationId,
          actor,
          action: "incident.bulk-update",
          targetType: "incident",
          targetId: incident.id,
          reason: `${before} -> ${incident.state}/${incident.status}`,
          outcome: "succeeded",
          correlationId: incident.correlationId,
          traceId: incident.traceId,
        });
        updated.push(projectBulkResult(incident));
      }
      return updated;
    }, {
      organizationId,
      collections: ["incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "incidents", ids: input.incidentIds }],
    });
    const foundIds = new Set(found.map((incident) => incident.id));
    if (input.state === "open" || input.state === "active") {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return {
      updated: found,
      missingIds: input.incidentIds.filter((id) => !foundIds.has(id)),
    };
  }

  private async updateIncidentWorkset(
    organizationId: string,
    incidentId: string,
    state: Extract<IncidentState, "blocked" | "closed">,
    actor: string,
    status?: IncidentStatus,
    closure?: IncidentClosureRequest,
    bulkCancellationTargets?: CancellationTarget[],
  ): Promise<Incident | undefined> {
    const outcome = await this.context.mutateIncidentWorkset(
      organizationId,
      incidentId,
      (data) => {
        const cancellationTargets: CancellationTarget[] = [];
        const incident = data.incidents.find((candidate) =>
          candidate.id === incidentId
          && candidate.organizationId === organizationId);
        if (!incident) return undefined;
        if (incident.state === state && (!status || incident.status === status)) {
          if (state === "closed") {
            deleteLinkedDuplicateWork(
              data,
              incident,
              organizationId,
              actor,
              cancellationTargets,
            );
          }
          return { incident, cancellationTargets };
        }

        const now = new Date().toISOString();
        const detail = state === "closed"
          ? `closed as ${closureLabel(closure!.code)}`
          : "blocked by an operator";
        stopIncidentWork(
          data,
          incident,
          organizationId,
          actor,
          now,
          detail,
          cancellationTargets,
        );
        incident.state = state;
        if (status) incident.status = status;
        incident.closure = state === "closed"
          ? {
              code: closure!.code,
              ...(closure!.note ? { note: closure!.note } : {}),
              closedAt: now,
              closedBy: actor,
            }
          : undefined;
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "status",
          label: state === "closed" ? "Incident closed" : "Incident blocked",
          detail: state === "closed"
            ? `${closureLabel(closure!.code)} · ${actor}${closure!.note ? ` · ${closure!.note}` : ""}`
            : actor,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        if (state === "closed") {
          deleteLinkedDuplicateWork(
            data,
            incident,
            organizationId,
            actor,
            cancellationTargets,
          );
        }
        appendAudit(data, {
          organizationId,
          actor,
          action: state === "closed" ? "incident.close" : "incident.block",
          targetType: "incident",
          targetId: incident.id,
          reason: state === "closed"
            ? `${closure!.code}${closure!.note ? ` · ${closure!.note}` : ""}`
            : "blocked",
          outcome: "succeeded",
          correlationId: incident.correlationId,
          traceId: incident.traceId,
        });
        return { incident, cancellationTargets };
      },
      { includeLinkedDuplicates: state === "closed" },
    );
    if (bulkCancellationTargets) {
      bulkCancellationTargets.push(...(outcome?.cancellationTargets ?? []));
    } else {
      await this.enqueueCancellationCommands(
        organizationId,
        actor,
        outcome?.cancellationTargets ?? [],
      );
    }
    return outcome?.incident;
  }

  async acknowledgeIncident(
    organizationId: string,
    incidentId: string,
    actor: string,
  ): Promise<Incident | undefined> {
    return this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === incidentId
        && candidate.organizationId === organizationId);
      if (!incident) return undefined;
      if (incident.acknowledgedAt) return incident;
      const acknowledgedAt = new Date().toISOString();
      incident.acknowledgedAt = acknowledgedAt;
      incident.acknowledgedBy = actor;
      if (["new", "triaged"].includes(incident.status)) {
        incident.status = "acknowledged";
      }
      incident.timeline.unshift({
        id: randomUUID(),
        at: acknowledgedAt,
        kind: "status",
        label: "Incident acknowledged",
        detail: actor,
      });
      appendAudit(data, {
        organizationId,
        actor,
        action: "incident.acknowledge",
        targetType: "incident",
        targetId: incidentId,
        outcome: "succeeded",
      });
      return incident;
    }, {
      organizationId,
      collections: ["incidents", "audits"],
      appendOnlyCollections: ["audits"],
      locks: [{ collection: "incidents", ids: [incidentId] }],
    });
  }

  async previewEventSignatureSuppression(
    organizationId: string,
    incidentId: string,
  ): Promise<EventSignatureSuppressionPreview | undefined> {
    const data = await this.context.read({
      organizationId,
      collections: ["incidents"],
    });
    const incident = data.incidents.find((candidate) =>
      candidate.id === incidentId
      && candidate.organizationId === organizationId);
    return incident ? suppressionPreview(data.incidents, incident) : undefined;
  }

  async suppressEventSignature(
    organizationId: string,
    incidentId: string,
    input: {
      signature: string;
      reason: string;
      owner: string;
      expiresAt?: string;
    },
    actor: string,
  ): Promise<{
    incident: Incident;
    suppression: EventSignatureSuppression;
  } | undefined> {
    const snapshot = await this.context.read({
      organizationId,
      collections: ["incidents"],
    });
    const selected = snapshot.incidents.find((candidate) =>
      candidate.id === incidentId
      && candidate.organizationId === organizationId);
    if (!selected) return undefined;
    const preview = suppressionPreview(snapshot.incidents, selected);
    if (preview.signature.signature !== input.signature) {
      throw new Error(
        "The event signature changed after preview. Review the proposed scope again.",
      );
    }
    const owner = preview.activeSuppression
      ? snapshot.incidents.find((candidate) =>
          candidate.suppressions?.some((suppression) =>
            suppression.id === preview.activeSuppression?.id))
      : undefined;
    const targetId = owner?.id ?? selected.id;
    const outcome = await this.context.mutateIncidentWorkset(
      organizationId,
      targetId,
      (data) => {
        const cancellationTargets: CancellationTarget[] = [];
        const incident = data.incidents.find((candidate) =>
          candidate.id === targetId
          && candidate.organizationId === organizationId);
        if (!incident) return undefined;
        if (preview.activeSuppression) {
          const active = incident.suppressions?.find((suppression) =>
            suppression.id === preview.activeSuppression?.id);
          if (!active) return undefined;
          closeIncidentForSuppression(
            data,
            incident,
            active,
            organizationId,
            actor,
            cancellationTargets,
          );
          return {
            result: { incident, suppression: active },
            cancellationTargets,
          };
        }
        if (eventSignatureScope(incident.error).signature !== input.signature) {
          throw new Error(
            "The event signature changed after preview. Review the proposed scope again.",
          );
        }
        const now = new Date().toISOString();
        if (input.expiresAt && Date.parse(input.expiresAt) <= Date.parse(now)) {
          throw new Error("Suppression expiration must be in the future.");
        }
        const suppression: EventSignatureSuppression = {
          id: `sup_${randomUUID()}`,
          signature: preview.signature,
          reason: input.reason.trim(),
          owner: input.owner.trim(),
          createdAt: now,
          createdBy: actor,
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
          matchingOccurrences: 0,
        };
        incident.suppressions = [...(incident.suppressions ?? []), suppression]
          .slice(-100);
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "note",
          label: "Event signature suppressed",
          detail: `${input.owner.trim()} · ${input.reason.trim()}${
            input.expiresAt ? ` · expires ${input.expiresAt}` : ""
          }`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        closeIncidentForSuppression(
          data,
          incident,
          suppression,
          organizationId,
          actor,
          cancellationTargets,
        );
        appendAudit(data, {
          organizationId,
          actor,
          action: "incident.signature-suppression.create",
          targetType: "incident",
          targetId: incident.id,
          reason: `${input.reason.trim()} · owner ${input.owner.trim()}${
            input.expiresAt ? ` · expires ${input.expiresAt}` : " · no expiration"
          }`.slice(0, 2_000),
          outcome: "succeeded",
          correlationId: incident.correlationId,
          traceId: incident.traceId,
        });
        return {
          result: { incident, suppression },
          cancellationTargets,
        };
      },
      { includeLinkedDuplicates: true },
    );
    await this.enqueueCancellationCommands(
      organizationId,
      actor,
      outcome?.cancellationTargets ?? [],
    );
    return outcome?.result;
  }

  private async enqueueCancellationCommands(
    organizationId: string,
    actor: string,
    targets: CancellationTarget[],
  ): Promise<void> {
    if (!targets.length) return;
    const requestedAt = new Date().toISOString();
    await this.createCommands(targets.map((target) => CommandEnvelopeSchema.parse({
      schemaVersion: CONTRACT_VERSION,
      commandId: `cmd_${randomUUID()}`,
      organizationId,
      target: { kind: "agent", agentId: target.agentId },
      type: "developer.investigation.cancel",
      payload: {
        type: "developer.investigation.cancel",
        data: { runId: target.jobId },
      },
      requestedBy: actor,
      requestedAt,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      idempotencyKey: `cancel-${target.jobId}`,
      correlationId: `job_${target.jobId}`,
      traceId: `trace_${randomUUID()}`,
      approvalIds: [],
    })));
  }

  async revokeEventSignatureSuppression(
    organizationId: string,
    incidentId: string,
    suppressionId: string,
    reason: string,
    actor: string,
  ): Promise<{
    incident: Incident;
    suppression: EventSignatureSuppression;
  } | undefined> {
    const snapshot = await this.context.read({
      organizationId,
      collections: ["incidents"],
    });
    const selected = snapshot.incidents.find((candidate) =>
      candidate.id === incidentId
      && candidate.organizationId === organizationId);
    if (!selected) return undefined;
    const owner = snapshot.incidents.find((candidate) =>
      candidate.organizationId === organizationId
      && candidate.suppressions?.some((suppression) =>
        suppression.id === suppressionId)) ?? selected;
    const result = await this.context.mutateIncidentWorkset(
      organizationId,
      owner.id,
      (data) => {
        const incident = data.incidents.find((candidate) =>
          candidate.id === owner.id
          && candidate.organizationId === organizationId);
        if (!incident) return undefined;
        const suppression = incident.suppressions?.find((candidate) =>
          candidate.id === suppressionId);
        if (!suppression) return undefined;
        if (suppression.revokedAt) return { incident, suppression };
        const now = new Date().toISOString();
        suppression.revokedAt = now;
        suppression.revokedBy = actor;
        suppression.revocationReason = reason.trim();
        const suppressionClosurePrefix = `Signature suppression ${suppression.id}:`;
        if (incident.closure?.note?.startsWith(suppressionClosurePrefix)) {
          incident.state = "open";
          incident.closure = undefined;
        }
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "note",
          label: "Event signature suppression reversed",
          detail: `${actor} · ${reason.trim()}`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
        appendAudit(data, {
          organizationId,
          actor,
          action: "incident.signature-suppression.revoke",
          targetType: "incident",
          targetId: incident.id,
          reason: reason.trim(),
          outcome: "succeeded",
          correlationId: incident.correlationId,
          traceId: incident.traceId,
        });
        return { incident, suppression };
      },
    );
    if (result?.incident.state === "open") {
      this.context.notifyDeveloperWorkAvailable(organizationId);
    }
    return result;
  }
}

function closureLabel(code: IncidentClosureRequest["code"]): string {
  if (code === "not-an-issue") return "not an issue";
  if (code === "already-addressed") return "already addressed";
  return "irrelevant";
}

function closeIncidentForSuppression(
  data: BrokerData,
  incident: Incident,
  suppression: EventSignatureSuppression,
  organizationId: string,
  actor: string,
  cancellationTargets: CancellationTarget[],
): void {
  const note = `Signature suppression ${suppression.id}: ${suppression.reason}`
    .slice(0, 2_000);
  stopIncidentWork(
    data,
    incident,
    organizationId,
    actor,
    new Date().toISOString(),
    "closed by signature suppression",
    cancellationTargets,
  );
  incident.state = "closed";
  incident.closure = {
    code: "irrelevant",
    note,
    closedAt: suppression.createdAt,
    closedBy: suppression.createdBy,
  };
  deleteLinkedDuplicateWork(
    data,
    incident,
    organizationId,
    actor,
    cancellationTargets,
  );
}

function deleteLinkedDuplicateWork(
  data: BrokerData,
  primary: Incident,
  organizationId: string,
  actor: string,
  cancellationTargets: CancellationTarget[],
): void {
  const duplicateIds = new Set(data.incidents
    .filter((incident) =>
      incident.organizationId === organizationId
      && incident.duplicateOfIncidentId === primary.id)
    .map((incident) => incident.id));
  if (!duplicateIds.size) return;

  const duplicateJobIds = new Set<string>();
  for (const job of data.jobs) {
    if (
      job.organizationId !== organizationId
      || !duplicateIds.has(job.incidentId)
    ) continue;
    duplicateJobIds.add(job.id);
    if (
      job.claimedBy
      && !["cancelled", "complete", "duplicate", "failed"].includes(job.state)
    ) {
      cancellationTargets.push({ jobId: job.id, agentId: job.claimedBy });
    }
  }
  data.approvals = data.approvals.filter((approval) =>
    approval.organizationId !== organizationId
    || !duplicateJobIds.has(approval.jobId));
  data.jobs = data.jobs.filter((job) =>
    job.organizationId !== organizationId
    || !duplicateIds.has(job.incidentId));
  data.triageTasks = data.triageTasks.filter((task) =>
    task.organizationId !== organizationId
    || !duplicateIds.has(task.incidentId));
  data.incidents = data.incidents.filter((incident) =>
    incident.organizationId !== organizationId
    || !duplicateIds.has(incident.id));
  appendAudit(data, {
    organizationId,
    actor,
    action: "incident.linked-duplicates.delete",
    targetType: "incident",
    targetId: primary.id,
    reason: `Deleted ${duplicateIds.size} linked duplicate incident${
      duplicateIds.size === 1 ? "" : "s"
    } after the primary closed.`,
    outcome: "succeeded",
    correlationId: primary.correlationId,
    traceId: primary.traceId,
  });
}

function projectBulkResult(
  incident: Incident,
): IncidentBulkUpdateResult["updated"][number] {
  return {
    id: incident.id,
    state: incident.state,
    status: incident.status,
  };
}

function stopIncidentWork(
  data: BrokerData,
  incident: Incident,
  organizationId: string,
  actor: string,
  now: string,
  detail: string,
  cancellationTargets: CancellationTarget[],
): void {
  for (const task of data.triageTasks) {
    if (
      task.incidentId !== incident.id
      || !["queued", "claimed"].includes(task.state)
    ) continue;
    task.state = "failed";
    task.failureReason = `Incident ${detail}.`;
    task.claimedBy = undefined;
    task.leasedAt = undefined;
    task.leaseExpiresAt = undefined;
    task.updatedAt = now;
  }
  for (const job of data.jobs) {
    if (job.incidentId !== incident.id) continue;
    invalidateJobApprovals(
      data,
      organizationId,
      job.id,
      actor,
      now,
      `Incident ${detail}.`,
      "all",
    );
    if (["cancelled", "complete", "duplicate", "failed"].includes(job.state)) {
      continue;
    }
    job.cancellationRequestedAt = now;
    job.pendingEngineFollowUp = undefined;
    job.pendingVerificationResume = undefined;
    job.pendingOperatorSubmission = undefined;
    job.message = `Incident ${detail}.`;
    job.updatedAt = now;
    if (job.claimedBy) {
      cancellationTargets.push({ jobId: job.id, agentId: job.claimedBy });
      continue;
    }
    job.state = "cancelled";
    job.cancellationAcceptedAt = now;
    job.cancellationCompletedAt = now;
    job.leasedAt = undefined;
    job.leaseExpiresAt = undefined;
  }
}

interface CancellationTarget {
  jobId: string;
  agentId: string;
}

function suppressionPreview(
  incidents: Incident[],
  incident: Incident,
): EventSignatureSuppressionPreview {
  const signature = eventSignatureScope(incident.error);
  const matching = incidents.filter((candidate) =>
    candidate.organizationId === incident.organizationId
    && (
      eventSignatureScopesEqual(eventSignatureScope(candidate.error), signature)
      || candidate.variants?.some((variant) =>
        variant.error
        && eventSignatureScopesEqual(eventSignatureScope(variant.error), signature))
    ));
  const activeSuppression = incidents.flatMap((candidate) => {
    const suppression = candidate.suppressions?.findLast((entry) =>
      eventSignatureScopesEqual(entry.signature, signature)
      && eventSignatureSuppressionState(entry) === "active");
    return suppression ? [suppression] : [];
  })[0];
  return {
    incidentId: incident.id,
    signature,
    matchingIncidents: Math.max(1, matching.length),
    matchingOccurrences: Math.max(
      1,
      matching.reduce((sum, candidate) => sum + candidate.occurrences, 0),
    ),
    ...(activeSuppression ? { activeSuppression } : {}),
  };
}
