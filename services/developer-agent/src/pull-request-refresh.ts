import {
  ProviderObjectReferenceSchema,
  type Incident,
  type InvestigationJob,
  type ProviderAdapter,
} from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import type { BrokerRequest } from "./worker-support.js";

export async function refreshPullRequest(
  request: { runId: string; referenceUrl: string },
  brokerRequest: BrokerRequest,
  policies: ReadonlyMap<string, RepositoryPolicy>,
  providers: readonly ProviderAdapter[],
): Promise<string> {
  const response = await brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(request.runId)}/investigation-result`,
  );
  if (!response.ok) throw new Error("The investigation is unavailable on this Developer.");
  const { job, incident } = await response.json() as {
    job: InvestigationJob; incident: Incident;
  };
  const reference = job.providerReferences.find((candidate) =>
    candidate.kind === "pull-request" && candidate.url === request.referenceUrl);
  const repository = incident.error.repository;
  const policy = repository && policies.get(repository.slug);
  const provider = providers.find((candidate) => candidate.id === reference?.adapterId);
  if (job.id !== request.runId || !reference
    || !repository || !policy || !provider || policy.scm.adapterId !== reference.adapterId) {
    throw new Error("The recorded PR or its repository configuration is unavailable.");
  }
  const current = ProviderObjectReferenceSchema.parse(
    await provider.getReferenceStatus(reference, policy.scm, repository),
  );
  if (current.organizationId !== reference.organizationId
    || current.adapterId !== reference.adapterId || current.kind !== reference.kind
    || current.externalId !== reference.externalId || current.url !== reference.url) {
    throw new Error("The provider returned a different PR than the one requested.");
  }
  const saved = await brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(job.id)}/pull-request`,
    { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(current) },
  );
  if (!saved.ok) throw new Error("The PR status was checked but could not be saved. Try again.");
  const result = await saved.json() as { status: string };
  return `PR #${current.externalId} is ${result.status.toLowerCase()}.`;
}
