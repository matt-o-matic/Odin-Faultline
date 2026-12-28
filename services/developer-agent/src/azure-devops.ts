import {
  ProviderObjectReferenceSchema,
  type AzureDevOpsWorkItemSnapshot,
  type DuplicateSearchResult,
  type Incident,
  type ProviderAdapter,
  type ProviderBinding,
  type ProviderCapability,
  type ProviderObjectReference,
  type RepositoryRef,
  type ResolvedProviderRepository,
} from "@faultline/contracts";
import type { BrokerRequest } from "./worker-support.js";
import { titleSimilarity } from "./github.js";

export class AzureDevOpsTrackerAdapter implements ProviderAdapter {
  readonly id = "azure-devops" as const;
  readonly capabilities: ReadonlySet<ProviderCapability> = new Set([
    "duplicate-search",
    "issue-operations",
    "reference-status",
    "authentication-probe",
  ]);

  constructor(private readonly request: BrokerRequest) {}

  async probeAuthentication(binding?: ProviderBinding) {
    if (!binding?.registrationId) {
      return { authenticated: false, detail: "Connect an Azure DevOps account in Hub settings." };
    }
    return this.call("probe", binding);
  }

  async resolveRepository(
    _binding: ProviderBinding,
    _repository: RepositoryRef,
  ): Promise<ResolvedProviderRepository> {
    throw new Error("Azure DevOps is configured as a tracker and cannot resolve an SCM repository.");
  }

  async materializeCheckout(
    _repository: ResolvedProviderRepository,
    _destination: string,
  ): Promise<string> {
    throw new Error("Azure DevOps is configured as a tracker and cannot materialize a checkout.");
  }

  async searchDuplicates(
    incident: Incident,
    binding: ProviderBinding,
  ): Promise<DuplicateSearchResult> {
    const exact = await this.search(binding, `faultline ${incident.fingerprint}`);
    const marker = exact.find((item) => item.body.includes(incident.fingerprint));
    if (marker) {
      return {
        outcome: "confident",
        reference: reference(incident.organizationId, marker),
        confidence: 1,
        rationale: "The Azure DevOps work item contains this incident's exact Faultline fingerprint.",
      };
    }
    const candidates = (await this.search(binding, incident.title))
      .map((item) => ({ item, score: titleSimilarity(incident.title, item.title) }))
      .filter(({ score }) => score >= 0.72)
      .sort((left, right) => right.score - left.score);
    if (!candidates.length) return { outcome: "none" };
    return {
      outcome: "possible",
      candidates: candidates.slice(0, 5).map(({ item }) => reference(incident.organizationId, item)),
      confidence: candidates[0]!.score,
      rationale: "Azure DevOps contains work items with similar titles; a human should confirm identity.",
    };
  }

  async findOperationReference(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    kind: "issue" | "change-request",
  ): Promise<ProviderObjectReference | undefined> {
    if (kind === "change-request") return undefined;
    const items = await this.search(binding, operationKey);
    const item = items.find((candidate) => candidate.body.includes(`Faultline operation: ${operationKey}`));
    return item ? reference(incident.organizationId, item) : undefined;
  }

  async getReferenceStatus(
    input: ProviderObjectReference,
    binding: ProviderBinding,
    _repository: RepositoryRef,
  ): Promise<ProviderObjectReference | undefined> {
    const id = Number(input.externalId);
    if (input.adapterId !== this.id || input.kind !== "work-item"
      || binding.adapterId !== this.id || !Number.isSafeInteger(id) || id < 1) return undefined;
    const url = new URL(input.url);
    const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (url.protocol !== "https:" || url.hostname !== "dev.azure.com" || url.username || url.password
      || path.length !== 5 || path[1]?.toLowerCase() !== binding.projectKey?.toLowerCase()
      || path[2] !== "_workitems" || path[3] !== "edit" || path[4] !== input.externalId) {
      throw new Error("The linked Azure DevOps work item URL does not match the configured project.");
    }
    const payload = await this.call<{ item?: AzureDevOpsWorkItemSnapshot; closed?: boolean }>("get", binding, { id });
    if (!payload.item) return undefined;
    if (payload.item.id !== id || payload.item.url !== input.url) {
      throw new Error("Azure DevOps returned a different work item than the recorded link.");
    }
    return { ...reference(input.organizationId, payload.item), ...(payload.closed ? { status: "CLOSED" } : {}) };
  }

