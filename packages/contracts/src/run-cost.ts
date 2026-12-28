import { z } from "zod";
import type { T3SessionReference } from "./t3.js";
import { mergeT3Usage, T3SessionUsageSchema, type T3SessionUsage } from "./t3-usage.js";

/** Public API list prices in USD per million tokens. */
export interface ModelTokenPrice {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  /** Price multiplier when the session runs in fast mode. */
  fastMultiplier?: number;
}

// Anthropic: platform.claude.com/docs/en/about-claude/pricing (2026-09-27).
// Claude Code writes one-hour cache entries, billed at twice the input price.
// OpenAI: the LiteLLM price table bundled with T3 (2026-09-26). OpenAI does
// not bill cache writes.
export const MODEL_TOKEN_PRICES: Readonly<Record<string, ModelTokenPrice>> = {
  "claude-fable-5-1": { input: 10, cachedInput: 0.25, cacheWrite: 20, output: 50 },
  "claude-fable-5": { input: 10, cachedInput: 1, cacheWrite: 20, output: 50 },
  "claude-opus-5-5": { input: 4, cachedInput: 0.2, cacheWrite: 8, output: 20, fastMultiplier: 2 },
  "claude-opus-5": { input: 5, cachedInput: 0.5, cacheWrite: 10, output: 25, fastMultiplier: 2 },
  "claude-sonnet-5": { input: 2, cachedInput: 0.2, cacheWrite: 4, output: 10 },
  "claude-haiku-4-5": { input: 1, cachedInput: 0.1, cacheWrite: 2, output: 5 },
  "gpt-6-astra": { input: 10, cachedInput: 1, cacheWrite: 0, output: 50 },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, cacheWrite: 0, output: 10 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0, output: 0.5 },
  "gpt-5.6": { input: 4, cachedInput: 0.4, cacheWrite: 0, output: 20 },
  "gpt-5.6-sol": { input: 4, cachedInput: 0.4, cacheWrite: 0, output: 20 },
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, cacheWrite: 0, output: 12 },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, cacheWrite: 0, output: 1.2 },
};

export function modelTokenPrice(modelId: string): ModelTokenPrice | undefined {
  const normalized = modelId.trim().toLowerCase()
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-\d{8}$/, "");
  return MODEL_TOKEN_PRICES[normalized];
}

/** The API list price of a session's tokens, or undefined for an unpriced model. */
export function usageCostUsd(
  modelId: string,
  usage: T3SessionUsage,
  options: { fastMode?: boolean } = {},
): number | undefined {
  const price = modelTokenPrice(modelId);
  if (!price) return undefined;
  const multiplier = options.fastMode ? price.fastMultiplier ?? 1 : 1;
  const uncached = Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens);
  return multiplier * (uncached * price.input
    + usage.cachedInputTokens * price.cachedInput
    + usage.cacheWriteTokens * price.cacheWrite
    + usage.outputTokens * price.output) / 1_000_000;
}

export const RunCostSessionSchema = z.object({
  sessionId: z.string().trim().min(1).max(240),
  modelId: z.string().trim().min(1).max(240),
  fastMode: z.boolean().optional(),
  usage: T3SessionUsageSchema,
  estimatedUsd: z.number().nonnegative().optional(),
}).strict();
export type RunCostSession = z.infer<typeof RunCostSessionSchema>;

/** A run's estimated API cost, kept per T3 session the run has used. */
export const RunCostSchema = z.object({
  estimatedUsd: z.number().nonnegative(),
  unpricedModels: z.array(z.string().max(240)).max(50).optional(),
  sessions: z.array(RunCostSessionSchema).max(50),
}).strict();
export type RunCost = z.infer<typeof RunCostSchema>;

/** Folds the usage reported on T3 sessions into a run's cost. */
export function mergeRunCost(
  existing: RunCost | undefined,
  sessions: readonly Pick<T3SessionReference, "sessionId" | "modelId" | "modelOptions" | "usage">[],
): RunCost | undefined {
  const byId = new Map((existing?.sessions ?? []).map((session) => [session.sessionId, session]));
  let changed = false;
  for (const session of sessions) {
    if (!session.usage) continue;
    const prior = byId.get(session.sessionId);
    const usage = mergeT3Usage(prior?.usage, session.usage)!;
    const fastMode = session.modelOptions?.some((option) => option.id === "fastMode" && option.value === true);
    const estimatedUsd = usageCostUsd(session.modelId, usage, { fastMode });
    byId.set(session.sessionId, {
      sessionId: session.sessionId,
      modelId: session.modelId,
      ...(fastMode ? { fastMode } : {}),
      usage,
      ...(estimatedUsd !== undefined ? { estimatedUsd } : {}),
    });
    changed = true;
  }
  if (!changed) return existing;
  const costed = [...byId.values()].slice(-50);
  const unpricedModels = [...new Set(costed
    .filter((session) => session.estimatedUsd === undefined)
    .map((session) => session.modelId))];
  return {
    estimatedUsd: costed.reduce((total, session) => total + (session.estimatedUsd ?? 0), 0),
    ...(unpricedModels.length ? { unpricedModels } : {}),
    sessions: costed,
  };
}

/** Sums the estimated cost of an incident's runs. */
export function totalRunCostUsd(
  runs: readonly { cost?: Pick<RunCost, "estimatedUsd"> }[],
): number | undefined {
  const costed = runs.filter((run) => run.cost);
  return costed.length
    ? costed.reduce((total, run) => total + run.cost!.estimatedUsd, 0)
    : undefined;
}
