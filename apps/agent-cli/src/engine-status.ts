import { readFile } from "node:fs/promises";
import { safeDiagnosticDetail } from "@faultline/local-manager";
import type { LocalEngineStatus } from "./application.js";

export async function sampleDeveloperEngines(
  healthUrl: string,
  internalTokenPath: string,
  fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<LocalEngineStatus[]> {
  try {
    const token = (await readFile(internalTokenPath, "utf8")).trim();
    if (!token) throw new Error("The developer endpoint internal token is empty.");
    const response = await fetcher(healthUrl, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      throw new Error(`Developer endpoint health returned HTTP ${response.status}.`);
    }
    const health = await response.json() as Record<string, unknown>;
    return [
      engineEntry("t3", "T3 Code", health.t3),
      engineEntry("codex", "Native Codex", health.codex),
    ].filter((entry): entry is LocalEngineStatus => entry !== undefined);
  } catch (error) {
    return [{
      id: "engines",
      label: "Engines",
      state: "unknown",
      detail: safeDiagnosticDetail(
        `Engine status is unavailable because the developer endpoint could not be sampled: ${
          error instanceof Error ? error.message : "unknown failure."
        }`,
      ).slice(0, 500),
    }];
  }
}

function engineEntry(
  id: string,
  label: string,
  value: unknown,
): LocalEngineStatus | undefined {
  if (!value || typeof value !== "object") return undefined;
  const health = value as Record<string, unknown>;
  const connected = health.authenticated === true;
  const detail = typeof health.detail === "string" && health.detail.trim()
    ? safeDiagnosticDetail(health.detail).slice(0, 500)
    : connected
      ? "Connected."
      : "The engine did not report a failure detail.";
  return {
    id,
    label,
    state: connected ? "connected" : "attention",
    detail,
  };
}
