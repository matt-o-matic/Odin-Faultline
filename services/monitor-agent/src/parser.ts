import { DEFAULT_ORGANIZATION_ID, type ObservedError, type RepositoryRef } from "@faultline/contracts";

interface ParseContext {
  source: "pm2" | "flat-file";
  service: string;
  environment: string;
  repository?: RepositoryRef;
  occurredAt?: string;
}

const errorPattern = /\b(error|exception|fatal|unhandled|rejection|failed)\b/i;
const negatedSummaryPattern = /\b(?:0|no)\s+(?:errors?|exceptions?|failures?|failed\s+checks?)\b/gi;

export function parseLogLine(line: string, context: ParseContext): ObservedError | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;

  const parsedJson = parseJson(trimmed);
  if (parsedJson) {
    const level = stringValue(parsedJson.level) ?? stringValue(parsedJson.severity) ?? "";
    const nestedError = objectValue(parsedJson.err) ?? objectValue(parsedJson.error);
    const message =
      stringValue(parsedJson.message) ??
      stringValue(parsedJson.msg) ??
      stringValue(nestedError?.message) ??
      stringValue(parsedJson.exception);
    const stack = stringValue(parsedJson.stack) ?? stringValue(nestedError?.stack);

    if (!message || (!errorPattern.test(level) && !containsPositiveError(message) && !stack)) return undefined;
    return buildError(message, stack, level, context, parsedJson);
  }

  if (!containsPositiveError(trimmed)) return undefined;
  return buildError(trimmed, undefined, "error", context, {});
}

function containsPositiveError(value: string): boolean {
  return errorPattern.test(value.replace(negatedSummaryPattern, ""));
}

function buildError(
  message: string,
  stack: string | undefined,
  level: string,
  context: ParseContext,
  raw: Record<string, unknown>,
): ObservedError {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    source: context.source,
    service: context.service,
    environment: context.environment,
    severity: /critical|fatal/i.test(level) ? "critical" : /warn/i.test(level) ? "warning" : "error",
    message,
    stack,
    occurredAt: context.occurredAt ?? new Date().toISOString(),
    repository: context.repository,
    attributes: {
      logger: stringValue(raw.logger) ?? "",
      processId: stringValue(raw.pid) ?? "",
    },
  };
}

function parseJson(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return objectValue(parsed);
  } catch {
    return undefined;
  }
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}
