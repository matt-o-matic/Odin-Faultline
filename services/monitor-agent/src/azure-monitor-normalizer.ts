import { createHash } from "node:crypto";
import {
  DEFAULT_ORGANIZATION_ID,
  sanitizeObservedError,
  type RepositoryRef,
} from "@faultline/contracts";
import { SafeAzureMonitorError } from "./azure-monitor-client.js";
import type {
  AppInsightsSource,
  AzureQueryResult,
  NormalizedAzureEvent,
} from "./azure-monitor-model.js";

const MAX_ROWS_PER_POLL = 50_000;

const aliases = {
  occurredAt: ["timegenerated", "timestamp", "occurredat", "eventtime"],
  message: [
    "message",
    "outermessage",
    "innermostmessage",
    "exceptionmessage",
    "problemid",
  ],
  service: [
    "service",
    "approlename",
    "cloudrolename",
    "approleinstance",
  ],
  stack: ["stack", "stacktrace", "details", "exceptiondetails"],
  severity: ["severity", "severitylevel", "level"],
  eventId: ["eventid", "itemid", "operationid", "id"],
} as const;

export function normalizeAzureResult(
  definition: AppInsightsSource,
  result: AzureQueryResult,
  resolveRepository: (service: string) => RepositoryRef | undefined,
): NormalizedAzureEvent[] {
  const totalRows = result.tables.reduce(
    (sum, table) => sum + table.rows.length,
    0,
  );
  if (totalRows > MAX_ROWS_PER_POLL) {
    throw new SafeAzureMonitorError(
      "Azure Monitor returned too many rows; narrow the configured query.",
    );
  }
  const events: NormalizedAzureEvent[] = [];
  const duplicateOrdinals = new Map<string, number>();

  for (const table of result.tables) {
    const columns = table.columns.map((column) => normalizeName(column.name));
    const occurredAtIndex = findColumn(columns, aliases.occurredAt);
    const messageIndex = findColumn(columns, aliases.message);
    if (occurredAtIndex === -1 || messageIndex === -1) {
      throw new SafeAzureMonitorError(
        "Azure Monitor query results must include TimeGenerated and Message columns.",
      );
    }
    const serviceIndex = findColumn(columns, aliases.service);
    const stackIndex = findColumn(columns, aliases.stack);
    const severityIndex = findColumn(columns, aliases.severity);
    const eventIdIndex = findColumn(columns, aliases.eventId);

    for (const row of table.rows) {
      if (!Array.isArray(row) || row.length !== table.columns.length) {
        throw new SafeAzureMonitorError(
          "Azure Monitor returned a malformed result row.",
        );
      }
      const occurredAt = timestamp(row[occurredAtIndex]);
      if (!occurredAt) {
        throw new SafeAzureMonitorError(
          "Azure Monitor returned an invalid event timestamp.",
        );
      }
      const message = boundedText(row[messageIndex], 20_000);
      if (!message) continue;
      const service = boundedText(
        serviceIndex === -1 ? undefined : row[serviceIndex],
        120,
      ) || definition.label;
      const stack = boundedText(
        stackIndex === -1 ? undefined : row[stackIndex],
        80_000,
      );
      const eventId = boundedText(
        eventIdIndex === -1 ? undefined : row[eventIdIndex],
        500,
      );
      const baseIdentity = eventIdentity(
        definition.id,
        table.name,
        eventId,
        occurredAt,
        service,
        message,
        stack,
        row,
      );
      const ordinal = duplicateOrdinals.get(baseIdentity) ?? 0;
      duplicateOrdinals.set(baseIdentity, ordinal + 1);
      events.push({
        occurredAtMs: Date.parse(occurredAt),
        identitySeed: `${baseIdentity}\n${ordinal}`,
        error: sanitizeObservedError({
          organizationId: DEFAULT_ORGANIZATION_ID,
          source: "app-insights",
          service,
          environment: definition.environment,
          severity: parseSeverity(
            severityIndex === -1 ? undefined : row[severityIndex],
          ),
          message,
          stack: stack || undefined,
          occurredAt,
          repository: resolveRepository(service),
          attributes: {
            sourceId: definition.id,
            azureTable: boundedText(table.name, 240),
            azureEventId: eventId,
          },
        }),
      });
    }
  }
  return events.sort(
    (left, right) =>
      left.occurredAtMs - right.occurredAtMs
      || left.identitySeed.localeCompare(right.identitySeed),
  );
}

function eventIdentity(
  sourceId: string,
  table: string,
  eventId: string,
  occurredAt: string,
  service: string,
  message: string,
  stack: string,
  row: unknown[],
): string {
  return createHash("sha256")
    .update(sourceId)
    .update("\n")
    .update(table)
    .update("\n")
    .update(eventId || stableValue(row))
    .update("\n")
    .update(occurredAt)
    .update("\n")
    .update(service)
    .update("\n")
    .update(message)
    .update("\n")
    .update(stack)
    .digest("base64url");
}

function parseSeverity(
  value: unknown,
): "warning" | "error" | "critical" {
  const text = boundedText(value, 120).toLowerCase();
  const numeric = Number(text);
  if (/critical|fatal/.test(text) || (Number.isFinite(numeric) && numeric >= 4)) {
    return "critical";
  }
  if (
    /warn/.test(text)
    || (text.length > 0 && Number.isFinite(numeric) && numeric <= 2)
  ) {
    return "warning";
  }
  return "error";
}

function timestamp(value: unknown): string | undefined {
  const candidate = value instanceof Date
    ? value.getTime()
    : Date.parse(boundedText(value, 200));
  return Number.isFinite(candidate)
    ? new Date(candidate).toISOString()
    : undefined;
}

function findColumn(
  columns: string[],
  candidates: readonly string[],
): number {
  for (const name of candidates) {
    const index = columns.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function boundedText(value: unknown, maximum: number): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") {
    text = String(value);
  } else if (value instanceof Date) {
    text = value.toISOString();
  } else if (value && typeof value === "object") {
    text = stableValue(value);
  }
  const trimmed = text.trim();
  return trimmed.length <= maximum
    ? trimmed
    : `${trimmed.slice(0, Math.max(0, maximum - 14))} … [truncated]`;
}

function stableValue(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalized = normalizeValue(value, seen, 0);
  return JSON.stringify(normalized).slice(0, 200_000);
}

function normalizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (
    value === null
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
  ) {
    return value;
  }
  if (value instanceof Date) return value.toISOString();
  if (depth >= 5) return "[depth-limited]";
  if (Array.isArray(value)) {
    return value.slice(0, 1_000).map(
      (item) => normalizeValue(item, seen, depth + 1),
    );
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 1_000)
        .map(([key, item]) => [
          key,
          normalizeValue(item, seen, depth + 1),
        ]),
    );
  }
  return String(value);
}
