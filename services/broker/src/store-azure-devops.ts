import { createHash, randomUUID } from "node:crypto";
import {
  AzureDevOpsCredentialRecordSchema,
  AzureDevOpsIngestionConfigurationSchema,
  AzureDevOpsIntakeRecordSchema,
  AzureDevOpsSourceStateSchema,
  AzureDevOpsWorkItemLinkSchema,
  fingerprintError,
  IncidentSchema,
  RepositoryDesiredStateSchema,
  type AzureDevOpsCredentialSummary,
  type AzureDevOpsIngestionConfiguration,
  type AzureDevOpsIntakeRecord,
  type AzureDevOpsSource,
  type AzureDevOpsSourceState,
  type AzureDevOpsWorkItemLink,
  type AzureDevOpsWorkItemSnapshot,
  type Incident,
  type IncidentState,
  type RepositoryDesiredState,
} from "@faultline/contracts";
import type { StoreContext } from "./store-context.js";
import {
  appendAudit,
  computePriority,
  recordErrorInDocument,
} from "./store-data.js";
import {
  decryptEmailCredential,
  encryptEmailCredential,
} from "./email-intake/email-credentials.js";

export interface AzureDevOpsConfigurationResponse
  extends AzureDevOpsIngestionConfiguration {
  revisionId: string;
  repositories: RepositoryDesiredState["configuration"]["repositories"];
  states: AzureDevOpsSourceState[];
  credentials: AzureDevOpsCredentialSummary[];
  intakes: AzureDevOpsIntakeRecord[];
}

export class AzureDevOpsStore {
  constructor(
    private readonly context: StoreContext,
    private readonly credentialKey?: string,
  ) {}

  listDueSourceRefs(observedAt = new Date().toISOString()) {
    return this.context.listDueAzureDevOpsSourceRefs(observedAt);
  }

  async listConfiguration(
    organizationId: string,
    includeRuntime = true,
  ): Promise<AzureDevOpsConfigurationResponse> {
    const [revision, data] = await Promise.all([
      this.context.findLatestDesiredState(organizationId),
      this.context.read({
        organizationId,
        collections: includeRuntime
          ? ["azureDevOpsCredentials", "azureDevOpsSourceStates", "azureDevOpsIntakes"]
          : [],
      }),
    ]);
    const desired = RepositoryDesiredStateSchema.parse(revision);
    const configuration = desired.configuration.azureDevOpsIngestion
      ?? AzureDevOpsIngestionConfigurationSchema.parse({});
    return {
      revisionId: desired.revisionId,
      ...configuration,
      repositories: desired.configuration.repositories,
      states: includeRuntime ? data.azureDevOpsSourceStates : [],
      credentials: includeRuntime
        ? data.azureDevOpsCredentials.map(({ ciphertext: _ciphertext, ...record }) => record)
        : [],
      intakes: includeRuntime
        ? [...data.azureDevOpsIntakes]
            .sort((left, right) => right.workItem.changedAt.localeCompare(left.workItem.changedAt))
            .slice(0, 100)
        : [],
    };
  }

