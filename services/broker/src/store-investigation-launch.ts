import { randomUUID } from "node:crypto";
import {
  ArtifactRecordSchema,
  type ArtifactRecord,
  type InvestigationJob,
  type InvestigationLaunchOptions,
} from "@faultline/contracts";
import {
  applyInvestigationLaunchSelection,
  projectInvestigationLaunchOptions,
  type InvestigationLaunchSelection,
} from "./investigation-launch-options.js";
import { StoreContext } from "./store-context.js";
import {
  appendAudit,
  computePriority,
} from "./store-data.js";
import { ensureJob } from "./store-investigation-promotion.js";
import {
  artifactDeletionPending,
  isAuthoritativeInvestigation,
  manualStartFor,
} from "./store-work-helpers.js";
import { assertTenantQuota } from "./tenant-limits.js";
import {
  attachCombinedIncidents,
  investigationsForIncident,
} from "./store-combined-incidents.js";

export class InvestigationLaunchStore {
  constructor(private readonly context: StoreContext) {}

  async getInvestigationLaunchOptions(
    incidentId: string,
    organizationId: string,
    jobId?: string,
  ): Promise<InvestigationLaunchOptions | undefined> {
    const data = await this.context.read({
      organizationId,
      collections: [
        "incidents",
        "jobs",
        "agents",
        "observedStates",
        "repositoryDesiredStates",
      ],
    });
    const incident = data.incidents.find((candidate) =>
      candidate.id === incidentId
      && candidate.organizationId === organizationId);
    if (!incident) return undefined;
    const investigation = jobId
      ? data.jobs.find((candidate) =>
          candidate.id === jobId
          && candidate.incidentId === incidentId
          && candidate.organizationId === organizationId)
      : data.jobs
          .filter((candidate) =>
            candidate.incidentId === incidentId
            && candidate.organizationId === organizationId)
          .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
          .find(isAuthoritativeInvestigation);
    return projectInvestigationLaunchOptions(
      data,
      organizationId,
      incident,
      investigation,
    );
  }

