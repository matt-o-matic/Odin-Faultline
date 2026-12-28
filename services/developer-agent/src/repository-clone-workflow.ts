import { redactCredentials, type RepositoryCheckoutState, type RepositoryCloneRequest, type RepositoryPolicy } from "@faultline/contracts";
import { cloneRepositoryCheckout } from "./repository-service.js";

export async function runRepositoryClone(input: {
  request: RepositoryCloneRequest;
  requireSelectedDestination: boolean;
  policies: RepositoryPolicy[];
  stationId: string;
  sourceFolders: string[];
  materializeCheckout: (policy: RepositoryPolicy, target: string) => Promise<void>;
  observe: (checkout: RepositoryCheckoutState) => Promise<void>;
}): Promise<RepositoryCheckoutState> {
  await input.observe({
    stationId: input.stationId,
    repositorySlug: input.request.repositorySlug,
    status: "cloning",
    sourceFolders: input.sourceFolders,
    detail: "Cloning to the tenant-selected station destination.",
    observedAt: new Date().toISOString(),
  });
  try {
    const checkout = await cloneRepositoryCheckout(
      input.request,
      input.policies,
      input.stationId,
      input.sourceFolders,
      input.materializeCheckout,
      input.requireSelectedDestination,
    );
    await input.observe(checkout);
    return checkout;
  } catch (error) {
    const message = redactCredentials(
      error instanceof Error ? error.message : "Repository clone failed.",
    ).slice(0, 2_000);
    await input.observe({
      stationId: input.stationId,
      repositorySlug: input.request.repositorySlug,
      status: "failed",
      sourceFolders: input.sourceFolders,
      detail: message,
      observedAt: new Date().toISOString(),
    });
    throw new Error(message);
  }
}
