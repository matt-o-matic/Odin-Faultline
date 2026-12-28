import type {
  EmailAccountConfig,
  EmailReprocessFailure,
} from "@faultline/contracts";
import type { EmailAccountProcessOptions } from "./email-review-service.js";

export function recordReprocessFailure(
  options: EmailAccountProcessOptions | undefined,
  accountId: EmailAccountConfig["id"],
  reason: string,
): void {
  if (!options?.counters) return;
  options.counters.failed += 1;
  if (!options.failures || options.failures.length >= 100) return;
  const failure: EmailReprocessFailure = {
    accountId,
    stage: "processing",
    reason: reason.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 500)
      || "Mailbox processing failed.",
  };
  options.failures.push(failure);
}

export function boundedWorkerFailure(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : "";
  return message.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 500)
    || "Mailbox processing failed.";
}
