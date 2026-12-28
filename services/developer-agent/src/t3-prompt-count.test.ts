import { describe, expect, it } from "vitest";
import { t3PromptCount } from "./t3-prompt-count.js";

const now = "2026-09-27T20:00:00.000Z";
const before = "2026-09-27T18:00:00.000Z";
const mergedAt = "2026-09-27T19:00:00.000Z";
describe("canonical T3 prompt counts", () => {
  it("counts all submitted user prompts including takeover, review and verification, not tool/assistant activity", () => {
    const messages = ["initial", "human-takeover", "review-fix", "verification-fix"].map((id) =>
      ({ id, role: "user", text: "continue", runId: null, createdAt: before }));
    const count = t3PromptCount({ messages: [
      ...messages, messages[0]!, { id: "tool", role: "tool" }, { id: "assistant", role: "assistant" },
    ] }, now);
    expect(count).toEqual({ count: 4, status: "complete", observedAt: now });
  });
  it("does not count T3's own wake-up messages as prompts", () => {
    expect(t3PromptCount({ messages: [
      { id: "faultline", role: "user", createdBy: "user", createdAt: before },
      { id: "task-result", role: "user", createdBy: "system", delegatedCompletion: { parentRunId: "run" }, createdAt: before },
      { id: "notification", role: "user", createdBy: "agent", notification: { kind: "background" }, createdAt: before },
      { id: "restart", role: "user", createdBy: "system", createdAt: before },
    ] }, now)).toMatchObject({ count: 1, status: "complete" });
  });
  it("filters postmerge prompts by submission time even when first observed after merge", () => {
    expect(t3PromptCount({ messages: [
      { id: "initial", role: "user", createdAt: before },
      { id: "follow-up", role: "user", createdAt: mergedAt },
      { id: "postmerge", role: "user", createdAt: now },
    ] }, now, mergedAt)).toEqual({ count: 2, status: "complete", observedAt: now, mergedAt });
  });
  it("distinguishes absent history from a genuinely empty thread and marks malformed history partial", () => {
    expect(t3PromptCount({} as never, now)).toEqual({ status: "unavailable", observedAt: now });
    expect(t3PromptCount({ messages: [] }, now)).toMatchObject({ count: 0, status: "complete" });
    expect(t3PromptCount({ messages: [
      { role: "user", createdAt: before } as never, { id: "missing-time", role: "user" },
      { id: "known", role: "user", createdAt: before },
    ] }, now, mergedAt)).toMatchObject({ count: 1, status: "partial" });
  });
});
