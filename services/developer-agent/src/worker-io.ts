import {
  redactCredentials,
  type ArtifactCategory,
  type Incident,
  type InvestigationJob,
  type ProviderAdapter,
  type ProviderObjectReference,
  type ProviderWriteAudit,
} from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import { cleanupRetainedWorktree } from "./worktree.js";

type BrokerRequest = (path: string, init?: RequestInit) => Promise<Response>;
type JobWithIncident = InvestigationJob & { incident: Incident };

export async function cleanupWorkerWorkspace(input: {
  brokerRequest: BrokerRequest;
  policies: Map<string, RepositoryPolicy>;
  worktreeRoot?: string;
  runId: string;
}): Promise<boolean> {
  const response = await input.brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(input.runId)}/workspace`,
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(`Unable to load retained workspace (${response.status}).`);
  }
  const detail = await response.json() as {
    job: InvestigationJob;
    incident: Incident;
  };
  const repository = detail.incident.error.repository;
  const policy = repository
    ? input.policies.get(repository.slug)
    : undefined;
  if (!policy) {
    throw new Error("The retained workspace repository policy is unavailable.");
  }
  try {
    await cleanupRetainedWorktree(
      detail.incident,
      policy,
      input.runId,
      input.worktreeRoot,
    );
    await reportWorkspace(input.brokerRequest, input.runId, "removed");
    return true;
  } catch (error) {
    const detailMessage = redactCredentials(
      error instanceof Error ? error.message : String(error),
    ).slice(0, 1_000);
    if (/workspace is missing|worktree is missing/i.test(detailMessage)) {
      await reportWorkspace(
        input.brokerRequest,
        input.runId,
        "missing",
        detailMessage,
      );
      return true;
    }
    await reportWorkspace(
      input.brokerRequest,
      input.runId,
      "retained",
      detailMessage,
    ).catch(() => undefined);
    throw error;
  }
}

class PermanentArtifactUploadError extends Error {}

export async function uploadWorkerArtifact(input: {
  brokerRequest: BrokerRequest;
  job: JobWithIncident;
  category: ArtifactCategory;
  content: string;
  contentType: string;
  operationKeySuffix?: string;
  operationKeyOverride?: string;
}): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await input.brokerRequest("/api/agent/artifacts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          category: input.category,
          operationKey: input.operationKeyOverride
            ?? `${input.job.id}:${input.job.attempts}:${input.category}${input.operationKeySuffix ? `:${input.operationKeySuffix}` : ""}`,
          contentType: input.contentType,
          contentBase64: Buffer.from(
            redactCredentials(input.content),
            "utf8",
          ).toString("base64"),
          incidentId: input.job.incident.id,
          jobId: input.job.id,
        }),
      });
      if (response.ok) return;
      const responseError = new Error(`Artifact upload failed (${response.status}).`);
      lastError = responseError;
      if (response.status >= 400
        && response.status < 500
        && ![408, 429].includes(response.status)) {
        throw new PermanentArtifactUploadError(responseError.message);
      }
    } catch (error) {
      if (error instanceof PermanentArtifactUploadError) throw error;
      lastError = error;
    }
    if (attempt < 3) {
      await new Promise((resolveDelay) =>
        setTimeout(resolveDelay, attempt * 500));
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Artifact upload failed after three attempts.");
}

export async function auditWorkerProviders(input: {
  getProvider(adapterId: string): ProviderAdapter;
  incident: Incident;
  policy: RepositoryPolicy;
  branch: string;
  workingDirectory: string;
  expectedRemoteHead?: string;
  startedAt?: string;
  recordedReferences: ProviderObjectReference[];
  operatorContinuation?: boolean;
}): Promise<ProviderWriteAudit[]> {
  const bindings = new Map([
    [input.policy.scm.adapterId, input.policy.scm],
    [input.policy.tracker.adapterId, input.policy.tracker],
  ]);
  let audits: ProviderWriteAudit[] = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    audits = await Promise.all(
      [...bindings.entries()].map(([adapterId, binding]) =>
        input.getProvider(adapterId).auditWrites({
          incident: input.incident,
          binding,
          repository: input.incident.error.repository!,
          branch: input.branch,
          expectedRemoteHead: input.expectedRemoteHead,
          startedAt: input.startedAt,
          recordedReferences: input.recordedReferences.filter((reference) =>
            reference.adapterId === adapterId),
          workingDirectory: input.workingDirectory,
          operatorContinuation: input.operatorContinuation,
        })),
    );
    if (audits.every((audit) => audit.passed) || attempt === 3) return audits;
    await new Promise((resolveDelay) =>
      setTimeout(resolveDelay, attempt * 500));
  }
  return audits;
}

async function reportWorkspace(
  brokerRequest: BrokerRequest,
  runId: string,
  status: "retained" | "removed" | "missing",
  detail?: string,
): Promise<void> {
  const response = await brokerRequest(
    `/api/agent/jobs/${encodeURIComponent(runId)}/workspace`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status, ...(detail ? { detail } : {}) }),
    },
  );
  if (!response.ok) {
    throw new Error(`Unable to report retained workspace (${response.status}).`);
  }
}
