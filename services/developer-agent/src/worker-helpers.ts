import {
  canonicalJson,
  type InvestigationJob,
  type ProviderObjectReference,
  type ProviderWriteAudit,
} from "@faultline/contracts";
import { createHash } from "node:crypto";
import type { RepositoryPolicy } from "./config.js";

export function abortableDelay(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal.aborted) {
      rejectDelay(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      rejectDelay(signal.reason ?? new Error("Investigation cancelled."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolveDelay();
    }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function providerAuditsPassed(
  audits: ProviderWriteAudit[],
): boolean {
  return audits.every((audit) => audit.passed);
}

export function providerAuditFailureMessage(
  audits: ProviderWriteAudit[],
): string {
  const failed = audits.filter((audit) => !audit.passed);
  const commits = [...new Set(failed.flatMap((audit) => audit.unexplainedCommits))];
  const references = [...new Set(failed.flatMap((audit) =>
    audit.unexplainedReferences.map((reference) => reference.url)))];
  let message = "Provider-write audit failed.";
  let omitted = 0;
  for (const detail of [
    ...commits.map((commit) => `Unexpected remote branch commit: ${commit}.`),
    ...references.map((url) => `Provider object without a recorded Faultline publication: ${url}.`),
  ]) {
    if (message.length + detail.length < 3_500) message += ` ${detail}`;
    else omitted += 1;
  }
  if (omitted) message += ` ${omitted} additional item(s) are listed in the provider audit details.`;
  if (references.length) message += " These objects may have been created outside this run; review their ownership before retrying verification.";
  return message;
}

export function previousRecordedRemoteHead(
  job: InvestigationJob,
): string | undefined {
  return [...(job.providerAudits ?? [])]
    .reverse()
    .find((audit) => audit.passed && Boolean(audit.remoteHead))
    ?.remoteHead;
}

export function repositoryPolicyHash(policy: RepositoryPolicy): string {
  return createHash("sha256")
    .update(canonicalJson(policy))
    .digest("hex");
}

export function publicationPolicyContextHash(
  policy: RepositoryPolicy,
): string {
  return createHash("sha256")
    .update(canonicalJson({
      slug: policy.slug,
      defaultBranch: policy.defaultBranch,
      scm: policy.scm,
      tracker: policy.tracker,
      publication: policy.publication,
    }))
    .digest("hex");
}

export function mergeReferences(
  ...groups: ProviderObjectReference[][]
): ProviderObjectReference[] {
  const merged = new Map<string, ProviderObjectReference>();
  for (const reference of groups.flat()) {
    merged.set(
      `${reference.adapterId}:${reference.kind}:${reference.externalId}`,
      reference,
    );
  }
  return [...merged.values()];
}
