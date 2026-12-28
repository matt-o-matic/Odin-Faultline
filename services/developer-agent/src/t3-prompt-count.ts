import type { SessionPromptCount } from "@faultline/contracts";
import type { T3ThreadProjection } from "./t3-client.js";

export function t3PromptCount(
  projection: Pick<T3ThreadProjection, "messages">,
  observedAt: string,
  mergedAt?: string,
): SessionPromptCount {
  const base = { observedAt, ...(mergedAt ? { mergedAt } : {}) };
  if (!Array.isArray(projection.messages)) return { ...base, status: "unavailable" };
  const ids = new Set<string>();
  let count = 0;
  let partial = false;
  for (const message of projection.messages) {
    // T3's own wake-up messages (task results, notifications, restart
    // continuations) are not prompts anyone submitted.
    if (message.role !== "user" || message.notification !== undefined
      || message.delegatedCompletion !== undefined
      || (typeof message.createdBy === "string" && message.createdBy !== "user")) continue;
    // IDs identify submissions: repeated text and null run IDs are legitimate separate prompts.
    if (!message.id) { partial = true; continue; }
    if (ids.has(message.id)) continue;
    ids.add(message.id);
    if (mergedAt) {
      const createdAt = Date.parse(message.createdAt ?? "");
      if (!Number.isFinite(createdAt)) { partial = true; continue; }
      if (createdAt > Date.parse(mergedAt)) continue;
    }
    count += 1;
  }
  return { ...base, count, status: partial ? "partial" : "complete" };
}
