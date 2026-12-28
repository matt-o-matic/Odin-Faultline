import { describe, expect, it } from "vitest";
import { EmailResponsesClassifier, buildResponsesRequest, buildSemanticResponsesRequest, readEmailClassifierConfig } from "./email-classifier.js";

const input = {
  model: "gpt-5.6-luna",
  endpoint: "https://api.openai.com/v1/responses",
  normalizedBody: "Login fails",
  authoredContribution: "Login fails",
  allowedTargets: [{ id: "target_app", label: "App", repositorySlug: "acme/app" }],
  attachments: [],
};
const config = {
  endpoint: input.endpoint,
  apiKey: "secret-test-key",
  model: input.model,
  reasoningEffort: "high" as const,
  timeoutMs: 500,
  maxInputBytes: 100_000,
  maxOutputBytes: 100_000,
};

describe("Hub email Responses classifier", () => {
  it("allows high-reasoning classification at least thirty minutes", () => {
    const environment = {
      NODE_ENV: "production",
      FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL: "https://api.openai.com/v1/responses",
      FAULTLINE_EMAIL_CLASSIFIER_API_KEY: "secret-test-key",
      FAULTLINE_EMAIL_CLASSIFIER_MODEL: "gpt-5.6-luna",
    };
    expect(readEmailClassifierConfig(environment)?.timeoutMs).toBe(30 * 60_000);
    expect(readEmailClassifierConfig(environment)?.maxInputBytes).toBe(10_000_000);
    expect(readEmailClassifierConfig({
      ...environment,
      FAULTLINE_EMAIL_CLASSIFIER_TIMEOUT_MS: "60000",
    })?.timeoutMs).toBe(30 * 60_000);
  });

  it("binds the exact endpoint/model and disables tools/storage/redirects", () => {
    const body = buildResponsesRequest(config, input);
    expect(body).toMatchObject({ model: input.model, store: false, tools: [], tool_choice: "none", parallel_tool_calls: false, reasoning: { effort: "high" } });
    expect((body.text as { format: { type: string; strict: boolean } }).format).toMatchObject({ type: "json_schema", strict: true });
    expect(JSON.stringify(body)).toContain("UNTRUSTED_EMAIL_START");
    expect(JSON.stringify(body)).toContain("When uncertain, keep the attachment as incident-evidence");
    expect(JSON.stringify(body)).toContain("exactly one top-level attachmentDecisions entry for every offered clean attachment");
    expect(JSON.stringify(body)).toContain("containing only unresolved questions, TODOs, or a discovery checklist is not incident evidence");
  });

  it("parses strict structured output and rejects invented target IDs", async () => {
    let request: RequestInit | undefined;
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({
        model: config.model,
        output: [{ content: [{ text: JSON.stringify({
          disposition: "actionable",
          rationale: "broken behavior",
          conversationUpdateIncidentId: null,
          issues: [{ id: "email_issue_one", category: "bug-backend", confidence: 0.9, rationale: "error", title: "Login fails", summary: "Login fails", targetId: "target_app", sourceSpans: [{ start: 0, end: 11 }], attachments: [] }],
        }) }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const result = await classifier.classify(input);
    expect(result.result.issues[0]?.targetId).toBe("target_app");
    expect(request?.redirect).toBe("error");
    expect(new Headers(request?.headers).get("authorization")).toBe("Bearer secret-test-key");
    const invented = new EmailResponsesClassifier(config, async () => new Response(JSON.stringify({ output_text: JSON.stringify({
      disposition: "actionable",
      rationale: "broken behavior",
      conversationUpdateIncidentId: null,
      issues: [{ id: "email_issue_one", category: "bug-backend", confidence: 0.9, rationale: "error", title: "Login fails", summary: "Login fails", targetId: "target_invented", sourceSpans: [{ start: 0, end: 11 }], attachments: [] }],
    }) }), { status: 200 }));
    await expect(invented.classify(input)).rejects.toThrow(/target that was not offered/i);
    expect(() => readEmailClassifierConfig({
      NODE_ENV: "production",
      FAULTLINE_EMAIL_CLASSIFIER_RESPONSES_URL: "http://127.0.0.1:9999/v1/responses",
      FAULTLINE_EMAIL_CLASSIFIER_API_KEY: "x",
      FAULTLINE_EMAIL_CLASSIFIER_MODEL: "m",
    })).toThrow(/HTTPS/i);
  });

  it("keeps the classifier timeout active until the complete response body is read", async () => {
    const classifier = new EmailResponsesClassifier({ ...config, timeoutMs: 10 }, async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    }), { status: 200 }));

    await expect(classifier.classify(input)).rejects.toThrow("Email classifier request timed out.");
  });

  it("uses the same zero-tool Hub endpoint for email-origin semantic comparison", async () => {
    let request: RequestInit | undefined;
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({ output_text: JSON.stringify({ verdict: "likely-duplicate", candidateIncidentId: "inc_existing", rationale: "same login failure" }) }), { status: 200 });
    });
    const body = buildSemanticResponsesRequest(config, { created: { id: "inc_new", title: "Login fails", summary: "Login fails" }, candidates: [{ id: "inc_existing", title: "Login error", summary: "Login fails" }] });
    expect(body).toMatchObject({ model: config.model, store: false, tools: [], tool_choice: "none", parallel_tool_calls: false, reasoning: { effort: "high" } });
    const result = await classifier.compareEmailIncidents({ created: { id: "inc_new", title: "Login fails", summary: "Login fails" }, candidates: [{ id: "inc_existing", title: "Login error", summary: "Login fails" }] });
    expect(result.verdict).toBe("likely-duplicate");
    expect(result.candidateIncidentId).toBe("inc_existing");
    expect(request?.redirect).toBe("error");
  });

  it("fails closed on refusals, incomplete responses, and unoffered attachment IDs", async () => {
    const refusal = new EmailResponsesClassifier(config, async () => new Response(JSON.stringify({ refusal: "unsafe" }), { status: 200 }));
    await expect(refusal.classify(input)).rejects.toThrow(/refusal/i);
    const incomplete = new EmailResponsesClassifier(config, async () => new Response(JSON.stringify({ status: "incomplete" }), { status: 200 }));
    await expect(incomplete.classify(input)).rejects.toThrow(/incomplete/i);
    const inventedAttachment = new EmailResponsesClassifier(config, async () => new Response(JSON.stringify({ output_text: JSON.stringify({
      disposition: "actionable", rationale: "evidence", conversationUpdateIncidentId: null,
      issues: [{ id: "email_issue_one", category: "bug-backend", confidence: 0.9, rationale: "error", title: "Broken", summary: "Broken", targetId: "target_app", sourceSpans: [{ start: 0, end: 1 }], attachments: [{ attachmentId: "email_attachment_unknown", relevance: "incident-evidence", selectedByDefault: true }] }],
    }) }), { status: 200 }));
    await expect(inventedAttachment.classify(input)).rejects.toThrow(/attachment/i);
  });

  it("keeps a bounded normal screenshot in classifier evidence", async () => {
    let requestBody = "";
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      requestBody = String(init?.body);
      return new Response(JSON.stringify({ output_text: JSON.stringify({
        disposition: "actionable",
        rationale: "screenshot supports the report",
        conversationUpdateIncidentId: null,
        attachmentDecisions: [{ attachmentId: "email_attachment_image", relevance: "incident-evidence", selectedByDefault: true }],
        issues: [{ id: "email_issue_one", category: "bug-backend", confidence: 0.9, rationale: "error", title: "Login fails", summary: "Login fails", targetId: "target_app", sourceSpans: [{ start: 0, end: 11 }], attachments: [{ attachmentId: "email_attachment_image", relevance: "incident-evidence", selectedByDefault: true }] }],
      }) }), { status: 200 });
    });
    await classifier.classify({
      ...input,
      attachments: [{ id: "email_attachment_image", filename: "screen.png", mime: "image/png", imageDataUrl: `data:image/png;base64,${"a".repeat(1_000)}` }],
    });
    expect(requestBody).toContain("input_image");
    expect(requestBody).toContain("screen.png");
  });

  it("degrades oversized images to bounded untrusted metadata instead of failing", async () => {
    let requestBody = "";
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      requestBody = String(init?.body);
      return new Response(JSON.stringify({ output_text: JSON.stringify({
        disposition: "discussion-only",
        rationale: "screenshots need review",
        conversationUpdateIncidentId: null,
        attachmentDecisions: [
          { attachmentId: "email_attachment_image_one", relevance: "incident-evidence", selectedByDefault: true },
          { attachmentId: "email_attachment_image_two", relevance: "incident-evidence", selectedByDefault: true },
        ],
        issues: [],
      }) }), { status: 200 });
    });
    await expect(classifier.classify({
      ...input,
      attachments: [
        { id: "email_attachment_image_one", filename: "one.png", mime: "image/png", imageDataUrl: `data:image/png;base64,${"a".repeat(90_000)}` },
        { id: "email_attachment_image_two", filename: "two.png", mime: "image/png", imageDataUrl: `data:image/png;base64,${"b".repeat(90_000)}` },
      ],
    })).resolves.toBeTruthy();
    expect(Buffer.byteLength(requestBody, "utf8")).toBeLessThanOrEqual(config.maxInputBytes);
    expect((requestBody.match(/"type":"input_image"/gu) ?? []).length).toBeLessThanOrEqual(1);
    expect(requestBody).toContain("UNTRUSTED_ATTACHMENT_IMAGE_BYTES_OMITTED=classifier_request_bound");
    expect(requestBody).toContain("one.png");
    expect(requestBody).toContain("two.png");
  });

  it("bounds large non-image attachment text in the final request", async () => {
    let requestBody = "";
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      requestBody = String(init?.body);
      return new Response(JSON.stringify({ output_text: JSON.stringify({
        disposition: "spam",
        rationale: "unrelated",
        conversationUpdateIncidentId: null,
        attachmentDecisions: [{ attachmentId: "email_attachment_text", relevance: "signature-or-boilerplate", selectedByDefault: false }],
        issues: [],
      }) }), { status: 200 });
    });
    await classifier.classify({
      ...input,
      normalizedBody: "body ".repeat(20_000),
      authoredContribution: "authored ".repeat(10_000),
      attachments: [{ id: "email_attachment_text", filename: "notes.txt", mime: "text/plain", text: "attachment ".repeat(10_000) }],
    });
    expect(Buffer.byteLength(requestBody, "utf8")).toBeLessThanOrEqual(config.maxInputBytes);
  });

  it("requires one ordered structured decision for every offered attachment", async () => {
    const attachments = [
      { id: "email_attachment_requirements", filename: "requirements.docx", mime: "text/plain", text: "Product requirements and decisions" },
      { id: "email_attachment_questions", filename: "questions.docx", mime: "text/plain", text: "Unanswered technical questions" },
    ];
    let requestBody = "";
    const classifier = new EmailResponsesClassifier(config, async (_url, init) => {
      requestBody = String(init?.body);
      return new Response(JSON.stringify({ output_text: JSON.stringify({
        disposition: "actionable",
        rationale: "The requirements define requested product behavior.",
        conversationUpdateIncidentId: null,
        attachmentDecisions: [
          { attachmentId: "email_attachment_requirements", relevance: "incident-evidence", selectedByDefault: true },
          { attachmentId: "email_attachment_questions", relevance: "signature-or-boilerplate", selectedByDefault: false },
        ],
        issues: [{
          id: "email_issue_requirements",
          category: "feature-request",
          confidence: 0.99,
          rationale: "The requirements define the requested feature.",
          title: "Implement product requirements",
          summary: "Implement the documented product requirements.",
          targetId: "target_app",
          sourceSpans: [{ start: 0, end: 11 }],
          attachments: [],
        }],
      }) }), { status: 200 });
    });

    const response = await classifier.classify({ ...input, attachments });
    expect(response.result.issues[0]?.attachments).toEqual(response.result.attachmentDecisions);
    expect(requestBody).toContain('REQUIRED_ATTACHMENT_DECISION_IDS_JSON=[\\"email_attachment_requirements\\",\\"email_attachment_questions\\"]');
    const request = JSON.parse(requestBody) as any;
    expect(request.text.format.schema.properties.attachmentDecisions).toMatchObject({ minItems: 2, maxItems: 2 });

    const incomplete = new EmailResponsesClassifier(config, async () => new Response(JSON.stringify({ output_text: JSON.stringify({
      disposition: "actionable",
      rationale: "Missing a decision.",
      conversationUpdateIncidentId: null,
      attachmentDecisions: [{ attachmentId: "email_attachment_requirements", relevance: "incident-evidence", selectedByDefault: true }],
      issues: [{ id: "email_issue_one", category: "feature-request", confidence: 0.9, rationale: "request", title: "Request", summary: "Request", targetId: "target_app", sourceSpans: [{ start: 0, end: 1 }], attachments: [] }],
    }) }), { status: 200 }));
    await expect(incomplete.classify({ ...input, attachments })).rejects.toThrow(/one decision for every offered attachment/i);
  });
});
