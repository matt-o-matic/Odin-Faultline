import { describe, expect, it, vi } from "vitest";
import type { TriageTask } from "@faultline/contracts";
import {
  CodexClassifier,
  selectModel,
  selectTierModel,
} from "./codex-classifier.js";
import type { CodexModelCapability } from "./engine-account.js";

const models: CodexModelCapability[] = [
  { id: "frontier", description: "Latest frontier model", reasoningEfforts: ["low", "high"], inputModalities: ["text", "image"], hidden: false },
  { id: "balanced-luna", description: "Fast and affordable agentic model", reasoningEfforts: ["low", "medium", "max"], inputModalities: ["text", "image"], hidden: false },
  { id: "small-mini", description: "Small, fast, and cost-efficient model", reasoningEfforts: ["low"], inputModalities: ["text", "image"], hidden: false },
  { id: "codex-spark", description: "High-speed low-cost model", reasoningEfforts: ["low"], inputModalities: ["text"], hidden: false },
];

describe("classifier model selection", () => {
  it("retries malformed JSON and additional readiness fields before returning a valid assessment", async () => {
    const outputs = ["not JSON", JSON.stringify({ ready: true, high: false, medium: false, manyLow: false, invented: "extra" }),
      JSON.stringify({ ready: true, high: false, medium: false, manyLow: false })];
    const request = vi.fn(async () => new Response([
      `data: ${JSON.stringify({ type: "response.output_text.done", text: outputs.shift() })}`,
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":20,"input_tokens_details":{"cached_tokens":10},"output_tokens_details":{"reasoning_tokens":5}}}}',
    ].join("\n")));
    const classifier = new CodexClassifier({ request, refreshAuthentication: async () => undefined,
      readLocalAuth: async () => ({ accessToken: "local-test-token" }) });
    const onAttemptUsage = vi.fn();
    expect(await classifier.classifyPrReview({ latestReview: "Low-only review", openThreads: [] }, onAttemptUsage))
      .toEqual({ ready: true, high: false, medium: false, manyLow: false });
    expect(request).toHaveBeenCalledTimes(3);
    expect(onAttemptUsage.mock.calls).toEqual(Array.from({ length: 3 }, () => [{
      inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, reasoningOutputTokens: 5,
    }]));
  });

  it("reports missing usage on exhausted request failures without inventing zero tokens", async () => {
    const classifier = new CodexClassifier({ request: async () => new Response("unavailable", { status: 503 }),
      refreshAuthentication: async () => undefined, readLocalAuth: async () => ({ accessToken: "local-test-token" }) });
    const onAttemptUsage = vi.fn();
    await expect(classifier.classifyPrReview({ latestReview: "Low-only", openThreads: [] }, onAttemptUsage)).rejects.toThrow();
    expect(onAttemptUsage.mock.calls).toEqual([[undefined], [undefined], [undefined]]);
  });

  it("selects a max-capable Luna model for both tiers and never falls back to a frontier model", () => {
    expect(selectModel(models, "nano")).toBe("balanced-luna");
    expect(selectModel(models, "mini")).toBe("balanced-luna");
    expect(selectModel(models.slice(0, 1), "nano")).toBeUndefined();
  });

  it("honors an exact broker-configured model tier", () => {
    expect(selectTierModel(models, "frontier", "mini")).toBe("frontier");
    expect(selectTierModel(models, "unknown-tier", "mini")).toBeUndefined();
  });

  it("uses only the official endpoint and broker-selected models with bounded credential-redacted telemetry", async () => {
    const outputs = [
      {
        classification: "crash-like",
        confidence: 0.92,
        rationale: "The process exited abnormally.",
      },
      {
        severity: "critical",
        recovery: "unhandled",
        userImpact: "high",
        confidence: 0.87,
        rationale: "The request failed before a response.",
      },
    ];
    const request = vi.fn(async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      expect(String(input)).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer local-secret-token");
      return responseStream(outputs.shift());
    });
    const refreshAuthentication = vi.fn(async () => undefined);
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({
        accessToken: "local-secret-token",
        accountId: "account-1",
      }),
      refreshAuthentication,
      request,
    });

    const result = await classifier.classify(triageTask(true));

    expect(result).toMatchObject({
      nano: { classification: "crash-like", resolvedModel: "balanced-luna" },
      mini: { severity: "critical", resolvedModel: "balanced-luna" },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(refreshAuthentication).toHaveBeenCalledTimes(1);
    const payloads = request.mock.calls.map((call) =>
      JSON.parse(String(call[1]?.body)) as {
        model: string;
        reasoning: { effort: string };
        tools: unknown[];
        input: Array<{ content: Array<{ text: string }> }>;
      });
    expect(payloads.map((payload) => payload.model)).toEqual([
      "balanced-luna",
      "balanced-luna",
    ]);
    expect(payloads.every((payload) => payload.reasoning.effort === "max"))
      .toBe(true);
    expect(payloads.every((payload) => payload.tools.length === 0)).toBe(true);
    const prompts = payloads.map((payload) => payload.input[0]!.content[0]!.text);
    expect(prompts.join("\n")).not.toContain("super-secret");
    expect(prompts.join("\n")).toContain("[redacted]");
  });

  it("rejects malformed or schema-expanding output instead of recording a benign result", async () => {
    const classifier = classifierFor([
      {
        classification: "non-fatal",
        confidence: 0.8,
        rationale: "Handled.",
        unexpected: "vendor drift",
      },
    ]);

    await expect(classifier.classify(triageTask(false))).rejects.toThrow();
  });

  it("retries one unauthorized request only after asking Codex to refresh its login", async () => {
    const refreshAuthentication = vi.fn(async () => undefined);
    let calls = 0;
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({
        accessToken: calls === 0 ? "expired-token" : "refreshed-token",
        accountId: "account-1",
      }),
      refreshAuthentication,
      request: async () => {
        calls += 1;
        return calls === 1
          ? new Response("", { status: 401 })
          : responseStream({
              classification: "non-fatal",
              confidence: 0.9,
              rationale: "Handled.",
            });
      },
    });

    await expect(classifier.classify(triageTask(false))).resolves.toMatchObject({
      nano: { classification: "non-fatal" },
    });
    expect(refreshAuthentication).toHaveBeenCalledTimes(2);
    expect(calls).toBe(2);
  });

  it("surfaces only a bounded credential-redacted vendor failure reason", async () => {
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({ accessToken: "local-token" }),
      refreshAuthentication: async () => undefined,
      request: async () => Response.json({
        error: {
          message: "Rate limited; password=vendor-secret",
          internal_request: "must-not-surface",
        },
      }, { status: 429 }),
    });

    await expect(classifier.classify(triageTask(false))).rejects.toThrow(
      "Codex classifier endpoint returned HTTP 429: Rate limited; password=[redacted]",
    );
  });

  it("rejects an oversized vendor stream before parsing it", async () => {
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({ accessToken: "local-token" }),
      refreshAuthentication: async () => undefined,
      request: async () => new Response("x".repeat(1024 * 1024 + 1)),
    });

    await expect(classifier.classify(triageTask(false))).rejects.toThrow(
      /bounded output limit/i,
    );
  });
  it("classifies duplicates on the routed model and effort with a candidate-bound schema", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({ accessToken: "local-token" }),
      refreshAuthentication: async () => undefined,
      request: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return responseStream({
          verdict: "likely-duplicate",
          candidateIncidentId: "inc_prior",
          causalEvidence: "Same null dereference in checkout.submit.",
          materialDifferences: null,
          rationale: "Identical failing frame and operation.",
          canonicalTitle: "Checkout submit dereferences a null cart",
        });
      },
    });

    const result = await classifier.classifyDuplicate(
      duplicateTask(),
      undefined,
      {
        selectionId: "route_duplicate-classification-test",
        selectedAt: "2026-07-24T00:00:00.000Z",
        taskKind: "duplicate-classification",
        adapterId: "codex",
        accountId: "account-1",
        modelId: "codex-luna",
        reasoningEffort: "xhigh",
        requirement: {
          taskKind: "duplicate-classification",
          requiredInputModalities: ["text"],
          requiredTools: [],
          requiredPlugins: [],
          minimumComplexity: "lightweight",
          adapterId: "codex",
          reason: "test",
        },
        advertised: {
          inputModalities: ["text"],
          tools: [],
          plugins: [],
          maximumComplexity: "lightweight",
          automaticTaskKinds: ["duplicate-classification"],
        },
        reason: "test",
      },
    );

    expect(result).toMatchObject({
      verdict: "likely-duplicate",
      candidateIncidentId: "inc_prior",
      modelId: "codex-luna",
      failOpen: false,
    });
    expect(result.materialDifferences).toBeUndefined();
    const payload = requests[0]!;
    expect(payload.model).toBe("codex-luna");
    expect((payload.reasoning as { effort: string }).effort).toBe("xhigh");
    const format = (payload.text as {
      format: { schema: { properties: { candidateIncidentId: { anyOf: Array<{ enum?: string[] }> } } } };
    }).format;
    expect(format.schema.properties.candidateIncidentId.anyOf[0]?.enum)
      .toEqual(["inc_prior"]);
    const prompt = (payload.input as Array<{ content: Array<{ text: string }> }>)[0]!.content[0]!.text;
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("<candidate-incidents-json>");
    expect(prompt).not.toContain("super-secret");
  });

  it("rejects a likely-duplicate verdict that cites no causal evidence", async () => {
    const classifier = new CodexClassifier({
      listModels: async () => models,
      readLocalAuth: async () => ({ accessToken: "local-token" }),
      refreshAuthentication: async () => undefined,
      request: async () => responseStream({
        verdict: "likely-duplicate",
        candidateIncidentId: "inc_prior",
        causalEvidence: null,
        materialDifferences: null,
        rationale: "No causal evidence given.",
        canonicalTitle: null,
      }),
    });

    await expect(classifier.classifyDuplicate(duplicateTask()))
      .rejects.toThrow(/causal evidence/);
  });
});

