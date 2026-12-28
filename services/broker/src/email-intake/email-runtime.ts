import type { ArtifactStorage } from "../artifact-storage.js";
import type { BrokerStore } from "../store.js";
import { EmailIngestionWorker } from "./worker.js";
import type { BrokerRouteContext } from "../routes/route-context.js";
import { registerEmailIngestionRoutes } from "../routes/email-ingestion-routes.js";
import { readEmailClassifierConfig } from "./email-classifier.js";
import { loadSecretEnvironment } from "../runtime-secrets.js";
import { redactCredentials } from "@faultline/contracts";

export interface EmailClassifierRuntimeHealth {
  state: "enabled" | "disabled";
  detail: string;
}

export async function prepareEmailIngestionEnvironment(): Promise<
  EmailClassifierRuntimeHealth
> {
  let classifierHealth: EmailClassifierRuntimeHealth;
  try {
    await loadSecretEnvironment("FAULTLINE_EMAIL_CLASSIFIER_API_KEY");
    classifierHealth = emailClassifierRuntimeHealth(process.env);
  } catch (error) {
    classifierHealth = {
      state: "disabled",
      detail: `Classifier disabled: ${redactCredentials(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 500)}`,
    };
  }
  await loadSecretEnvironment("FAULTLINE_EMAIL_CREDENTIAL_KEY");
  await loadSecretEnvironment("FAULTLINE_GMAIL_OAUTH_CLIENT_SECRET");
  await loadSecretEnvironment("FAULTLINE_MICROSOFT_OAUTH_CLIENT_SECRET");
  return classifierHealth;
}

export function emailClassifierRuntimeHealth(
  env: NodeJS.ProcessEnv,
): EmailClassifierRuntimeHealth {
  try {
    return readEmailClassifierConfig(env)
      ? { state: "enabled", detail: "Classifier configured." }
      : { state: "disabled", detail: "Classifier is not configured." };
  } catch (error) {
    return {
      state: "disabled",
      detail: `Classifier disabled: ${redactCredentials(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 500)}`,
    };
  }
}

export function registerEmailWorker(
  context: BrokerRouteContext,
  store: BrokerStore,
  artifactStorage: ArtifactStorage,
  workerId: string,
  classifierEnabled = true,
): EmailIngestionWorker {
  const worker = new EmailIngestionWorker(store, artifactStorage, {
    workerId,
    ...(classifierEnabled ? {} : { classifier: false as const }),
  });
  registerEmailIngestionRoutes({
    ...context,
    testEmailConnection: (organizationId, credentialId) =>
      worker.testConnection(organizationId, credentialId),
    beginEmailOAuth: (organizationId, credentialId, redirectUri, accountDraft, expectedRevisionId) =>
      worker.beginOAuth(organizationId, credentialId, redirectUri, accountDraft, expectedRevisionId),
    completeEmailOAuth: (organizationId, state, code) =>
      worker.completeOAuth(organizationId, state, code),
    reprocessEmailIntake: (input) => worker.reprocessEmailIntake(input),
    evaluateEmailIntakeFilters: (input) => worker.evaluateEmailIntakeFilters(input),
    reclassifyEmailIntake: (input) => worker.reclassifyEmailIntake(input),
    startEmailReprocess: (input) => worker.startEmailReprocess(input),
  });
  return worker;
}