  async saveCredential(input: {
    id: string;
    accountId: string;
    pat: string;
  }, organizationId: string, actor: string): Promise<AzureDevOpsCredentialSummary> {
    if (!this.credentialKey) {
      throw new Error("Hub credential encryption is not configured.");
    }
    if (!input.pat.trim() || Buffer.byteLength(input.pat, "utf8") > 4_096) {
      throw new Error("A bounded Azure DevOps PAT is required.");
    }
    const now = new Date().toISOString();
    const current = await this.context.read({
      organizationId,
      collections: ["azureDevOpsCredentials"],
    });
    const previous = current.azureDevOpsCredentials.find((credential) =>
      credential.id === input.id);
    const record = AzureDevOpsCredentialRecordSchema.parse({
      organizationId,
      id: input.id,
      accountId: input.accountId,
      ciphertext: encryptEmailCredential(input.pat, this.credentialKey, {
        organizationId,
        credentialId: input.id,
        adapterId: "azure-devops",
      }),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
    await this.context.mutate((data) => {
      data.azureDevOpsCredentials = data.azureDevOpsCredentials.filter(
        (credential) => credential.organizationId !== organizationId
          || credential.id !== record.id,
      );
      data.azureDevOpsCredentials.push(record);
      appendAudit(data, {
        organizationId,
        actor,
        action: "azure-devops-credential.save",
        targetType: "azure-devops-credential",
        targetId: record.id,
        reason: "Azure DevOps PAT replaced; secret remains encrypted and write-only.",
        outcome: "succeeded",
      });
    }, {
      organizationId,
      collections: ["azureDevOpsCredentials", "audits"],
      locks: [{ collection: "azureDevOpsCredentials", ids: [record.id] }],
      appendOnlyCollections: ["audits"],
    });
    const { ciphertext: _ciphertext, ...summary } = record;
    return summary;
  }

  async revokeCredential(
    organizationId: string,
    credentialId: string,
    actor: string,
  ): Promise<AzureDevOpsCredentialSummary | undefined> {
    return this.context.mutate((data) => {
      const record = data.azureDevOpsCredentials.find((credential) =>
        credential.organizationId === organizationId
        && credential.id === credentialId);
      if (!record) return undefined;
      const now = new Date().toISOString();
      record.revokedAt = now;
      record.updatedAt = now;
      appendAudit(data, {
        organizationId,
        actor,
        action: "azure-devops-credential.revoke",
        targetType: "azure-devops-credential",
        targetId: record.id,
        reason: "Azure DevOps PAT revoked.",
        outcome: "succeeded",
      });
      const { ciphertext: _ciphertext, ...summary } = record;
      return summary;
    }, {
      organizationId,
      collections: ["azureDevOpsCredentials", "audits"],
      locks: [{ collection: "azureDevOpsCredentials", ids: [credentialId] }],
      appendOnlyCollections: ["audits"],
    });
  }

  async markCredentialVerified(
    organizationId: string,
    credentialId: string,
  ): Promise<void> {
    await this.context.mutate((data) => {
      const record = data.azureDevOpsCredentials.find((credential) =>
        credential.organizationId === organizationId
        && credential.id === credentialId);
      if (!record) return;
      record.lastVerifiedAt = new Date().toISOString();
      record.updatedAt = record.lastVerifiedAt;
    }, {
      organizationId,
      collections: ["azureDevOpsCredentials"],
      locks: [{ collection: "azureDevOpsCredentials", ids: [credentialId] }],
    });
  }

  async getCredential(
    organizationId: string,
    credentialId: string,
  ): Promise<string | undefined> {
    if (!this.credentialKey) {
      throw new Error("Hub credential encryption is not configured.");
    }
    const data = await this.context.read({
      organizationId,
      collections: ["azureDevOpsCredentials"],
    });
    const record = data.azureDevOpsCredentials.find((credential) =>
      credential.organizationId === organizationId
      && credential.id === credentialId
      && !credential.revokedAt);
    if (!record) return undefined;
    return decryptEmailCredential(record.ciphertext, this.credentialKey, {
      organizationId,
      credentialId,
      adapterId: "azure-devops",
    });
  }

  async claimSourceLease(input: {
    organizationId: string;
    sourceId: string;
    owner: string;
    leaseSeconds: number;
    now?: string;
  }): Promise<AzureDevOpsSourceState | undefined> {
    const now = input.now ?? new Date().toISOString();
    const expiresAt = new Date(
      Date.parse(now) + Math.max(10, Math.min(300, input.leaseSeconds)) * 1_000,
    ).toISOString();
    return this.context.mutate((data) => {
      const current = data.azureDevOpsSourceStates.find((state) =>
        state.organizationId === input.organizationId
        && state.sourceId === input.sourceId);
      if (current?.leaseExpiresAt
        && current.leaseExpiresAt > now
        && current.leaseOwner !== input.owner) return undefined;
      const next = AzureDevOpsSourceStateSchema.parse({
        ...(current ?? {
          organizationId: input.organizationId,
          sourceId: input.sourceId,
          health: { state: "unknown", consecutiveFailures: 0 },
        }),
        leaseOwner: input.owner,
        leaseExpiresAt: expiresAt,
        updatedAt: now,
      });
      data.azureDevOpsSourceStates = data.azureDevOpsSourceStates.filter(
        (state) => state.organizationId !== input.organizationId
          || state.sourceId !== input.sourceId,
      );
      data.azureDevOpsSourceStates.push(next);
      return next;
    }, {
      organizationId: input.organizationId,
      collections: ["azureDevOpsSourceStates"],
      locks: [{ collection: "azureDevOpsSourceStates", ids: [input.sourceId] }],
    });
  }

  async saveSourceState(
    state: AzureDevOpsSourceState,
    expectedLeaseOwner: string,
  ): Promise<AzureDevOpsSourceState | undefined> {
    const parsed = AzureDevOpsSourceStateSchema.parse(state);
    return this.context.mutate((data) => {
      const current = data.azureDevOpsSourceStates.find((candidate) =>
        candidate.organizationId === parsed.organizationId
        && candidate.sourceId === parsed.sourceId);
      if (
        current?.leaseOwner !== expectedLeaseOwner
        || !current.leaseExpiresAt
        || current.leaseExpiresAt <= new Date().toISOString()
      ) return undefined;
      data.azureDevOpsSourceStates = data.azureDevOpsSourceStates.filter(
        (candidate) => candidate.organizationId !== parsed.organizationId
          || candidate.sourceId !== parsed.sourceId,
      );
      data.azureDevOpsSourceStates.push(parsed);
      return parsed;
    }, {
      organizationId: parsed.organizationId,
      collections: ["azureDevOpsSourceStates"],
      locks: [{ collection: "azureDevOpsSourceStates", ids: [parsed.sourceId] }],
    });
  }

  async recordWorkItem(input: {
    organizationId: string;
    accountId: string;
    source: AzureDevOpsSource;
    filterId: string;
    repositorySlug: string;
    environment: "production" | "staging";
    workItem: AzureDevOpsWorkItemSnapshot;
  }): Promise<{ incident: Incident; intake: AzureDevOpsIntakeRecord; created: boolean }> {
    const linkId = workItemLinkId(
      input.accountId,
      input.source.project,
      input.workItem.id,
    );
    const intakeId = linkId.replace("azure_devops_link_", "azure_devops_intake_");
    const observed = {
      organizationId: input.organizationId,
      source: "manual" as const,
      service: "azure-devops",
      environment: input.environment,
      severity: "warning" as const,
      message: `${input.workItem.title}\n\n${input.workItem.body}`.trim(),
      occurredAt: input.workItem.createdAt,
      repository: { slug: input.repositorySlug },
      attributes: {
        azureDevOpsWorkItemId: String(input.workItem.id),
        azureDevOpsProject: input.source.project,
        azureDevOpsWorkItemType: input.workItem.workItemType,
      },
    };
    return this.context.mutateIncidentIngestion({
      organizationId: input.organizationId,
      fingerprint: fingerprintError(observed),
      repositorySlug: input.repositorySlug,
      service: observed.service,
      environment: observed.environment,
      azureDevOps: { intakeId, linkId },
    }, (data, pendingTriageCount) => {
      const existingLink = data.azureDevOpsWorkItemLinks.find((link) =>
        link.organizationId === input.organizationId && link.id === linkId);
      if (existingLink) {
        const incident = data.incidents.find((candidate) =>
          candidate.organizationId === input.organizationId
          && candidate.id === existingLink.incidentId);
        const intake = data.azureDevOpsIntakes.find((candidate) =>
          candidate.organizationId === input.organizationId
          && candidate.accountId === input.accountId
          && candidate.project === input.source.project
          && candidate.workItem.id === input.workItem.id);
        if (!incident || !intake) {
          throw new Error("Azure DevOps work-item association is incomplete.");
        }
        intake.workItem = input.workItem;
        intake.updatedAt = new Date().toISOString();
        existingLink.revision = input.workItem.revision;
        existingLink.remoteState = input.workItem.state;
        existingLink.updatedAt = intake.updatedAt;
        applyRemoteState(incident, input.source, input.workItem.state, intake.updatedAt);
        return { incident, intake, created: false };
      }

      const result = recordErrorInDocument(
        data,
        observed,
        24 * 60,
        { correlationId: randomUUID(), traceId: randomUUID() },
        this.context.tenantLimits.pendingTriage,
        pendingTriageCount,
      );
      const incident = result.incident;
      const now = new Date().toISOString();
      const metadata = {
        accountId: input.accountId,
        sourceId: input.source.id,
        project: input.source.project,
        workItemId: input.workItem.id,
        workItemUrl: input.workItem.url,
        revision: input.workItem.revision,
        workItemType: input.workItem.workItemType,
        remoteState: input.workItem.state,
        assignedTo: input.workItem.assignedTo,
        tags: input.workItem.tags,
        filterId: input.filterId,
      };
      if (result.created) {
        incident.title = input.workItem.title;
        incident.origin = "azure-devops";
        incident.azureDevOps = metadata;
        incident.priority = computePriority(incident);
        incident.timeline = [{
          id: randomUUID(),
          at: input.workItem.createdAt,
          kind: "observed",
          label: "Azure DevOps work item ingested",
          detail: `${input.source.project} #${input.workItem.id}`,
        }];
      } else if (!incident.azureDevOps) {
        incident.azureDevOps = metadata;
        incident.timeline.unshift({
          id: randomUUID(),
          at: now,
          kind: "observed",
          label: "Azure DevOps work item linked",
          detail: `${input.source.project} #${input.workItem.id}`,
        });
        incident.timeline = incident.timeline.slice(0, 60);
      }
      applyRemoteState(incident, input.source, input.workItem.state, now);
      const intake = AzureDevOpsIntakeRecordSchema.parse({
        id: intakeId,
        organizationId: input.organizationId,
        accountId: input.accountId,
        sourceId: input.source.id,
        project: input.source.project,
        workItem: input.workItem,
        filterId: input.filterId,
        repositorySlug: input.repositorySlug,
        incidentId: incident.id,
        firstSeenAt: now,
        updatedAt: now,
      });
      const link = AzureDevOpsWorkItemLinkSchema.parse({
        organizationId: input.organizationId,
        id: linkId,
        accountId: input.accountId,
        sourceId: input.source.id,
        project: input.source.project,
        workItemId: input.workItem.id,
        incidentId: incident.id,
        revision: input.workItem.revision,
        remoteState: input.workItem.state,
        lastIncidentState: incident.state,
        lastSyncedAt: now,
        updatedAt: now,
      });
      data.azureDevOpsIntakes.push(intake);
      data.azureDevOpsWorkItemLinks.push(link);
      return { incident, intake, created: result.created };
    });
  }

  async listLinksForSource(
    organizationId: string,
    sourceId: string,
  ): Promise<Array<{
    link: AzureDevOpsWorkItemLink;
    incident: Incident;
    intake?: AzureDevOpsIntakeRecord;
  }>> {
    const targeted = this.context.backend.azureDevOpsReader?.listLinksForSource;
    if (targeted) {
      return (await targeted(organizationId, sourceId)).flatMap((row) => {
        const link = AzureDevOpsWorkItemLinkSchema.safeParse(row.link);
        const incident = IncidentSchema.safeParse(row.incident);
        const intake = row.intake
          ? AzureDevOpsIntakeRecordSchema.safeParse(row.intake)
          : undefined;
        if (!link.success || !incident.success || (intake && !intake.success)) return [];
        return [{
          link: link.data,
          incident: incident.data,
          ...(intake?.success ? { intake: intake.data } : {}),
        }];
      });
    }
    const data = await this.context.read({
      organizationId,
      collections: ["azureDevOpsWorkItemLinks", "azureDevOpsIntakes", "incidents"],
    });
    return data.azureDevOpsWorkItemLinks.flatMap((link) => {
      if (link.organizationId !== organizationId || link.sourceId !== sourceId) return [];
      const incident = data.incidents.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.id === link.incidentId);
      const intake = data.azureDevOpsIntakes.find((candidate) =>
        candidate.organizationId === organizationId
        && candidate.sourceId === sourceId
        && candidate.workItem.id === link.workItemId);
      return incident ? [{ link, incident, ...(intake ? { intake } : {}) }] : [];
    });
  }

  async updateLinkedWorkItem(input: {
    organizationId: string;
    linkId: string;
    incidentId: string;
    intakeId?: string;
    source: AzureDevOpsSource;
    workItem: AzureDevOpsWorkItemSnapshot;
  }): Promise<boolean> {
    return this.context.mutate((data) => {
      const link = data.azureDevOpsWorkItemLinks.find((candidate) =>
        candidate.organizationId === input.organizationId
        && candidate.id === input.linkId);
      if (!link) return false;
      const incident = data.incidents.find((candidate) =>
        candidate.organizationId === input.organizationId
        && candidate.id === input.incidentId);
      const intake = input.intakeId
        ? data.azureDevOpsIntakes.find((candidate) =>
            candidate.organizationId === input.organizationId
            && candidate.id === input.intakeId)
        : undefined;
      if (!incident || (input.intakeId && !intake)) return false;
      const now = new Date().toISOString();
      if (intake) {
        intake.workItem = input.workItem;
        intake.updatedAt = now;
      }
      link.revision = input.workItem.revision;
      link.remoteState = input.workItem.state;
      link.lastSyncedAt = now;
      link.updatedAt = now;
      incident.azureDevOps = {
        ...(incident.azureDevOps ?? {
          accountId: link.accountId,
          sourceId: input.source.id,
          project: link.project,
          workItemId: input.workItem.id,
          workItemUrl: input.workItem.url,
          workItemType: input.workItem.workItemType,
        }),
        revision: input.workItem.revision,
        remoteState: input.workItem.state,
        assignedTo: input.workItem.assignedTo,
        tags: input.workItem.tags,
      };
      applyRemoteState(incident, input.source, input.workItem.state, now);
      link.lastIncidentState = incident.state;
      return true;
    }, {
      organizationId: input.organizationId,
      collections: [
        "incidents",
        ...(input.intakeId ? ["azureDevOpsIntakes" as const] : []),
        "azureDevOpsWorkItemLinks",
      ],
      locks: [
        { collection: "incidents", ids: [input.incidentId] },
        ...(input.intakeId
          ? [{ collection: "azureDevOpsIntakes" as const, ids: [input.intakeId] }]
          : []),
        { collection: "azureDevOpsWorkItemLinks", ids: [input.linkId] },
      ],
    });
  }

  async saveLink(link: AzureDevOpsWorkItemLink): Promise<void> {
    const parsed = AzureDevOpsWorkItemLinkSchema.parse(link);
    await this.context.mutate((data) => {
      data.azureDevOpsWorkItemLinks = data.azureDevOpsWorkItemLinks.filter(
        (candidate) => candidate.organizationId !== parsed.organizationId
          || candidate.id !== parsed.id,
      );
      data.azureDevOpsWorkItemLinks.push(parsed);
    }, {
      organizationId: parsed.organizationId,
      collections: ["azureDevOpsWorkItemLinks"],
      locks: [{ collection: "azureDevOpsWorkItemLinks", ids: [parsed.id] }],
    });
  }

  async saveOutboundLink(input: {
    organizationId: string;
    accountId: string;
    sourceId?: string;
    project: string;
    incidentId: string;
    workItem: AzureDevOpsWorkItemSnapshot;
  }): Promise<AzureDevOpsWorkItemLink> {
    const now = new Date().toISOString();
    const incident = await this.context.read({
      organizationId: input.organizationId,
      collections: ["incidents"],
    }).then((data) => data.incidents.find((candidate) => candidate.id === input.incidentId));
    if (!incident) throw new Error("Incident is unavailable for Azure DevOps linking.");
    const link = AzureDevOpsWorkItemLinkSchema.parse({
      organizationId: input.organizationId,
      id: workItemLinkId(input.accountId, input.project, input.workItem.id),
      accountId: input.accountId,
      sourceId: input.sourceId,
      project: input.project,
      workItemId: input.workItem.id,
      incidentId: input.incidentId,
      revision: input.workItem.revision,
      remoteState: input.workItem.state,
      lastIncidentState: incident.state,
      lastSyncedAt: now,
      updatedAt: now,
    });
    await this.saveLink(link);
    return link;
  }
}

function applyRemoteState(
  incident: Incident,
  source: AzureDevOpsSource,
  remoteState: string,
  now: string,
): void {
  const entry = Object.entries(source.stateMapping).find(([, value]) =>
    value.localeCompare(remoteState, undefined, { sensitivity: "accent" }) === 0);
  const state = entry?.[0] as IncidentState | undefined;
  if (!state || incident.state === state) return;
  incident.state = state;
  if (state === "closed") {
    incident.status = "resolved";
    incident.closure = {
      code: "already-addressed",
      note: `Closed from Azure DevOps state ${remoteState}.`,
      closedAt: now,
      closedBy: "system:azure-devops",
    };
  } else {
    incident.closure = undefined;
    if (state === "active" && incident.status === "new") {
      incident.status = "acknowledged";
    }
  }
  incident.timeline.unshift({
    id: randomUUID(),
    at: now,
    kind: "status",
    label: "State synchronized from Azure DevOps",
    detail: remoteState,
  });
  incident.timeline = incident.timeline.slice(0, 60);
}

function workItemLinkId(
  accountId: string,
  project: string,
  workItemId: number,
): string {
  return `azure_devops_link_${createHash("sha256")
    .update(`${accountId}\0${project.toLowerCase()}\0${workItemId}`)
    .digest("hex")}`;
}
