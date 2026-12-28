import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunCostDetails } from "./CostEstimate.js";

const observedAt = "2026-09-27T12:00:00Z";

describe("follow-ups beside run cost", () => {
  it("does not turn missing history into zero", () => {
    const html = renderToStaticMarkup(<RunCostDetails />);
    expect(html).toContain("No model usage recorded");
    expect(html).toContain("Follow-ups before merge");
    expect(html).toContain("Unavailable");
    expect(html).not.toContain("<strong>0</strong>");
  });

  it.each([
    [{ count: 0, status: "complete", observedAt }, "<strong>0</strong> so far"],
    [{ count: 7, status: "partial", observedAt }, "<strong>At least 7</strong> so far"],
    [{ count: 7, status: "complete", observedAt, mergedAt: observedAt }, "<strong>7</strong>"],
  ] as const)("distinguishes accumulating, incomplete, and merged counts", (followUps, expected) => {
    const html = renderToStaticMarkup(<RunCostDetails followUps={{ ...followUps, sessions: [] }} />);
    expect(html).toContain(expected);
    expect(html).toContain('aria-label="About follow-ups before merge"');
    if ("mergedAt" in followUps) expect(html).not.toContain("so far");
  });
});

describe("session usage counts", () => {
  const usage = { requests: 0, inputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10,
    reasoningOutputTokens: 0, fromSequence: 0, throughSequence: 9 };

  it.each([
    [{ ...usage, turns: 3 }, "3 turns"],
    [{ ...usage, turns: 1, requests: 12 }, "1 turn + 12 requests"],
    [{ ...usage, requests: 1 }, "1 request"],
  ])("names T3 turns and protocol 1 requests separately", (sessionUsage, expected) => {
    const html = renderToStaticMarkup(<RunCostDetails cost={{
      estimatedUsd: 1,
      sessions: [{ sessionId: "thread_1", modelId: "claude-opus-5-5", usage: sessionUsage, estimatedUsd: 1 }],
    }} />);
    expect(html).toContain(expected);
  });
});
