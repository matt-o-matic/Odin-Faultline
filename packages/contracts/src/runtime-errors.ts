import type {
  EventSignatureScope,
  EventSignatureSuppression,
  Incident,
  ObservedError,
} from "./fabric.js";

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function truncateUtf8Bytes(value: string, maximumBytes: number): string {
  if (maximumBytes <= 0) return "";
  if (utf8ByteLength(value) <= maximumBytes) return value;
  let bytes = 0;
  const result: string[] = [];
  for (const character of value) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maximumBytes) break;
    result.push(character);
    bytes += characterBytes;
  }
  return result.join("");
}

const volatileTokens = [
  /\b\d{4}-\d{2}-\d{2}[T ][\d:.+-]+Z?\b/gi,
  /\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi,
  /\b0x[0-9a-f]+\b/gi,
  /:\d+:\d+\)?$/gm,
  /\b(?:request|trace|span|correlation)[-_ ]?id[=: ]+[\w-]+/gi,
];

const eventSignatureVolatileTokens = [
  /["'](?:x[-_ ]?)?(?:request|trace|span|correlation|invocation|activity)[-_ ]?id["']\s*:\s*["']?[a-z0-9][\w.-]*["']?\s*,?/gi,
  /\b(?:x[-_ ]?)?(?:request|trace|span|correlation|invocation|activity)[-_ ]?id\b["']?\s*(?:=|:)\s*["']?[a-z0-9][\w.-]*["']?/gi,
];

const structuredStackVolatileFields = new Set([
  "id",
  "outerId",
  "severityLevel",
]);

export function normalizeErrorText(value: string): string {
  let normalized = value.toLowerCase().replace(/\\/g, "/");
  for (const token of volatileTokens) normalized = normalized.replace(token, " ");
  return normalized.replace(/\s+/g, " ").trim();
}

function normalizeEventSignatureText(value: string): string {
  let normalized = normalizeErrorText(value);
  for (const token of eventSignatureVolatileTokens) {
    normalized = normalized.replace(token, " ");
  }
  return normalized
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\{\s+"/g, '{"')
    .replace(/,\s*}/g, "}");
}

function normalizeStackText(value: string): string {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isStructuredExceptionStack(parsed)) return normalizeErrorText(value);
    return JSON.stringify(canonicalizeStructuredStack(parsed));
  } catch {
    return normalizeErrorText(value);
  }
}

function isStructuredExceptionStack(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value)
    && value.length > 0
    && value.every((entry) =>
      typeof entry === "object"
      && entry !== null
      && typeof (entry as Record<string, unknown>).type === "string"
      && typeof (entry as Record<string, unknown>).message === "string"
      && Array.isArray((entry as Record<string, unknown>).parsedStack));
}

function canonicalizeStructuredStack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeStructuredStack);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .filter((key) => !structuredStackVolatileFields.has(key))
        .sort()
        .map((key) => [key, canonicalizeStructuredStack(record[key])]),
    );
  }
  return typeof value === "string" ? normalizeErrorText(value) : value;
}

/** Mandatory credential hygiene for centrally retained and operator-facing text. */
export function redactCredentials(value: string): string {
  return value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 [redacted]")
    .replace(/((?:access|refresh|id|session|subscription)[_-]?token|authorization|api[_-]?key|client[_-]?secret|client[_-]?credential|secret|credential|password|passwd|cookie)(\s*[=:]\s*|\"\s*:\s*\")([^\s,;\"}]+)/gi, "$1$2[redacted]")
    .replace(/\b(?:gh[opusr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g, "[redacted-token]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted-jwt]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@");
}

export function safeErrorMessage(
  error: unknown,
  fallback = "Operation failed.",
): string {
  const value = error instanceof Error
    ? error.message
    : typeof error === "string"
      ? error
      : fallback;
  return redactCredentials(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2_000) || fallback;
}

export function sanitizeObservedError(error: ObservedError): ObservedError {
  return {
    ...error,
    message: redactCredentials(error.message),
    stack: error.stack ? redactCredentials(error.stack) : undefined,
    attributes: Object.fromEntries(Object.entries(error.attributes).map(([key, value]) => [key, redactCredentials(value)])),
  };
}

function hash32(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function fingerprintError(error: ObservedError): string {
  const stackHead = error.stack?.split("\n").slice(0, 6).join("\n") ?? "";
  const signature = [
    error.organizationId,
    error.service,
    error.environment,
    error.repository?.slug ?? "unmapped",
    normalizeErrorText(error.message),
    normalizeStackText(stackHead),
  ].join("|");
  return `${hash32(signature, 2_166_136_261)}${hash32(signature, 3_332_666_497)}`;
}

export function eventSignatureScope(error: ObservedError): EventSignatureScope {
  const normalizedMessage = normalizeEventSignatureText(error.message)
    || "[dynamic-only message]";
  const normalizedStack = normalizeEventSignatureText(normalizeStackText(
    error.stack?.split("\n").slice(0, 6).join("\n") ?? "",
  )).slice(0, 20_000);
  const scope = {
    source: error.source,
    service: error.service,
    environment: error.environment,
    severity: error.severity,
    ...(error.repository?.slug
      ? { repositorySlug: error.repository.slug }
      : {}),
    normalizedMessage,
    ...(normalizedStack ? { normalizedStack } : {}),
  };
  const value = [
    error.organizationId,
    scope.source,
    scope.service,
    scope.environment,
    scope.severity,
    scope.repositorySlug ?? "unmapped",
    scope.normalizedMessage,
    scope.normalizedStack ?? "",
  ].join("|");
  return {
    signature: `${hash32(value, 2_166_136_261)}${hash32(value, 3_332_666_497)}`,
    ...scope,
  };
}

export function eventSignatureScopesEqual(
  left: EventSignatureScope,
  right: EventSignatureScope,
): boolean {
  return left.signature === right.signature
    && left.source === right.source
    && left.service === right.service
    && left.environment === right.environment
    && left.severity === right.severity
    && left.repositorySlug === right.repositorySlug
    && left.normalizedMessage === right.normalizedMessage
    && left.normalizedStack === right.normalizedStack;
}

export function eventSignatureSuppressionState(
  suppression: EventSignatureSuppression,
  at = new Date(),
): "active" | "expired" | "revoked" {
  if (suppression.revokedAt) return "revoked";
  if (suppression.expiresAt && Date.parse(suppression.expiresAt) <= at.getTime()) {
    return "expired";
  }
  return "active";
}

export function activeEventSignatureSuppression(
  incident: Pick<Incident, "suppressions">,
  signature?: string,
  at = new Date(),
): EventSignatureSuppression | undefined {
  return incident.suppressions
    ?.findLast((suppression) =>
      (!signature || suppression.signature.signature === signature)
      && eventSignatureSuppressionState(suppression, at) === "active");
}

export function incidentTitle(error: ObservedError): string {
  const firstLine = error.message.split("\n")[0]?.trim() || "Unknown application error";
  return firstLine.length > 110 ? `${firstLine.slice(0, 107)}…` : firstLine;
}
