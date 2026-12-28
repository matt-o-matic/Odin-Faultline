import {
  EngineLimitSnapshotSchema,
  type EngineLimitSnapshot,
  type EngineLimitWindow,
} from "@faultline/contracts";

export type CodexLimitSource = "app-server" | "vendor-endpoint";

const MAX_DEPTH = 8;
const MAX_VISITED_VALUES = 2_000;
const MAX_OBJECT_ENTRIES = 200;
const MAX_WINDOWS = 20;

interface CollectedWindow {
  value: EngineLimitWindow;
  signature: string;
  scope?: string;
}

interface CollectionResult {
  windows: CollectedWindow[];
  malformed: boolean;
}

export function parseLimitSnapshot(
  payload: unknown,
  source: CodexLimitSource,
  collectedAt = new Date().toISOString(),
): EngineLimitSnapshot {
  const result = collect(payload);
  if (result.malformed) {
    return unavailable(
      collectedAt,
      "The provider returned malformed or oversized rate-limit data.",
    );
  }
  const scopedSignatures = new Set(
    result.windows
      .filter((window) => window.scope)
      .map((window) => window.signature),
  );
  const windows = result.windows
    .filter((window) =>
      Boolean(window.scope) || !scopedSignatures.has(window.signature))
    .map((window) => window.value)
    .sort((left, right) =>
      (left.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER)
        - (right.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER)
      || left.label.localeCompare(right.label));
  if (windows.length === 0) {
    return unavailable(
      collectedAt,
      "The provider returned no recognizable rate-limit windows.",
    );
  }
  const parsed = EngineLimitSnapshotSchema.safeParse({
    availability: "available",
    source,
    collectedAt,
    windows,
  });
  return parsed.success
    ? parsed.data
    : unavailable(
        collectedAt,
        "The provider returned malformed or oversized rate-limit data.",
      );
}

export function collectLimitWindows(payload: unknown): EngineLimitWindow[] {
  const result = collect(payload);
  if (result.malformed) return [];
  const scopedSignatures = new Set(
    result.windows
      .filter((window) => window.scope)
      .map((window) => window.signature),
  );
  return result.windows
    .filter((window) =>
      Boolean(window.scope) || !scopedSignatures.has(window.signature))
    .map((window) => window.value)
    .sort((left, right) =>
      (left.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER)
        - (right.windowDurationMinutes ?? Number.MAX_SAFE_INTEGER)
      || left.label.localeCompare(right.label));
}

function collect(payload: unknown): CollectionResult {
  const windows: CollectedWindow[] = [];
  const signatures = new Set<string>();
  const objects = new WeakSet<object>();
  let visited = 0;
  let malformed = false;

  const visit = (
    value: unknown,
    path: string[],
    depth: number,
    inheritedName?: string,
  ): void => {
    visited += 1;
    if (visited > MAX_VISITED_VALUES || depth > MAX_DEPTH) {
      malformed = true;
      return;
    }
    if (!value || typeof value !== "object") return;
    if (objects.has(value)) {
      malformed = true;
      return;
    }
    objects.add(value);
    if (Array.isArray(value)) {
      if (value.length > MAX_OBJECT_ENTRIES) {
        malformed = true;
        return;
      }
      value.forEach((item, index) =>
        visit(item, [...path, String(index)], depth + 1, inheritedName));
      return;
    }

    const record = value as Record<string, unknown>;
    const entries = Object.entries(record);
    if (entries.length > MAX_OBJECT_ENTRIES) {
      malformed = true;
      return;
    }
    const localName = optionalBoundedString(record, "limitName", "limit_name");
    if (localName.malformed) malformed = true;
    const displayName = localName.value ?? inheritedName;
    const candidate = readWindow(record, path, displayName);
    if (candidate.malformed) malformed = true;
    if (candidate.window) {
      const key = `${candidate.window.scope ?? "default"}:${candidate.window.signature}`;
      if (!signatures.has(key)) {
        signatures.add(key);
        windows.push(candidate.window);
        if (windows.length > MAX_WINDOWS) malformed = true;
      }
    }
    for (const [key, child] of entries) {
      visit(child, [...path, key], depth + 1, displayName);
    }
  };

  visit(payload, [], 0);
  return { windows, malformed };
}

