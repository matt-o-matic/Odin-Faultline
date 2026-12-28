import { EngineLimitWindowSchema, type EngineLimitSnapshot } from "@faultline/contracts";
import { z } from "zod";

// T3 publishes this snapshot on each server.getConfig provider entry.
// https://github.com/pingdotgg/t3code/blob/6c583620ff7ad3235b135af7107c0543467eecfa/packages/contracts/src/providerUsageLimits.ts
const usageLimitsSchema = z.object({
  checkedAt: z.string().datetime({ offset: true }),
  windows: z.array(z.unknown()),
  unavailable: z.object({
    reason: z.enum(["unsupported", "probeFailed"]),
  }).optional(),
});

const usageWindowSchema = EngineLimitWindowSchema.omit({ windowDurationMinutes: true }).extend({
  windowDurationMins: z.number().int().nonnegative().optional(),
});

export function t3UsageLimits(value: unknown, observedAt: string): EngineLimitSnapshot {
  const unknown = (reason: string): EngineLimitSnapshot => ({
    availability: "unknown", source: "unknown", collectedAt: observedAt, windows: [], reason,
  });
  if (value === undefined) {
    return unknown("This T3 provider has not reported usage limits.");
  }
  const parsed = usageLimitsSchema.safeParse(value);
  if (!parsed.success) {
    return unknown("T3 returned an unreadable usage-limit snapshot.");
  }
  const limits = parsed.data;
  if (limits.unavailable) {
    return {
      availability: "unavailable",
      source: "unavailable",
      collectedAt: limits.checkedAt,
      windows: [],
      reason: limits.unavailable.reason === "unsupported"
        ? "This T3 provider account does not support usage-limit reporting."
        : "T3 could not fetch this provider's usage limits. Refresh to check again.",
    };
  }
  const windows = limits.windows.flatMap((value) => {
    const parsed = usageWindowSchema.safeParse(value);
    if (!parsed.success) return [];
    const { windowDurationMins, ...window } = parsed.data;
    return [{
      ...window,
      ...(windowDurationMins ? { windowDurationMinutes: windowDurationMins } : {}),
    }];
  }).slice(0, 20);
  if (!windows.length) {
    return {
      availability: "unknown", source: "unknown", collectedAt: limits.checkedAt, windows: [],
      reason: limits.windows.length
        ? "T3 returned no readable usage windows."
        : "T3 has not reported any usage windows for this account.",
    };
  }
  return {
    availability: "available", source: "t3", collectedAt: limits.checkedAt, windows,
  };
}
