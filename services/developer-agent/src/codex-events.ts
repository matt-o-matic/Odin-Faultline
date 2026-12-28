import {
  EngineConsumptionSchema,
  redactCredentials,
  type EngineConsumption,
} from "@faultline/contracts";

export interface CodexEventObservation {
  raw: unknown;
  type: string;
  threadId?: string;
  finalResponse?: string;
  consumption?: EngineConsumption;
  failure?: string;
}

export function observeCodexEvent(value: unknown): CodexEventObservation {
  const event = requiredRecord(value, "Codex stream event");
  const type = requiredString(event.type, "Codex event type", 120);
  if (type === "thread.started") {
    return {
      raw: value,
      type,
      threadId: requiredString(
        event.thread_id,
        "Codex thread identity",
        240,
      ),
    };
  }
  if (type === "turn.completed") {
    const usage = requiredRecord(event.usage, "Codex turn usage");
    return {
      raw: value,
      type,
      consumption: EngineConsumptionSchema.parse({
        inputTokens: tokenCount(usage.input_tokens, "input"),
        cachedInputTokens: tokenCount(
          usage.cached_input_tokens,
          "cached input",
        ),
        outputTokens: tokenCount(usage.output_tokens, "output"),
        reasoningOutputTokens: tokenCount(
          usage.reasoning_output_tokens,
          "reasoning output",
        ),
      }),
    };
  }
  if (type === "turn.failed") {
    const error = requiredRecord(event.error, "Codex turn failure");
    return {
      raw: value,
      type,
      failure: safeFailure(
        requiredString(error.message, "Codex turn failure", 20_000),
      ),
    };
  }
  if (type === "error") {
    return {
      raw: value,
      type,
      failure: safeFailure(
        requiredString(event.message, "Codex stream failure", 20_000),
      ),
    };
  }
  if (
    type === "item.started"
    || type === "item.updated"
    || type === "item.completed"
  ) {
    const item = requiredRecord(event.item, "Codex stream item");
    const itemType = requiredString(item.type, "Codex item type", 120);
    const finalResponse = type === "item.completed"
      && itemType === "agent_message"
      ? safeAgentResponse(
          requiredString(item.text, "Codex agent response", 500_000),
        )
      : undefined;
    return { raw: value, type, finalResponse };
  }
  return { raw: value, type };
}

export function serializeCodexEvent(value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error("Codex stream event was not JSON-serializable.");
  }
  if (serialized === undefined) {
    throw new Error("Codex stream event was not JSON-serializable.");
  }
  return redactCredentials(serialized);
}

function tokenCount(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`Codex returned an invalid ${label} token count.`);
  }
  return Number(value);
}

function requiredRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} was malformed.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(
  value: unknown,
  label: string,
  maximum: number,
): string {
  if (typeof value !== "string") {
    throw new Error(`${label} was malformed.`);
  }
  const text = value.trim();
  if (
    !text
    || text.length > maximum
    || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)
  ) {
    throw new Error(`${label} was empty, oversized, or malformed.`);
  }
  return text;
}

function safeFailure(value: string): string {
  return redactCredentials(value).slice(0, 2_000);
}

function safeAgentResponse(value: string): string {
  return redactCredentials(value);
}
