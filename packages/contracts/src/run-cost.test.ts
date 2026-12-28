import { describe, expect, it } from "vitest";
import { MODEL_TOKEN_PRICES, mergeRunCost, modelTokenPrice, totalRunCostUsd, usageCostUsd } from "./run-cost.js";
import { accumulateT3Usage, emptyT3Usage, mergeT3Usage, t3TurnSessionUsage, type T3SessionUsage } from "./t3-usage.js";

function claude(sequence: number, inputTokens: number, outputTokens: number, createdAt: string, turnId = "turn_1") {
  return { sequence, turnId, createdAt, payload: { usedTokens: inputTokens + outputTokens, inputTokens, outputTokens } };
}

describe("T3 session usage", () => {
  it("adds T3's exact per-turn totals finished after the recorded usage", () => {
    const turn = (id: string, completedAt: string, inputTokens: number) => ({
      providerTurnId: id, completedAt, inputTokens, cachedInputTokens: inputTokens - 100,
      cacheCreationTokens: 60, outputTokens: 50, reasoningTokens: 5,
    });
    const first = t3TurnSessionUsage(emptyT3Usage(0), [
      turn("turn_b", "2026-10-03T10:05:00.000Z", 2_000),
      turn("turn_a", "2026-10-03T10:00:00.000Z", 1_000),
    ], 40);
    expect(first).toMatchObject({
      requests: 0, turns: 2, inputTokens: 3_000, cachedInputTokens: 2_800, cacheWriteTokens: 120,
      outputTokens: 100, reasoningOutputTokens: 10, fromSequence: 0, throughSequence: 40,
      lastTurnId: "turn_b", lastAt: "2026-10-03T10:05:00.000Z",
    });
    expect(first.cacheEstimated).toBeUndefined();
    // A later report from the same baseline covers the session and replaces the first.
    const again = t3TurnSessionUsage(emptyT3Usage(0), [
      turn("turn_a", "2026-10-03T10:00:00.000Z", 1_000),
      turn("turn_b", "2026-10-03T10:05:00.000Z", 2_000),
      turn("turn_c", "2026-10-03T10:09:00.000Z", 500),
    ], 55);
    expect(mergeT3Usage(first, again)).toBe(again);
    // A protocol 1 session keeps its estimated requests and gains only newer turns.
    const legacy = { ...emptyT3Usage(10), requests: 7, inputTokens: 9_000, cacheEstimated: true,
      throughSequence: 300, lastAt: "2026-10-03T10:01:00.000Z" };
    expect(t3TurnSessionUsage(legacy, [
      turn("turn_a", "2026-10-03T10:00:00.000Z", 1_000),
      turn("turn_b", "2026-10-03T10:05:00.000Z", 2_000),
    ], 360_000)).toMatchObject({
      requests: 7, turns: 1, inputTokens: 11_000, cacheEstimated: true, fromSequence: 10, throughSequence: 360_000,
    });
  });

  it("estimates Claude cache reads from the previous prompt and skips the repeated end-of-turn report", () => {
    let usage: T3SessionUsage | undefined;
    for (const activity of [
      claude(1, 30_000, 500, "2026-09-27T04:00:00.000Z"),
      claude(2, 32_000, 400, "2026-09-27T04:00:05.000Z"),
      claude(3, 32_000, 400, "2026-09-27T04:00:06.000Z"),
      { sequence: 4, payload: { usedTokens: 40_000, toolUses: 3, durationMs: 100 } },
      claude(5, 35_000, 300, "2026-09-27T06:00:00.000Z", "turn_2"),
    ]) usage = accumulateT3Usage(usage, activity);
    expect(usage).toMatchObject({
      requests: 3,
      inputTokens: 97_000,
      cachedInputTokens: 30_000,
      cacheWriteTokens: 67_000,
      outputTokens: 1_200,
      cacheEstimated: true,
      fromSequence: 0,
      throughSequence: 5,
    });
    expect(accumulateT3Usage(usage, claude(5, 99_000, 1, "2026-09-27T06:00:01.000Z"))).toBe(usage);
  });

  it("counts Codex requests with their exact cached input", () => {
    const usage = accumulateT3Usage(emptyT3Usage(10), {
      sequence: 11,
      payload: { inputTokens: 34_107, lastInputTokens: 34_107, lastCachedInputTokens: 25_088, lastOutputTokens: 140, lastReasoningOutputTokens: 22 },
    });
    expect(usage).toMatchObject({ requests: 1, inputTokens: 34_107, cachedInputTokens: 25_088, cacheWriteTokens: 0, outputTokens: 140, reasoningOutputTokens: 22, fromSequence: 10 });
    expect(usage.cacheEstimated).toBeUndefined();
  });

  it("keeps the overlapping protocol 2 report that counted more tokens", () => {
    const watcher = { ...emptyT3Usage(40), turns: 1, inputTokens: 100, outputTokens: 10, throughSequence: 60 };
    const engine = { ...emptyT3Usage(50), turns: 3, inputTokens: 900, outputTokens: 50, throughSequence: 90 };
    expect(mergeT3Usage(watcher, engine)).toBe(engine);
    expect(mergeT3Usage(engine, watcher)).toBe(engine);
  });

  it("replaces a covered report and adds a report that continues it", () => {
    const early = { ...emptyT3Usage(0), requests: 2, inputTokens: 100, throughSequence: 50 };
    const later = { ...emptyT3Usage(50), requests: 1, inputTokens: 40, throughSequence: 70 };
    const whole = { ...emptyT3Usage(0), requests: 3, inputTokens: 140, throughSequence: 70 };
    expect(mergeT3Usage(early, whole)).toBe(whole);
    expect(mergeT3Usage(whole, early)).toBe(whole);
    expect(mergeT3Usage(early, later)).toMatchObject({ requests: 3, inputTokens: 140, fromSequence: 0, throughSequence: 70 });
  });
});

