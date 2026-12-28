import type { FastifyBaseLogger } from "fastify";
import { dispatchClaimedOutbox } from "./mobile-push.js";
import type { StateBackend } from "./state-backend.js";

export function createOutboxDispatcher(input: {
  backend: StateBackend;
  sendPush: (event: string, payload: unknown, organizationId: string) => Promise<void>;
  logger: FastifyBaseLogger;
  safeError: (error: unknown, fallback: string) => string;
}): () => Promise<void> {
  let inProgress = false;
  return async () => {
    if (!input.backend.claimOutbox
      || !input.backend.acknowledgeOutbox
      || !input.backend.failOutbox
      || inProgress) return;
    inProgress = true;
    try {
      const startedAt = Date.now();
      for (let batch = 0; batch < 10; batch += 1) {
        const delivered = await dispatchClaimedOutbox({
          claimOutbox: input.backend.claimOutbox.bind(input.backend),
          acknowledgeOutbox: input.backend.acknowledgeOutbox.bind(input.backend),
          failOutbox: input.backend.failOutbox.bind(input.backend),
        }, input.sendPush);
        if (delivered < 100 || Date.now() - startedAt >= 5_000) break;
      }
    } catch (error) {
      input.logger.warn({
        error: input.safeError(error, "Outbox dispatch failed"),
      }, "Transactional outbox dispatch failed");
    } finally {
      inProgress = false;
    }
  };
}
