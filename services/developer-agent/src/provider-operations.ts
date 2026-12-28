import {
  type Incident,
  type ProviderAdapter,
  type ProviderObjectReference,
  type ProviderWriteAudit,
} from "@faultline/contracts";
import type { RepositoryPolicy } from "./config.js";
import { auditWorkerProviders } from "./worker-io.js";
import { publicationPolicyContextHash } from "./worker-helpers.js";

export class ProviderOperations {
  constructor(
    private readonly providers: Map<string, ProviderAdapter>,
    private readonly getPolicies: () => Map<string, RepositoryPolicy>,
  ) {}

  provider(adapterId: string): ProviderAdapter {
    const provider = this.providers.get(adapterId);
    if (!provider) {
      throw new Error(
        `Provider adapter ${adapterId} is not available on this station.`,
      );
    }
    return provider;
  }

  assertPolicyCurrent(expected: RepositoryPolicy): void {
    const current = this.getPolicies().get(expected.slug);
    if (
      !current
      || publicationPolicyContextHash(current)
        !== publicationPolicyContextHash(expected)
    ) {
      throw new Error(
        `Repository policy changed while ${expected.slug} was running; publication was stopped before any further provider write.`,
      );
    }
  }

  audit(input: {
    jobId: string;
    incident: Incident;
    policy: RepositoryPolicy;
    branch: string;
    workingDirectory: string;
    expectedRemoteHead?: string;
    startedAt?: string;
    recordedReferences: ProviderObjectReference[];
    operatorContinuation?: boolean;
  }): Promise<ProviderWriteAudit[]> {
    return auditWorkerProviders({
      ...input,
      getProvider: (adapterId) => this.provider(adapterId),

    });
  }

  async findInvestigationReferences(input: {
    jobId: string;
    incident: Incident;
    policy: RepositoryPolicy;
    recordedReferences: ProviderObjectReference[];
  }) {
    const tracker = this.provider(input.policy.tracker.adapterId);
    const scm = this.provider(input.policy.scm.adapterId);
    return {
      issue: input.recordedReferences.find((reference) =>
        reference.adapterId === tracker.id
        && (reference.kind === "issue" || reference.kind === "work-item"))
        ?? await tracker.findOperationReference(
          input.incident,
          input.policy.tracker,
          `${input.jobId}:issue`,
          "issue",
        ),
      existingChangeRequest: input.recordedReferences.find((reference) =>
        reference.adapterId === scm.id
        && (reference.kind === "pull-request"
          || reference.kind === "merge-request"))
        ?? await scm.findOperationReference(
          input.incident,
          input.policy.scm,
          `${input.jobId}:change-request`,
          "change-request",
        ),
    };
  }
}