describe("run cost", () => {
  it("prices models by list price, ignoring provider suffixes", () => {
    expect(modelTokenPrice("claude-opus-5-5[1m]")).toBe(MODEL_TOKEN_PRICES["claude-opus-5-5"]);
    expect(modelTokenPrice("claude-haiku-4-5-20251001")).toBe(MODEL_TOKEN_PRICES["claude-haiku-4-5"]);
    expect(modelTokenPrice("mystery-model")).toBeUndefined();
    const usage = { ...emptyT3Usage(), requests: 2, inputTokens: 3_000_000, cachedInputTokens: 2_000_000, cacheWriteTokens: 500_000, outputTokens: 100_000 };
    // 0.5M uncached × $4 + 2M cached × $0.20 + 0.5M written × $8 + 0.1M out × $20
    expect(usageCostUsd("claude-opus-5-5", usage)).toBeCloseTo(8.4);
    expect(usageCostUsd("claude-opus-5-5", usage, { fastMode: true })).toBeCloseTo(16.8);
  });

  it("keeps one entry per session and reports unpriced models", () => {
    const usage = { ...emptyT3Usage(), requests: 1, inputTokens: 1_000_000, outputTokens: 1_000_000, throughSequence: 9 };
    const first = mergeRunCost(undefined, [{ sessionId: "thread_a", modelId: "gpt-6-sol", usage }]);
    expect(first?.estimatedUsd).toBeCloseTo(12);
    const second = mergeRunCost(first, [
      { sessionId: "thread_a", modelId: "gpt-6-sol", usage: { ...usage, outputTokens: 2_000_000, throughSequence: 12 } },
      { sessionId: "thread_b", modelId: "mystery-model", usage },
    ]);
    expect(second?.sessions.map((session) => session.sessionId)).toEqual(["thread_a", "thread_b"]);
    expect(second?.estimatedUsd).toBeCloseTo(22);
    expect(second?.unpricedModels).toEqual(["mystery-model"]);
    expect(mergeRunCost(second, [{ sessionId: "thread_c", modelId: "gpt-6-sol" }])).toBe(second);
    expect(totalRunCostUsd([{ cost: { estimatedUsd: 1.5 } }, {}, { cost: { estimatedUsd: 2 } }])).toBeCloseTo(3.5);
    expect(totalRunCostUsd([{}])).toBeUndefined();
  });
});
