import { readFile } from "node:fs/promises";
import { z } from "zod";
import { PR_REVIEW_MANY_LOW_THRESHOLD, PR_REVIEW_READINESS_INSTRUCTIONS, PrReviewReadinessSchema, type PrReviewAssessmentInput, type PrReviewTokenUsage } from "@faultline/contracts";

export async function classifyJevPrReview(input: PrReviewAssessmentInput, options: {
  key?: string; request?: typeof fetch; onAttemptUsage?: (usage: PrReviewTokenUsage | undefined) => void;
} = {}) {
  const key = options.key ?? process.env.JEV_API_KEY
    ?? (process.env.JEV_API_KEY_FILE ? (await readFile(process.env.JEV_API_KEY_FILE, "utf8")).trim() : undefined);
  if (!key) throw new Error("JEV_API_KEY is not configured on the Hub.");
  const questions = {
    high: { type: "noul", instructions: "Is at least one high or critical finding currently open? Exclude resolved, closed, dismissed, and fixed findings." },
    medium: { type: "noul", instructions: "Is at least one medium finding currently open? Exclude resolved, closed, dismissed, and fixed findings." },
    manyLow: { type: "noul", instructions: `Are at least ${PR_REVIEW_MANY_LOW_THRESHOLD} distinct low findings currently open? Exclude resolved, closed, dismissed, and fixed findings.` },
  };
  let failure: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let usage: PrReviewTokenUsage | undefined;
    try {
      const response = await (options.request ?? fetch)("https://api.typesafe.ai/v1/systemone", {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "jev-latest", state: { instructions: PR_REVIEW_READINESS_INSTRUCTIONS, ...input }, questions }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Jev readiness returned HTTP ${response.status}.`);
      const body: unknown = await response.json();
      const tokenUsage = z.object({ usage: z.object({
        input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative(),
      }) }).safeParse(body);
      if (tokenUsage.success) usage = {
        inputTokens: tokenUsage.data.usage.input_tokens, outputTokens: tokenUsage.data.usage.output_tokens,
      };
      const answer = z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) });
      const value = z.object({ model: z.string(), answers: z.object({
        high: answer, medium: answer, manyLow: answer,
      }).strict() }).parse(body);
      const probabilities = { high: value.answers.high.noul, medium: value.answers.medium.noul,
        manyLow: value.answers.manyLow.noul };
      const high = probabilities.high >= 0.5;
      const medium = probabilities.medium >= 0.5;
      const manyLow = probabilities.manyLow >= 0.5;
      const result = PrReviewReadinessSchema.parse({ ready: !(high || medium || manyLow), high, medium, manyLow });
      return { model: value.model, result, probabilities };
    } catch (error) { failure = error; }
    finally { options.onAttemptUsage?.(usage); }
  }
  throw failure;
}