function readWindow(
  record: Record<string, unknown>,
  path: string[],
  displayName?: string,
): { window?: CollectedWindow; malformed: boolean } {
  const used = numericField(record, "usedPercent", "used_percent");
  const reset = rawField(
    record,
    "resetsAt",
    "resets_at",
    "resetAt",
    "reset_at",
  );
  if (!used.present && !reset.present) return { malformed: false };
  if (
    (!used.present || !reset.present)
    && !isRecognizedLimitPath(path)
  ) {
    return { malformed: false };
  }
  if (!used.present || !reset.present || used.malformed) {
    return { malformed: true };
  }
  const resetsAt = timestamp(reset.value);
  if (
    used.value === undefined
    || used.value < 0
    || used.value > 100
    || !resetsAt
  ) {
    return { malformed: true };
  }
  const minutes = numericField(
    record,
    "windowDurationMins",
    "window_duration_mins",
  );
  const seconds = numericField(
    record,
    "limit_window_seconds",
    "limitWindowSeconds",
  );
  if (minutes.malformed || seconds.malformed) return { malformed: true };
  const duration = minutes.present
    ? minutes.value
    : seconds.present && seconds.value !== undefined
      ? seconds.value / 60
      : undefined;
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0)) {
    return { malformed: true };
  }
  if (
    duration !== undefined
    && duration > 10 * 366 * 24 * 60
  ) {
    return { malformed: true };
  }
  if (
    path.some((part) =>
      part.length > 120
      || /[\u0000-\u001F\u007F]/.test(part))
  ) {
    return { malformed: true };
  }
  const id = path.filter((part) => !/^\d+$/.test(part)).join(".")
    || "rate-limit";
  const label = windowLabel(path, displayName);
  if (id.length > 120 || label.length > 160) return { malformed: true };
  const signature = `${used.value}:${duration ?? "unknown"}:${resetsAt}`;
  return {
    malformed: false,
    window: {
      signature,
      scope: limitScope(path),
      value: {
        id,
        label,
        usedPercent: used.value,
        ...(duration === undefined
          ? {}
          : { windowDurationMinutes: duration }),
        resetsAt,
      },
    },
  };
}

function isRecognizedLimitPath(path: string[]): boolean {
  const normalized = path.join(".").toLowerCase();
  const leaf = path.at(-1)?.toLowerCase() ?? "";
  return normalized.includes("ratelimit")
    || normalized.includes("rate_limit")
    || leaf === "primary"
    || leaf === "secondary"
    || leaf.includes("window");
}

function limitScope(path: string[]): string | undefined {
  const bucketIndex = path.findIndex((part) =>
    part === "rateLimitsByLimitId"
    || part === "rate_limits_by_limit_id");
  if (bucketIndex >= 0) {
    const bucket = path[bucketIndex + 1];
    if (bucket && !/^\d+$/.test(bucket)) return bucket;
  }
  const root = path.find((part) => !/^\d+$/.test(part));
  if (
    root
    && ![
      "result",
      "rateLimits",
      "rate_limits",
      "rateLimit",
      "rate_limit",
      "primary",
      "secondary",
    ].includes(root)
  ) {
    return root;
  }
  return undefined;
}

function windowLabel(path: string[], displayName?: string): string {
  let meaningful = path.filter((part) =>
    ![
      "result",
      "rateLimits",
      "rate_limits",
      "rateLimit",
      "rate_limit",
      "rateLimitsByLimitId",
      "rate_limits_by_limit_id",
    ].includes(part)
    && !/^\d+$/.test(part));
  if (displayName && meaningful.length > 1) meaningful = meaningful.slice(1);
  const pathLabel = meaningful
    .map((part) =>
      part
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/_/g, " ")
        .replace(/\b\w/g, (value) => value.toUpperCase()))
    .join(" · ");
  return [displayName, pathLabel || (!displayName ? "Rate limit" : undefined)]
    .filter(Boolean)
    .join(" · ");
}

function timestamp(value: unknown): string | undefined {
  let milliseconds: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    const numeric = Number(value);
    if (Number.isSafeInteger(numeric)) {
      milliseconds = numeric < 10_000_000_000 ? numeric * 1_000 : numeric;
    }
  } else if (typeof value === "string") {
    milliseconds = Date.parse(value);
  }
  if (milliseconds === undefined || !Number.isFinite(milliseconds)) {
    return undefined;
  }
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function optionalBoundedString(
  record: Record<string, unknown>,
  ...keys: string[]
): { value?: string; malformed: boolean } {
  const raw = rawField(record, ...keys);
  if (!raw.present || raw.value === null) return { malformed: false };
  if (typeof raw.value !== "string") return { malformed: true };
  const value = raw.value.trim();
  if (!value) return { malformed: false };
  return value.length <= 120 && !/[\u0000-\u001F\u007F]/.test(value)
    ? { value, malformed: false }
    : { malformed: true };
}

function numericField(
  record: Record<string, unknown>,
  ...keys: string[]
): { present: boolean; value?: number; malformed: boolean } {
  const raw = rawField(record, ...keys);
  if (!raw.present) return { present: false, malformed: false };
  const value = typeof raw.value === "number"
    ? raw.value
    : typeof raw.value === "string" && raw.value.trim()
      ? Number(raw.value)
      : Number.NaN;
  return Number.isFinite(value)
    ? { present: true, value, malformed: false }
    : { present: true, malformed: true };
}

function rawField(
  record: Record<string, unknown>,
  ...keys: string[]
): { present: boolean; value?: unknown } {
  for (const key of keys) {
    if (key in record) return { present: true, value: record[key] };
  }
  return { present: false };
}

function unavailable(
  collectedAt: string,
  reason: string,
): EngineLimitSnapshot {
  return EngineLimitSnapshotSchema.parse({
    availability: "unavailable",
    source: "unavailable",
    collectedAt,
    windows: [],
    reason,
  });
}
