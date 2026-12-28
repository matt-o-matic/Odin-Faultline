import {
  ClientSecretCredential,
  DefaultAzureCredential,
  type TokenCredential,
} from "@azure/identity";
import {
  LogsQueryClient,
  LogsQueryResultStatus,
  type LogsQueryClientOptions,
} from "@azure/monitor-query-logs";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { redactCredentials } from "@faultline/contracts";
import type {
  AzureMonitorQuery,
} from "./azure-monitor-model.js";

export const DEFAULT_APP_INSIGHTS_QUERY = `
AppExceptions
| project TimeGenerated,
          EventId=tostring(OperationId),
          Service=tostring(AppRoleName),
          Message=coalesce(
            tostring(OuterMessage),
            tostring(InnermostMessage),
            tostring(ProblemId)
          ),
          Stack=tostring(Details),
          Severity=tostring(SeverityLevel)
| order by TimeGenerated asc
`.trim();

interface AzureQueryFactoryOptions {
  credentialResolver?: (
    reference?: string,
  ) => Promise<TokenCredential>;
  clientOptions?: LogsQueryClientOptions;
}

export class SafeAzureMonitorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeAzureMonitorError";
  }
}

export function createAzureMonitorQuery(
  options: AzureQueryFactoryOptions = {},
): AzureMonitorQuery {
  const credentialResolver = options.credentialResolver ?? resolveCredential;
  const clients = new Map<string, Promise<LogsQueryClient>>();
  return async (definition, window, signal) => {
    const credentialKey = definition.credentialReference ?? "default";
    let pendingClient = clients.get(credentialKey);
    if (!pendingClient) {
      pendingClient = credentialResolver(definition.credentialReference)
        .then((credential) =>
          new LogsQueryClient(credential, options.clientOptions));
      clients.set(credentialKey, pendingClient);
    }
    let result: Awaited<ReturnType<LogsQueryClient["queryWorkspace"]>>;
    try {
      const client = await pendingClient;
      result = await client.queryWorkspace(
        definition.workspaceId,
        definition.query,
        {
          startTime: window.startTime,
          endTime: window.endTime,
        },
        {
          abortSignal: signal,
          serverTimeoutInSeconds: 120,
        },
      );
    } catch (error) {
      if (clients.get(credentialKey) === pendingClient) {
        clients.delete(credentialKey);
      }
      throw error;
    }
    if (result.status !== LogsQueryResultStatus.Success) {
      throw new SafeAzureMonitorError(
        "Azure Monitor returned a partial query result.",
      );
    }
    return {
      tables: result.tables.map((table) => ({
        name: table.name,
        columns: table.columnDescriptors.map((column) => ({
          name: column.name,
          type: column.type,
        })),
        rows: table.rows,
      })),
    };
  };
}

export const queryAzureMonitor = createAzureMonitorQuery();

export async function resolveCredential(
  reference?: string,
): Promise<TokenCredential> {
  if (!reference || reference === "default") {
    return new DefaultAzureCredential();
  }
  const credentialFile = process.env.FAULTLINE_AZURE_CREDENTIALS_FILE?.trim();
  if (!credentialFile) {
    throw new SafeAzureMonitorError(
      "The named Azure credential is not installed on this monitor.",
    );
  }
  const path = resolve(credentialFile);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch {
    throw new SafeAzureMonitorError(
      "The local Azure credential registry is unavailable.",
    );
  }
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.size > 1024 * 1024
  ) {
    throw new SafeAzureMonitorError(
      "The local Azure credential registry is invalid.",
    );
  }
  if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) {
    throw new SafeAzureMonitorError(
      "The local Azure credential registry permissions are too broad.",
    );
  }
  let registry: unknown;
  try {
    registry = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new SafeAzureMonitorError(
      "The local Azure credential registry is invalid.",
    );
  }
  const selected = selectCredential(registry, reference);
  if (!selected) {
    throw new SafeAzureMonitorError(
      "The named Azure credential is not installed on this monitor.",
    );
  }
  return new ClientSecretCredential(
    selected.tenantId,
    selected.clientId,
    selected.clientSecret,
  );
}

export function safeAzureFailure(error: unknown): string {
  if (error instanceof SafeAzureMonitorError) return error.message;
  const semantic = safeSemanticFailure(error);
  if (semantic) {
    return `Azure Monitor query failed (${semantic.code}): ${semantic.message}`;
  }
  const code = safeCode(error);
  return code
    ? `Azure Monitor polling failed (${code}).`
    : "Azure Monitor polling failed.";
}

function selectCredential(
  registry: unknown,
  reference: string,
): {
  tenantId: string;
  clientId: string;
  clientSecret: string;
} | undefined {
  if (!registry || typeof registry !== "object" || Array.isArray(registry)) {
    return undefined;
  }
  const root = registry as Record<string, unknown>;
  const credentials =
    root.credentials
    && typeof root.credentials === "object"
    && !Array.isArray(root.credentials)
      ? root.credentials as Record<string, unknown>
      : root;
  const selected = credentials[reference];
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) {
    return undefined;
  }
  const value = selected as Record<string, unknown>;
  return (
    typeof value.tenantId === "string"
    && value.tenantId.length > 0
    && typeof value.clientId === "string"
    && value.clientId.length > 0
    && typeof value.clientSecret === "string"
    && value.clientSecret.length > 0
  )
    ? {
        tenantId: value.tenantId,
        clientId: value.clientId,
        clientSecret: value.clientSecret,
      }
    : undefined;
}

function safeCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    code?: unknown;
    statusCode?: unknown;
    status?: unknown;
  };
  for (const value of [
    candidate.code,
    candidate.statusCode,
    candidate.status,
  ]) {
    const code = String(value ?? "");
    if (/^[A-Za-z0-9_.-]{1,80}$/.test(code)) return code;
  }
  return undefined;
}

function safeSemanticFailure(
  error: unknown,
): { code: string; message: string } | undefined {
  const pending: Array<{ value: unknown; depth: number }> = [{
    value: error,
    depth: 0,
  }];
  const visited = new Set<object>();
  while (pending.length) {
    const next = pending.shift()!;
    if (Array.isArray(next.value)) {
      if (next.depth <= 6) {
        for (const value of next.value) {
          pending.push({ value, depth: next.depth + 1 });
        }
      }
      continue;
    }
    if (
      !next.value
      || typeof next.value !== "object"
      || visited.has(next.value)
      || next.depth > 6
    ) {
      continue;
    }
    visited.add(next.value);
    const candidate = next.value as Record<string, unknown>;
    const code = typeof candidate.code === "string"
      ? candidate.code.trim()
      : "";
    const message = typeof candidate.message === "string"
      ? redactCredentials(candidate.message)
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500)
      : "";
    if (/^SEM\d{3,}$/i.test(code) && message) {
      return { code, message };
    }
    for (const key of [
      "details",
      "error",
      "innerError",
      "innererror",
      "body",
    ]) {
      const value = candidate[key];
      if (value) pending.push({ value, depth: next.depth + 1 });
    }
  }
  return undefined;
}