  async createJob(
    incidentId: string,
    organizationId?: string,
    preSteeringInstructions?: string,
    selection?: InvestigationLaunchSelection,
  ): Promise<InvestigationJob | undefined> {
    const job = await this.context.mutate((data) => {
      const incident = data.incidents.find((item) =>
        item.id === incidentId
        && (!organizationId || item.organizationId === organizationId));
      if (!incident) return undefined;
      const existing = investigationsForIncident(
        data.jobs,
        incident.id,
        incident.organizationId,
        incident.combinedInvestigation?.jobId ?? null,
      ).find(isAuthoritativeInvestigation);
      const eligibility = manualStartFor(incident, existing);
      if (
        !eligibility.allowed
        && !(eligibility.code === "repository-unmapped" && selection?.repositorySlug)
      ) return undefined;
      if (selection) {
        applyInvestigationLaunchSelection(
          data,
          incident.organizationId,
          incident,
          existing,
          selection,
        );
      }
      if (!manualStartFor(incident, existing).allowed) return undefined;
      incident.priority ??= computePriority(incident);
      const job = ensureJob(
        data,
        incident,
        "manual",
        this.context.tenantLimits.openInvestigations,
        true,
      );
      job.preSteeringInstructions =
        preSteeringInstructions?.trim() || undefined;
      incident.combinedInvestigation = undefined;
      job.autoBabysitPr = selection?.autoBabysitPr ?? job.autoBabysitPr;
      if (selection?.engineRouteOverrideSpecified) {
        job.engineRouteOverride = selection.engineRouteOverride ?? undefined;
      }
      attachCombinedIncidents(data, job, incident,
        selection?.combinedIncidentIds ?? [], selection?.actor ?? "system",
        new Date().toISOString());
      return job;
    }, organizationId ? {
      organizationId,
      collections: [
        "incidents",
        "jobs",
        "agents",
        "observedStates",
        "repositoryDesiredStates",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "incidents", ids: [incidentId, ...(selection?.combinedIncidentIds ?? [])] },
        { collection: "jobs" },
      ],
    } : undefined);
    if (job) this.context.notifyDeveloperWorkAvailable(job.organizationId);
    return job;
  }

  async createEmailLaunch(input: {
    organizationId: string;
    incidentId: string;
    actor: string;
    operationKey: string;
    objectKey: string;
    contentType: string;
    byteLength: number;
    sha256: string;
    expiresAt: string;
    selection?: InvestigationLaunchSelection;
    /** Sibling incidents from the same intake to fold into this run. */
    combinedIncidentIds?: string[];
  }): Promise<{
    artifact: ArtifactRecord;
    job: InvestigationJob;
    created: boolean;
  } | undefined> {
    const result = await this.context.mutate((data) => {
      const incident = data.incidents.find((candidate) =>
        candidate.id === input.incidentId
        && candidate.organizationId === input.organizationId);
      if (!incident) return undefined;
      // One intake issue may be promoted more than once over its life: the
      // first run can finish without a change, or fail, and the operator
      // promotes again. Each settled launch keeps its immutable snapshot
      // under a sequenced key; only an in-flight launch is idempotent.
      const launches = data.artifacts.filter((artifact) =>
        artifact.organizationId === input.organizationId
        && artifact.operationKey !== undefined
        && (artifact.operationKey === input.operationKey
          || artifact.operationKey.startsWith(`${input.operationKey}#`)));
      const sequenceOf = (key: string): number =>
        key === input.operationKey
          ? 1
          : Number(key.slice(input.operationKey.length + 1)) || 1;
      const latestLaunch = launches
        .sort((left, right) =>
          sequenceOf(right.operationKey ?? "") - sequenceOf(left.operationKey ?? ""))[0];
      const latestJob = latestLaunch
        ? data.jobs.find((candidate) =>
            candidate.organizationId === input.organizationId
            && candidate.id === latestLaunch.jobId)
        : undefined;
      const latestSettled = Boolean(
        latestLaunch && (!latestJob || !isAuthoritativeInvestigation(latestJob)),
      );
      const operationKey = latestLaunch && latestSettled
        ? `${input.operationKey}#${sequenceOf(latestLaunch.operationKey ?? "") + 1}`
        : input.operationKey;
      const existingArtifact = latestSettled ? undefined : latestLaunch;
      if (existingArtifact) {
        if (
          artifactDeletionPending(data, existingArtifact.id)
          || Date.parse(existingArtifact.expiresAt) <= Date.now()
        ) {
          throw new Error(
            "Email launch snapshot retention has expired or deletion has started.",
          );
        }
        if (
          existingArtifact.category !== "email-decoded-evidence"
          || existingArtifact.sha256 !== input.sha256
          || existingArtifact.incidentId !== input.incidentId
          || existingArtifact.byteLength !== input.byteLength
          || existingArtifact.contentType !== input.contentType
        ) {
          throw new Error(
            "Email launch snapshot idempotency key was reused for different content.",
          );
        }
        const job = data.jobs.find((candidate) =>
          candidate.organizationId === input.organizationId
          && candidate.id === existingArtifact.jobId
          && candidate.emailLaunchEvidenceSnapshotArtifactId
            === existingArtifact.id);
        if (!job) {
          throw new Error(
            "Email launch snapshot metadata has no matching investigation job.",
          );
        }
        return { artifact: existingArtifact, job, created: false };
      }
      const existingJob = investigationsForIncident(
        data.jobs,
        input.incidentId,
        input.organizationId,
        incident.combinedInvestigation?.jobId ?? null,
      ).find(isAuthoritativeInvestigation);
      const eligibility = manualStartFor(incident, existingJob);
      if (
        !eligibility.allowed
        && !(eligibility.code === "repository-unmapped"
          && input.selection?.repositorySlug)
      ) return undefined;
      if (input.selection) {
        applyInvestigationLaunchSelection(
          data,
          input.organizationId,
          incident,
          existingJob,
          input.selection,
        );
      }
      if (!manualStartFor(incident, existingJob).allowed) return undefined;
      incident.priority ??= computePriority(incident);
      const artifactId = `art_${randomUUID()}`;
      const job = ensureJob(
        data,
        incident,
        "manual",
        this.context.tenantLimits.openInvestigations,
        true,
      );
      incident.combinedInvestigation = undefined;
      if (input.selection?.engineRouteOverrideSpecified) {
        job.engineRouteOverride =
          input.selection.engineRouteOverride ?? undefined;
      }
      job.autoBabysitPr = input.selection?.autoBabysitPr ?? job.autoBabysitPr;
      if ((input.combinedIncidentIds ?? []).some((id) => {
        const sibling = data.incidents.find((candidate) => candidate.id === id
          && candidate.organizationId === input.organizationId);
        return sibling && sibling.email?.intakeId !== incident.email?.intakeId;
      })) throw new Error("Email promotion can only combine incidents split from the same email.");
      attachCombinedIncidents(
        data,
        job,
        incident,
        input.combinedIncidentIds ?? [],
        input.actor,
        new Date().toISOString(),
      );
      job.emailLaunchEvidenceSnapshotArtifactId = artifactId;
      assertTenantQuota(
        "artifacts",
        data.artifacts.filter((artifact) =>
          artifact.organizationId === input.organizationId).length,
        1,
        this.context.tenantLimits.artifacts,
      );
      const artifact = ArtifactRecordSchema.parse({
        id: artifactId,
        organizationId: input.organizationId,
        category: "email-decoded-evidence",
        operationKey,
        incidentId: input.incidentId,
        jobId: job.id,
        objectKey: input.objectKey,
        contentType: input.contentType,
        byteLength: input.byteLength,
        sha256: input.sha256,
        createdAt: new Date().toISOString(),
        expiresAt: input.expiresAt,
      });
      data.artifacts.push(artifact);
      appendAudit(data, {
        organizationId: input.organizationId,
        actor: input.actor,
        action: "artifact.create",
        targetType: "artifact",
        targetId: artifact.id,
        outcome: "succeeded",
      });
      return { artifact, job, created: true };
    }, {
      organizationId: input.organizationId,
      collections: [
        "artifacts",
        "artifactDeletionJobs",
        "jobs",
        "incidents",
        "triageTasks",
        "agents",
        "observedStates",
        "repositoryDesiredStates",
        "audits",
      ],
      appendOnlyCollections: ["audits"],
      locks: [
        { collection: "artifacts" },
        { collection: "artifactDeletionJobs" },
        { collection: "jobs" },
        {
          collection: "incidents",
          ids: [...new Set([input.incidentId, ...(input.combinedIncidentIds ?? [])])],
        },
        { collection: "triageTasks" },
      ],
    });
    if (result) {
      this.context.notifyDeveloperWorkAvailable(result.job.organizationId);
    }
    return result;
  }
}
