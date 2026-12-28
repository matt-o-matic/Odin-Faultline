import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  LocalDeviceStatusProjectionSchema,
  LocalDiagnosticResultSchema,
  type LocalDeviceStatusProjection,
  type LocalDiagnosticResult,
} from "@faultline/contracts";
import { safeDiagnosticDetail } from "./doctor.js";

export type LocalNotificationCategory =
  | "identity"
  | "service"
  | "authentication"
  | "local-decision"
  | "storage"
  | "update"
  | "decommission";

export interface LocalNotificationEvent {
  id: string;
  category: LocalNotificationCategory;
  severity: "warning" | "error";
  title: string;
  body: string;
  observedAt: string;
}

interface LocalNotificationState {
  schemaVersion: 1;
  activeIds: string[];
  history: LocalNotificationEvent[];
}

export class LocalNotificationEvaluator {
  evaluate(
    statusInput: LocalDeviceStatusProjection,
    diagnosticsInput: readonly LocalDiagnosticResult[],
    observedAt = new Date().toISOString(),
  ): LocalNotificationEvent[] {
    const status = LocalDeviceStatusProjectionSchema.parse(statusInput);
    const diagnostics = diagnosticsInput.map((value) =>
      LocalDiagnosticResultSchema.parse(value));
    return [
      ...identityEvents(status, observedAt),
      ...endpointEvents(status, observedAt),
      ...updateEvents(status, observedAt),
      ...diagnosticEvents(diagnostics, observedAt),
    ];
  }
}

