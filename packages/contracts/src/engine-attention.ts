import { z } from "zod";
import type { AgentObservedState, StationPolicy } from "./fabric.js";

export const EngineAttentionSchema = z.object({
  adapterId: z.string().min(1).max(160),
  code: z.enum(["needs-auth", "unavailable", "not-reported"]),
  message: z.string().min(1).max(500),
  observedAt: z.string().datetime({ offset: true }).optional(),
}).strict();
export type EngineAttention = z.infer<typeof EngineAttentionSchema>;

export function configuredEngineAttention(
  settings: StationPolicy["engineSettings"],
  observed: AgentObservedState | undefined,
): EngineAttention | undefined {
  const adapterId = settings.adapterId;
  const label = adapterId === "t3" ? "T3" : adapterId;
  const reports = observed?.engineAccountReports
    ?? (observed?.engineAccounts ? [observed.engineAccounts] : []);
  const report = reports.find((candidate) => candidate.adapterId === adapterId);
  const catalog = observed?.engineRouting?.catalogs.find(
    (candidate) => candidate.adapterId === adapterId,
  );
  const timestamp = report?.observedAt ?? observed?.observedAt;
  const base = { adapterId, ...(timestamp ? { observedAt: timestamp } : {}) };
  if (catalog?.failureKind === "connection") return {
    ...base,
    code: "unavailable",
    message: `${label} could not be reached or its configuration could not be read.`,
  };
  if (!report) return {
    ...base,
    code: "not-reported",
    message: `${label} connection has not been checked.`,
  };
  const accounts = report.accounts.filter((account) =>
    !settings.accountId || account.id === settings.accountId);
  const availableModels = catalog?.models.some((model) => model.available
    && (!settings.accountId || model.accountId === settings.accountId));
  if (catalog?.availability === "available" && !availableModels
    && accounts.some((account) => account.active && account.authenticated)) return {
    ...base,
    code: "unavailable",
    message: `${label} is connected, but its providers have no available models.`,
  };
  if (!accounts.some((account) => account.active && account.authenticated)) {
    return {
      ...base,
      code: "needs-auth",
      message: `${label} authorization is required. Investigations cannot use this engine.`,
    };
  }
  if (!catalog || catalog.availability !== "available"
    || !availableModels) {
    return {
      ...base,
      code: "unavailable",
      message: `${label} is authenticated, but its models are unavailable.`,
    };
  }
  return undefined;
}