function duplicateTask(): TriageTask {
  return {
    ...triageTask(false),
    duplicateCandidates: [{
      incidentId: "inc_prior",
      fingerprint: "fp_prior",
      title: "Checkout request failed",
      occurrences: 3,
      lastSeenAt: "2026-07-23T00:00:00.000Z",
      error: {
        organizationId: "org_default",
        source: "flat-file",
        service: "checkout",
        environment: "production",
        severity: "error",
        message: "password=super-secret request failed",
        occurredAt: "2026-07-23T00:00:00.000Z",
        repository: { slug: "example/checkout" },
        attributes: {},
      },
    }],
  };
}

function classifierFor(outputs: unknown[]): CodexClassifier {
  return new CodexClassifier({
    listModels: async () => models,
    readLocalAuth: async () => ({ accessToken: "local-token" }),
    refreshAuthentication: async () => undefined,
    request: async () => responseStream(outputs.shift()),
  });
}

function responseStream(output: unknown): Response {
  const text = JSON.stringify(output);
  return new Response([
    `data: ${JSON.stringify({ type: "response.output_text.done", text })}`,
    `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        usage: {
          input_tokens: 31,
          output_tokens: 9,
        },
      },
    })}`,
    "data: [DONE]",
  ].join("\n"));
}

function triageTask(includeMini: boolean): TriageTask {
  return {
    id: "tri_classifier-test",
    organizationId: "org_default",
    incidentId: "inc_classifier-test",
    state: "claimed",
    error: {
      organizationId: "org_default",
      source: "flat-file",
      service: "checkout",
      environment: "production",
      severity: "error",
      message: "password=super-secret request failed",
      stack: "Error: request failed",
      occurredAt: "2026-07-24T00:00:00.000Z",
      repository: { slug: "example/checkout" },
      attributes: {
        authorization: "Bearer super-secret",
      },
    },
    includeMini,
    createdAt: "2026-07-24T00:00:00.000Z",
    updatedAt: "2026-07-24T00:00:00.000Z",
    claimedBy: "dev_classifier",
    leasedAt: "2026-07-24T00:00:00.000Z",
    leaseExpiresAt: "2026-07-24T00:05:00.000Z",
    attempts: 1,
  };
}