export class LocalNotificationRepository {
  readonly path: string;
  private pending: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = resolve(path);
  }

  async update(
    active: readonly LocalNotificationEvent[],
  ): Promise<{
    newEvents: LocalNotificationEvent[];
    history: LocalNotificationEvent[];
  }> {
    return this.serialize(async () => {
      const prior = await this.readState();
      const priorActive = new Set(prior.activeIds);
      const validated = active.map(validateEvent);
      const newEvents = validated.filter((event) => !priorActive.has(event.id));
      const history = [...newEvents, ...prior.history]
        .filter((event, index, values) =>
          values.findIndex((candidate) =>
            candidate.id === event.id
            && candidate.observedAt === event.observedAt) === index)
        .slice(0, 100);
      await this.writeState({
        schemaVersion: 1,
        activeIds: validated.map((event) => event.id),
        history,
      });
      return { newEvents, history };
    });
  }

  async history(): Promise<LocalNotificationEvent[]> {
    return this.serialize(async () => (await this.readState()).history);
  }

  async append(
    input: LocalNotificationEvent,
  ): Promise<LocalNotificationEvent> {
    return this.serialize(async () => {
      const state = await this.readState();
      const event = validateEvent(input);
      await this.writeState({
        ...state,
        history: [event, ...state.history].slice(0, 100),
      });
      return event;
    });
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation, operation);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readState(): Promise<LocalNotificationState> {
    try {
      return validateState(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, activeIds: [], history: [] };
      }
      throw error;
    }
  }

  private async writeState(state: LocalNotificationState): Promise<void> {
    const safe = validateState(state);
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(safe, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporary, this.path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

function identityEvents(
  status: LocalDeviceStatusProjection,
  observedAt: string,
): LocalNotificationEvent[] {
  if (status.enrollmentState !== "identity_mismatch") return [];
  return [event(
    "identity-mismatch",
    "identity",
    "error",
    "Faultline Device identity changed",
    "This Device must be re-enrolled from the Hub before it can accept work.",
    observedAt,
  )];
}

function endpointEvents(
  status: LocalDeviceStatusProjection,
  observedAt: string,
): LocalNotificationEvent[] {
  return status.endpoints.flatMap((endpoint) => {
    const events: LocalNotificationEvent[] = [];
    if (["unhealthy", "degraded"].includes(endpoint.healthState)) {
      events.push(event(
        `service-${endpoint.role}-${endpoint.healthState}`,
        "service",
        endpoint.healthState === "unhealthy" ? "error" : "warning",
        `${sentence(endpoint.role)} service needs attention`,
        `The local ${endpoint.role} endpoint reports ${endpoint.healthState} health.`,
        observedAt,
      ));
    }
    for (const capability of endpoint.capabilitySummary) {
      if (capability.state !== "unavailable") continue;
      if (/(?:checkout|folder|permission|path)/i
        .test(capability.id)) {
        events.push(event(
          `local-decision-${endpoint.role}-${safeId(capability.id)}`,
          "local-decision",
          "warning",
          `${sentence(endpoint.role)} needs a local decision`,
          safeDiagnosticDetail(
            capability.detail
              ?? `${capability.id} requires a local folder or permission decision.`,
          ),
          observedAt,
        ));
      } else if (endpoint.role === "developer"
        || /(?:auth|login|account|credential|provider|engine)/i
          .test(capability.id)) {
        events.push(event(
          `authentication-${endpoint.role}-${safeId(capability.id)}`,
          "authentication",
          "warning",
          `${sentence(endpoint.role)} authentication is unavailable`,
          safeDiagnosticDetail(
            capability.detail
              ?? `${capability.id} requires local account attention.`,
          ),
          observedAt,
        ));
      }
    }
    if (endpoint.lifecycleState === "decommission_pending") {
      events.push(event(
        `decommission-${endpoint.role}-pending`,
        "decommission",
        "warning",
        `${sentence(endpoint.role)} removal is starting`,
        "Faultline is draining or preparing this endpoint for removal.",
        observedAt,
      ));
    } else if (["decommissioned", "revoked"]
      .includes(endpoint.lifecycleState)) {
      events.push(event(
        `decommission-${endpoint.role}-complete`,
        "decommission",
        "warning",
        `${sentence(endpoint.role)} removal completed`,
        "The endpoint was revoked and its local cleanup can complete.",
        observedAt,
      ));
    }
    return events;
  });
}

function updateEvents(
  status: LocalDeviceStatusProjection,
  observedAt: string,
): LocalNotificationEvent[] {
  if (!["failed", "rolled_back"].includes(status.updateState)) return [];
  return [event(
    `update-${safeId(status.updateState)}`,
    "update",
    status.updateState === "failed" ? "error" : "warning",
    status.updateState === "failed"
      ? "Faultline update failed"
      : "Faultline update rolled back",
    status.safeDetail
      ? safeDiagnosticDetail(status.safeDetail)
      : status.updateState === "failed"
        ? "Open the local manager to run diagnostics or repair."
        : "The previous signed Device release was restored.",
    observedAt,
  )];
}

function diagnosticEvents(
  diagnostics: readonly LocalDiagnosticResult[],
  observedAt: string,
): LocalNotificationEvent[] {
  return diagnostics.flatMap((diagnostic) => {
    if (diagnostic.state !== "warning"
      || !diagnostic.id.startsWith("filesystem-")
      || !/low on free space/i.test(diagnostic.summary)) {
      return [];
    }
    return [event(
      `storage-${safeId(diagnostic.id)}`,
      "storage",
      "warning",
      "Faultline storage is running low",
      "Free space is low enough to risk local telemetry or update buffering.",
      observedAt,
    )];
  });
}

function event(
  id: string,
  category: LocalNotificationCategory,
  severity: "warning" | "error",
  title: string,
  body: string,
  observedAt: string,
): LocalNotificationEvent {
  return validateEvent({
    id,
    category,
    severity,
    title,
    body,
    observedAt,
  });
}

function validateState(value: unknown): LocalNotificationState {
  if (!value || typeof value !== "object") {
    throw new Error("Local notification state is invalid.");
  }
  const state = value as Partial<LocalNotificationState>;
  if (state.schemaVersion !== 1
    || !Array.isArray(state.activeIds)
    || state.activeIds.some((id) =>
      typeof id !== "string" || !/^[a-z0-9-]{1,240}$/.test(id))
    || !Array.isArray(state.history)
    || state.history.length > 100) {
    throw new Error("Local notification state is invalid.");
  }
  return {
    schemaVersion: 1,
    activeIds: [...new Set(state.activeIds)],
    history: state.history.map(validateEvent),
  };
}

function validateEvent(value: LocalNotificationEvent): LocalNotificationEvent {
  if (!value
    || !/^[a-z0-9-]{1,240}$/.test(value.id)
    || ![
      "identity",
      "service",
      "authentication",
      "local-decision",
      "storage",
      "update",
      "decommission",
    ].includes(value.category)
    || !["warning", "error"].includes(value.severity)
    || !value.title.trim()
    || value.title.length > 160
    || !value.body.trim()
    || value.body.length > 500
    || Number.isNaN(Date.parse(value.observedAt))) {
    throw new Error("Local notification event is invalid.");
  }
  return {
    ...value,
    title: safeDiagnosticDetail(value.title).slice(0, 160),
    body: safeDiagnosticDetail(value.body).slice(0, 500),
  };
}

function safeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 120);
}

function sentence(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