  async createIssue(
    incident: Incident,
    binding: ProviderBinding,
    operationKey: string,
    tags: readonly string[] = [],
  ): Promise<ProviderObjectReference> {
    const payload = await this.call<{ item: AzureDevOpsWorkItemSnapshot }>("create", binding, {
      incident,
      operationKey,
      tags,
      workItemType: "Issue",
    });
    return reference(incident.organizationId, payload.item);
  }

  async reopenIssue(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference> {
    const payload = await this.call<{ item: AzureDevOpsWorkItemSnapshot }>("reopen", input.binding, {
      id: Number(input.reference.externalId),
      state: "Active",
    });
    return reference(input.incident.organizationId, payload.item);
  }

  async closeIssue(input: {
    jobId: string;
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
  }): Promise<ProviderObjectReference> {
    const repository = input.incident.error.repository;
    if (!repository || input.incident.organizationId !== input.reference.organizationId) {
      throw new Error("Azure DevOps closure requires the recorded tenant and investigation repository.");
    }
    const current = await this.getReferenceStatus(input.reference, input.binding, repository);
    if (!current) throw new Error("The linked Azure DevOps work item is unavailable.");
    if (current.status === "CLOSED") return current;
    const payload = await this.call<{ item: AzureDevOpsWorkItemSnapshot; closed: boolean }>("close", input.binding, {
      id: Number(current.externalId), jobId: input.jobId, reference: current,
    });
    if (!payload.closed || payload.item.url !== current.url || String(payload.item.id) !== current.externalId) {
      throw new Error("Azure DevOps has not confirmed closure of the recorded work item.");
    }
    return { ...reference(input.incident.organizationId, payload.item), status: "CLOSED" };
  }

  async applyIssueTags(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    tags: readonly string[];
  }): Promise<ProviderObjectReference> {
    const payload = await this.call<{ item: AzureDevOpsWorkItemSnapshot }>("tag", input.binding, {
      id: Number(input.reference.externalId),
      tags: input.tags,
    });
    return reference(input.incident.organizationId, payload.item);
  }

  async upsertIssueComment(input: {
    incident: Incident;
    binding: ProviderBinding;
    reference: ProviderObjectReference;
    operationKey: string;
    body: string;
  }) {
    const comment = await this.call<{ id: string; url: string }>("comment", input.binding, {
      id: Number(input.reference.externalId),
      operationKey: input.operationKey,
      text: input.body,
    });
    return { externalId: comment.id, url: comment.url };
  }

  async publishChange(): Promise<ProviderObjectReference> {
    throw new Error("Azure DevOps is configured as a tracker and cannot publish code changes.");
  }

  async auditWrites() {
    return {
      passed: true,
      unexplainedCommits: [],
      unexplainedReferences: [],
      checkedAt: new Date().toISOString(),
    };
  }

  private async search(binding: ProviderBinding, terms: string) {
    const payload = await this.call<{ items: AzureDevOpsWorkItemSnapshot[] }>("search", binding, { terms });
    return payload.items;
  }

  private async call<T = { authenticated: boolean; accountLabel?: string; detail: string }>(
    operation: string,
    binding: ProviderBinding,
    body: Record<string, unknown> = {},
  ): Promise<T> {
    if (!binding.registrationId) throw new Error("Azure DevOps registration is unavailable.");
    const response = await this.request("/api/agent/providers/azure-devops", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operation,
        registrationId: binding.registrationId,
        ...(binding.projectKey ? { project: binding.projectKey } : {}),
        ...body,
      }),
    });
    const responseBody = await response.text();
    let payload: T & { error?: string };
    try {
      payload = JSON.parse(responseBody) as T & { error?: string };
    } catch {
      if (!response.ok) {
        throw new Error(
          `Azure DevOps provider request failed (${response.status}).`,
        );
      }
      throw new Error("Azure DevOps provider returned invalid JSON.");
    }
    if (!response.ok) {
      throw new Error(
        payload.error ?? `Azure DevOps provider request failed (${response.status}).`,
      );
    }
    return payload;
  }
}

function reference(
  organizationId: string,
  item: AzureDevOpsWorkItemSnapshot,
): ProviderObjectReference {
  return ProviderObjectReferenceSchema.parse({
    organizationId,
    adapterId: "azure-devops",
    kind: "work-item",
    externalId: String(item.id),
    url: item.url,
    status: item.state,
    title: item.title,
  });
}
