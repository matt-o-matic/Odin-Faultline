import { z } from "zod";

const TokenCountSchema = z.number().int().nonnegative();

/**
 * Model tokens a T3 session spent. Input includes cache reads and writes.
 * T3 orchestration protocol 2 reports exact totals per provider turn
 * (`turns`). Sessions that ran on protocol 1 were summed per model request
 * (`requests`), where Claude's cache reads and writes were estimated
 * (`cacheEstimated`). Events after `fromSequence` through `throughSequence`
 * are counted.
 */
export const T3SessionUsageSchema = z.object({
  requests: TokenCountSchema,
  turns: TokenCountSchema.optional(),
  inputTokens: TokenCountSchema,
  cachedInputTokens: TokenCountSchema,
  cacheWriteTokens: TokenCountSchema,
  outputTokens: TokenCountSchema,
  reasoningOutputTokens: TokenCountSchema,
  cacheEstimated: z.boolean().optional(),
  fromSequence: TokenCountSchema,
  throughSequence: TokenCountSchema,
  lastTurnId: z.string().trim().min(1).max(240).optional(),
  lastInputTokens: TokenCountSchema.optional(),
  lastOutputTokens: TokenCountSchema.optional(),
  lastAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type T3SessionUsage = z.infer<typeof T3SessionUsageSchema>;

export interface T3UsageActivity {
  sequence: number;
  turnId?: string;
  createdAt?: string;
  payload: Record<string, unknown>;
}

// Claude caches the prompt prefix for an hour. A request after a longer
// pause rewrites the whole prompt to the cache.
const CLAUDE_CACHE_TTL_MS = 60 * 60 * 1000;

export function emptyT3Usage(fromSequence = 0): T3SessionUsage {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    fromSequence,
    throughSequence: fromSequence,
  };
}

/**
 * Adds one protocol 1 per-request usage activity, as exported from a
 * station's T3 database for backfill. Already-counted sequences are ignored.
 */
export function accumulateT3Usage(
  current: T3SessionUsage | undefined,
  activity: T3UsageActivity,
): T3SessionUsage {
  const usage = current ?? emptyT3Usage();
  if (activity.sequence <= usage.throughSequence) return usage;
  const counted = { ...usage, throughSequence: activity.sequence };
  const payload = activity.payload;
  // Codex adds per-request `last*` fields with an exact cached-input count.
  const codex = count(payload.lastInputTokens) !== undefined;
  const input = count(codex ? payload.lastInputTokens : payload.inputTokens);
  const output = count(codex ? payload.lastOutputTokens : payload.outputTokens);
  // Task-progress and compaction snapshots carry no per-request counts.
  if (input === undefined && output === undefined) return counted;
  const inputTokens = input ?? 0;
  const outputTokens = output ?? 0;
  // Claude repeats the turn's last request when the turn ends.
  if (!codex && usage.lastTurnId === activity.turnId
    && usage.lastInputTokens === inputTokens && usage.lastOutputTokens === outputTokens) {
    return counted;
  }
  let cached: number;
  if (codex) {
    cached = Math.min(inputTokens, count(payload.lastCachedInputTokens) ?? 0);
  } else {
    // Each request reads the previous prompt from cache and writes the rest.
    const elapsed = usage.lastAt && activity.createdAt
      ? Date.parse(activity.createdAt) - Date.parse(usage.lastAt)
      : 0;
    cached = usage.lastInputTokens !== undefined && elapsed <= CLAUDE_CACHE_TTL_MS
      ? Math.min(usage.lastInputTokens, inputTokens)
      : 0;
  }
  return {
    ...counted,
    requests: usage.requests + 1,
    inputTokens: usage.inputTokens + inputTokens,
    cachedInputTokens: usage.cachedInputTokens + cached,
    cacheWriteTokens: usage.cacheWriteTokens + (codex ? 0 : inputTokens - cached),
    outputTokens: usage.outputTokens + outputTokens,
    reasoningOutputTokens: usage.reasoningOutputTokens
      + (codex ? count(payload.lastReasoningOutputTokens) ?? 0 : 0),
    ...(!codex || usage.cacheEstimated ? { cacheEstimated: true } : {}),
    ...(activity.turnId ? { lastTurnId: activity.turnId } : {}),
    lastInputTokens: inputTokens,
    lastOutputTokens: outputTokens,
    ...(activity.createdAt ? { lastAt: activity.createdAt } : {}),
  };
}

/** Token totals T3 reports for one finished provider turn. */
export interface T3TurnUsage {
  providerTurnId: string;
  completedAt?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/**
 * Session usage from T3's per-turn totals. `baseline` is the usage already
 * recorded for the session; turns that finished after its `lastAt` are added
 * to it, so a report always covers the whole session and replaces the last.
 */
export function t3TurnSessionUsage(
  baseline: T3SessionUsage,
  turns: readonly T3TurnUsage[],
  throughSequence: number,
): T3SessionUsage {
  const watermark = baseline.lastAt ? Date.parse(baseline.lastAt) : Number.NEGATIVE_INFINITY;
  const counted = turns
    .filter((turn) => {
      const completed = turn.completedAt ? Date.parse(turn.completedAt) : Number.NaN;
      return !Number.isFinite(watermark) || (Number.isFinite(completed) && completed > watermark);
    })
    .sort((left, right) => (left.completedAt ?? "").localeCompare(right.completedAt ?? ""));
  let usage: T3SessionUsage = {
    ...baseline,
    throughSequence: Math.max(baseline.throughSequence, throughSequence),
  };
  for (const turn of counted) {
    const input = count(turn.inputTokens) ?? 0;
    usage = {
      ...usage,
      turns: (usage.turns ?? 0) + 1,
      inputTokens: usage.inputTokens + input,
      cachedInputTokens: usage.cachedInputTokens + Math.min(input, count(turn.cachedInputTokens) ?? 0),
      cacheWriteTokens: usage.cacheWriteTokens + (count(turn.cacheCreationTokens) ?? 0),
      outputTokens: usage.outputTokens + (count(turn.outputTokens) ?? 0),
      reasoningOutputTokens: usage.reasoningOutputTokens + (count(turn.reasoningTokens) ?? 0),
      lastTurnId: turn.providerTurnId,
      ...(turn.completedAt ? { lastAt: turn.completedAt } : {}),
    };
  }
  return usage;
}

/**
 * Combines two reports for one session. A report that spans the other
 * replaces it; a report that starts where the other ended is added to it.
 */
export function mergeT3Usage(
  existing: T3SessionUsage | undefined,
  incoming: T3SessionUsage | undefined,
): T3SessionUsage | undefined {
  if (!existing || !incoming) return incoming ?? existing;
  if (incoming.fromSequence <= existing.fromSequence
    && incoming.throughSequence >= existing.throughSequence) return incoming;
  if (existing.fromSequence <= incoming.fromSequence
    && existing.throughSequence >= incoming.throughSequence) return existing;
  const [earlier, later] = existing.fromSequence <= incoming.fromSequence
    ? [existing, incoming]
    : [incoming, existing];
  if (later.fromSequence < earlier.throughSequence) {
    // Overlapping partial reports cannot be combined exactly; keep the one
    // that counted more tokens.
    const counted = (usage: T3SessionUsage) => usage.inputTokens + usage.outputTokens;
    return counted(later) > counted(earlier) ? later : earlier;
  }
  return {
    ...later,
    requests: earlier.requests + later.requests,
    ...(earlier.turns !== undefined || later.turns !== undefined
      ? { turns: (earlier.turns ?? 0) + (later.turns ?? 0) }
      : {}),
    inputTokens: earlier.inputTokens + later.inputTokens,
    cachedInputTokens: earlier.cachedInputTokens + later.cachedInputTokens,
    cacheWriteTokens: earlier.cacheWriteTokens + later.cacheWriteTokens,
    outputTokens: earlier.outputTokens + later.outputTokens,
    reasoningOutputTokens: earlier.reasoningOutputTokens + later.reasoningOutputTokens,
    ...(earlier.cacheEstimated || later.cacheEstimated ? { cacheEstimated: true } : {}),
    fromSequence: earlier.fromSequence,
  };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}
