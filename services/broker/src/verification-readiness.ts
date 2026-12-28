import type { RepositoryPolicy } from "@faultline/contracts";

export function incidentVerificationReadiness(
  policies: RepositoryPolicy[],
  repositorySlug?: string,
): { fullSuiteConfigured: boolean } {
  const policy = policies.find((candidate) =>
    candidate.slug === repositorySlug);
  return {
    fullSuiteConfigured: Boolean(
      policy
      && (
        policy.verification.fullSuite.length
        || policy.testCommands.length
      ),
    ),
  };
}
