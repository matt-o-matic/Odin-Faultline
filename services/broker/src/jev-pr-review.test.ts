import { expect, it, vi } from "vitest";
import { classifyJevPrReview } from "./jev-pr-review.js";

const input = { latestReview: "Open: one low. Resolved since last review: one high.", openThreads: [] };
const response = { model: "jev-1.13.0", usage: { input_tokens: 1000, output_tokens: 40 }, answers: {
  high: { type: "noul", noul: 0.01 }, medium: { type: "noul", noul: 0.02 }, manyLow: { type: "noul", noul: 0.04 },
} };

it("uses the same review input and four-field result for Jev", async () => {
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(response));
  expect(await classifyJevPrReview(input, { key: "test-key", request })).toEqual({
    model: "jev-1.13.0", result: { ready: true, high: false, medium: false, manyLow: false },
    probabilities: { high: 0.01, medium: 0.02, manyLow: 0.04 },
  });
  const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
  expect(body.state).toMatchObject(input);
  expect(Object.keys(body.questions)).toEqual(["high", "medium", "manyLow"]);
});

it("flags eight or more low findings without a count choice", async () => {
  const request = vi.fn(async () => Response.json({ ...response,
    answers: { ...response.answers, manyLow: { type: "noul", noul: 0.93 } } }));
  expect((await classifyJevPrReview(input, { key: "test-key", request })).result)
    .toEqual({ ready: false, high: false, medium: false, manyLow: true });
});

it("retries malformed or extra-field Jev answers", async () => {
  const responses = [new Response("not JSON"), Response.json({ ...response, answers: { ...response.answers, extra: {} } }), Response.json(response)];
  const request = vi.fn(async () => responses.shift()!);
  const onAttemptUsage = vi.fn();
  expect((await classifyJevPrReview(input, { key: "test-key", request, onAttemptUsage })).result).toEqual({ ready: true, high: false, medium: false, manyLow: false });
  expect(request).toHaveBeenCalledTimes(3);
  expect(onAttemptUsage.mock.calls).toEqual([[undefined], [{ inputTokens: 1000, outputTokens: 40 }], [{ inputTokens: 1000, outputTokens: 40 }]]);
});

it("bounds retries and does not expose provider response bodies or credentials on HTTP failure", async () => {
  const request = vi.fn(async () => new Response("private provider body", { status: 503 }));
  const onAttemptUsage = vi.fn();
  await expect(classifyJevPrReview(input, { key: "test-key", request, onAttemptUsage })).rejects.toThrow("Jev readiness returned HTTP 503.");
  expect(request).toHaveBeenCalledTimes(3);
  expect(onAttemptUsage.mock.calls).toEqual([[undefined], [undefined], [undefined]]);
});
