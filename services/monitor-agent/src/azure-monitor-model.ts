import type {
  MonitorSourceDefinition,
  ObservedError,
} from "@faultline/contracts";

export type AppInsightsSource = Extract<
  MonitorSourceDefinition,
  { adapterId: "app-insights" }
>;

export interface AzureQueryWindow {
  startTime: Date;
  endTime: Date;
}

export interface AzureQueryColumn {
  name: string;
  type?: string;
}

export interface AzureQueryTable {
  name: string;
  columns: AzureQueryColumn[];
  rows: unknown[][];
}

export interface AzureQueryResult {
  tables: AzureQueryTable[];
}

export type AzureMonitorQuery = (
  definition: AppInsightsSource,
  window: AzureQueryWindow,
  signal?: AbortSignal,
) => Promise<AzureQueryResult>;

export interface AzureSeenEvent {
  key: string;
  occurredAt: string;
  seenAt: string;
}

export interface AzureSourceCursor {
  fingerprint: string;
  watermark?: string;
  events: AzureSeenEvent[];
}

export interface NormalizedAzureEvent {
  error: ObservedError;
  identitySeed: string;
  occurredAtMs: number;
}
