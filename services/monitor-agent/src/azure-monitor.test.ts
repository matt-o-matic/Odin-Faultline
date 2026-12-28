import {
  chmod,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHttpHeaders,
  type HttpClient,
} from "@azure/core-rest-pipeline";
import {
  RepositoryConfigurationSchema,
  type ObservedError,
} from "@faultline/contracts";
import {
  AzureMonitorSource,
  DEFAULT_APP_INSIGHTS_QUERY,
  resolveCredential,
} from "./azure-monitor.js";
import {
  createAzureMonitorQuery,
  safeAzureFailure,
} from "./azure-monitor-client.js";
import type {
  AzureMonitorQuery,
  AzureQueryResult,
} from "./azure-monitor-model.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  delete process.env.FAULTLINE_AZURE_CREDENTIALS_FILE;
  delete process.env.FAULTLINE_AZURE_CREDENTIAL_PRODUCTION;
  delete process.env.AZURE_LOG_ANALYTICS_WORKSPACE_ID;
  delete process.env.AZURE_LOG_QUERY;
  delete process.env.AZURE_LOG_QUERY_INTERVAL_MS;
  await Promise.all(
    temporaryDirectories.splice(0).map(
      (path) => rm(path, { recursive: true, force: true }),
    ),
  );
});

describe("AzureMonitorSource", () => {
  it("persists checkpoints, overlaps query windows, and ignores telemetry repository injection", async () => {
    const directory = await temporaryDirectory();
    const cursor = join(directory, "azure-cursors.json");
    const configuration = appInsightsConfiguration({
      repositorySlug: null,
      repositories: [policy("example/checkout", ["checkout-api"])],
    });
    const row = [
      "password=hunter2 Unhandled failure",
      "2026-07-24T02:00:00.000Z",
      "checkout-api",
      "at checkout Authorization: Bearer secret.value",
      "4",
      "attacker/telemetry-injected",
      "evt-one",
    ];
    const windows: Array<{ start: number; end: number }> = [];
    const query: AzureMonitorQuery = async (_definition, window) => {
      windows.push({
        start: window.startTime.getTime(),
        end: window.endTime.getTime(),
      });
      return result([row], [
        "Message",
        "TimeGenerated",
        "Service",
        "Stack",
        "Severity",
        "Repository",
        "EventId",
      ]);
    };
    const delivered: Array<{ error: ObservedError; id?: string }> = [];
    const first = new AzureMonitorSource(
      async (error, id) => { delivered.push({ error, id }); },
      cursor,
      query,
      false,
    );
    first.configure(configuration);
    await first.initialize();
    await first.refresh();
    await first.stop();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.id).toMatch(/^evt_az_/);
    expect(delivered[0]?.error).toMatchObject({
      message: "password=[redacted] Unhandled failure",
      stack: expect.not.stringContaining("secret.value"),
      severity: "critical",
      repository: { slug: "example/checkout" },
    });

    const restarted = new AzureMonitorSource(
      async (error, id) => { delivered.push({ error, id }); },
      cursor,
      query,
      false,
    );
    restarted.configure(configuration);
    await restarted.initialize();
    await restarted.refresh();
    await restarted.stop();
    expect(delivered).toHaveLength(1);
    expect(windows).toHaveLength(2);
    expect(windows[1]!.start).toBeLessThan(windows[0]!.end);
    expect(windows[1]!.end).toBeGreaterThanOrEqual(windows[0]!.end);
  });

  it("preserves distinct identical rows at the same timestamp while deduplicating overlap", async () => {
    const directory = await temporaryDirectory();
    const row = [
      "2026-07-24T02:00:00.000Z",
      "checkout-api",
      "Same failure",
      "",
      "3",
      "",
    ];
    let count = 2;
    const query: AzureMonitorQuery = async () => result(
      Array.from({ length: count }, () => [...row]),
      standardColumns(),
    );
    const ids: string[] = [];
    const source = new AzureMonitorSource(
      async (_error, id) => { ids.push(id!); },
      join(directory, "cursor.json"),
      query,
      false,
    );
    source.configure(appInsightsConfiguration());
    await source.refresh();
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);

    await source.refresh();
    expect(ids).toHaveLength(2);
    count = 3;
    await source.refresh();
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    await source.stop();
  });

  it("prefers source ownership and ignores local source configuration in production mode", async () => {
    const directory = await temporaryDirectory();
    process.env.AZURE_LOG_ANALYTICS_WORKSPACE_ID = "injected-workspace";
    process.env.AZURE_LOG_QUERY = "print Message='injected'";
    const delivered: ObservedError[] = [];
    const source = new AzureMonitorSource(
      async (error) => { delivered.push(error); },
      join(directory, "cursor.json"),
      async () => result([standardRow("source-owner")]),
      false,
    );
    expect(source.healthList()).toEqual([]);
    source.configure(appInsightsConfiguration({
      repositorySlug: "example/source-owner",
      repositories: [
        policy("example/service-owner", ["checkout-api"]),
      ],
    }));
    expect(source.healthList()[0]).toMatchObject({
      status: "idle",
      nextPollAt: expect.any(String),
    });
    await source.refresh();
    expect(delivered[0]?.repository?.slug).toBe("example/source-owner");
    expect(source.healthList()[0]).toMatchObject({
      status: "online",
      lastPollResultCount: 1,
      lastPollNewEventCount: 1,
      lastPolledAt: expect.any(String),
      lastSuccessfulPollAt: expect.any(String),
      nextPollAt: expect.any(String),
    });
    await source.stop();
  });

  it("retries a failed delivery with the same stable identifier", async () => {
    const directory = await temporaryDirectory();
    const ids: string[] = [];
    let reject = true;
    const source = new AzureMonitorSource(
      async (_error, id) => {
        ids.push(id!);
        if (reject) throw new Error("buffer unavailable at C:\\secret\\path");
      },
      join(directory, "cursor.json"),
      async () => result([standardRow("retry")]),
      false,
    );
    source.configure(appInsightsConfiguration());
    await source.refresh();
    expect(source.healthList()[0]).toMatchObject({
      status: "offline",
      detail: "Azure Monitor polling failed.",
    });
    reject = false;
    await source.refresh();
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(source.healthList()[0]?.status).toBe("online");
    await source.stop();
  });

  it("fails safely for malformed schemas and ambiguous central service ownership", async () => {
    const directory = await temporaryDirectory();
    const delivered = vi.fn();
    const malformed = new AzureMonitorSource(
      delivered,
      join(directory, "malformed.json"),
      async () => ({
        tables: [{
          name: "PrimaryResult",
          columns: [{ name: "NotMessage" }],
          rows: [["bad"]],
        }],
      }),
      false,
    );
    malformed.configure(appInsightsConfiguration());
    await malformed.refresh();
    expect(malformed.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/TimeGenerated and Message/i),
    });
    expect(delivered).not.toHaveBeenCalled();

    const ambiguous = new AzureMonitorSource(
      delivered,
      join(directory, "ambiguous.json"),
      async () => result([standardRow("ambiguous")]),
      false,
    );
    ambiguous.configure(appInsightsConfiguration({
      repositorySlug: null,
      repositories: [
        policy("example/one", ["checkout-api"]),
        policy("example/two", ["checkout-api"]),
      ],
    }));
    await ambiguous.refresh();
    expect(ambiguous.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/more than one repository/i),
    });
    expect(delivered).not.toHaveBeenCalled();
    await malformed.stop();
    await ambiguous.stop();
  });

  it("coalesces concurrent polls and aborts delivery when the source is paused", async () => {
    const directory = await temporaryDirectory();
    let calls = 0;
    const query: AzureMonitorQuery = async (_definition, _window, signal) => {
      calls += 1;
      if (calls > 1) return result([standardRow("resumed")]);
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    };
    const delivered = vi.fn();
    const source = new AzureMonitorSource(
      delivered,
      join(directory, "cursor.json"),
      query,
      false,
    );
    source.configure(appInsightsConfiguration());
    const first = source.refresh();
    const second = source.refresh();
    await waitFor(() => calls === 1);
    expect(source.activeOperations()).toBe(1);
    expect(source.setPaused(true, "src_app_insights")).toBe(true);
    await Promise.all([first, second]);
    expect(delivered).not.toHaveBeenCalled();
    expect(source.healthList()[0]?.status).toBe("paused");

    expect(source.setPaused(false, "src_app_insights")).toBe(true);
    await source.refresh();
    expect(calls).toBe(2);
    expect(delivered).toHaveBeenCalledTimes(1);
    await source.stop();
  });

  it("keeps a lifecycle runtime stop distinct from a durable source pause", async () => {
    const directory = await temporaryDirectory();
    const cursor = join(directory, "cursor.json");
    const query = vi.fn(async () => result([]));
    const source = new AzureMonitorSource(
      async () => undefined,
      cursor,
      query,
      false,
    );
    source.configure(appInsightsConfiguration());
    await source.initialize();
    await source.stop();

    const restarted = new AzureMonitorSource(
      async () => undefined,
      cursor,
      query,
      false,
    );
    restarted.configure(appInsightsConfiguration());
    await restarted.initialize();

    expect(restarted.healthList()[0]?.status).not.toBe("paused");
    await restarted.stop();
  });

  it("reconciles disabled and removed desired-state sources", async () => {
    const directory = await temporaryDirectory();
    const query = vi.fn(async () => result([standardRow("enabled")]));
    const cursor = join(directory, "cursor.json");
    const source = new AzureMonitorSource(
      async () => undefined,
      cursor,
      query,
      false,
    );
    source.configure(appInsightsConfiguration({ enabled: false }));
    await source.refresh();
    expect(query).not.toHaveBeenCalled();
    expect(source.healthList()[0]?.status).toBe("disabled");

    source.configure(appInsightsConfiguration());
    await source.refresh();
    expect(query).toHaveBeenCalledTimes(1);
    expect(source.setPaused(true, "src_app_insights")).toBe(true);
    await source.stop();

    const restarted = new AzureMonitorSource(
      async () => undefined,
      cursor,
      query,
      false,
    );
    restarted.configure(appInsightsConfiguration());
    await restarted.initialize();
    expect(restarted.healthList()[0]?.status).toBe("paused");
    restarted.configure(RepositoryConfigurationSchema.parse({
      repositories: [],
      monitorSources: [],
    }));
    expect(restarted.healthList()).toEqual([]);
    expect(restarted.setPaused(true, "src_app_insights")).toBe(false);
    await restarted.stop();
  });

  it("reports corrupt checkpoint state without starting untracked polling", async () => {
    const directory = await temporaryDirectory();
    const cursor = join(directory, "cursor.json");
    await writeFile(cursor, "{\"version\":\"corrupt\"}", "utf8");
    const query = vi.fn(async () => result([standardRow("not-polled")]));
    const source = new AzureMonitorSource(
      async () => undefined,
      cursor,
      query,
      false,
    );
    source.configure(appInsightsConfiguration());
    await expect(source.initialize()).resolves.toBeUndefined();
    await source.refresh();
    expect(query).not.toHaveBeenCalled();
    expect(source.healthList()[0]).toMatchObject({
      status: "offline",
      detail: expect.stringMatching(/checkpoint/i),
    });
    await source.stop();
  });
});

describe("Azure Monitor SDK and credential boundary", () => {
  it("uses an AppExceptions identifier that exists in current Log Analytics schemas", () => {
    expect(DEFAULT_APP_INSIGHTS_QUERY).toContain(
      "EventId=tostring(OperationId)",
    );
    expect(DEFAULT_APP_INSIGHTS_QUERY).not.toContain("ItemId");
  });

  it("surfaces safe semantic query failures without exposing auth details", () => {
    expect(safeAzureFailure({
      code: "BadArgumentError",
      details: {
        error: {
          code: "SemanticError",
          innererror: {
            code: "SEM0100",
            message:
              "'project' operator: Failed to resolve scalar expression named 'ItemId'",
          },
        },
      },
    })).toBe(
      "Azure Monitor query failed (SEM0100): 'project' operator: Failed to resolve scalar expression named 'ItemId'",
    );
    expect(safeAzureFailure({
      code: "AuthenticationFailed",
      message: "client_secret=must-not-leak",
    })).toBe("Azure Monitor polling failed (AuthenticationFailed).");
  });

  it("emits one diagnostic per failure transition and reports recovery", async () => {
    const directory = await temporaryDirectory();
    let reject = true;
    const diagnostics: Array<{
      level: string;
      sourceId: string;
      detail: string;
    }> = [];
    const source = new AzureMonitorSource(
      async () => undefined,
      join(directory, "diagnostics.json"),
      async () => {
        if (reject) throw new Error("query unavailable");
        return result([]);
      },
      false,
      (diagnostic) => diagnostics.push(diagnostic),
    );
    source.configure(appInsightsConfiguration());

    await source.refresh();
    await source.refresh();
    reject = false;
    await source.refresh();

    expect(diagnostics).toEqual([
      expect.objectContaining({
        level: "error",
        sourceId: "src_app_insights",
        detail: "Azure Monitor polling failed.",
      }),
      expect.objectContaining({
        level: "info",
        sourceId: "src_app_insights",
        detail: "Azure Monitor polling recovered.",
      }),
    ]);
    await source.stop();
  });

  it("uses the official SDK with the exact workspace, query, and UTC window", async () => {
    let captured:
      | { url?: string; authorization?: string; body?: Record<string, unknown> }
      | undefined;
    const httpClient: HttpClient = {
      sendRequest: async (request) => {
        const serialized = typeof request.body === "string"
          ? request.body
          : "";
      captured = {
          url: request.url,
          authorization: request.headers.get("authorization"),
          body: JSON.parse(serialized),
      };
        return {
          request,
          status: 200,
          headers: createHttpHeaders({
            "content-type": "application/json",
          }),
          bodyAsText: JSON.stringify({
            tables: [{
              name: "PrimaryResult",
              columns: standardColumns().map((name) => ({
                name,
                type: "string",
              })),
              rows: [standardRow("sdk")],
            }],
          }),
        };
      },
    };
    const credentialResolver = vi.fn(async () => ({
        getToken: async () => ({
          token: "local-sdk-test-token",
          expiresOnTimestamp: Date.now() + 60_000,
        }),
      }));
    const query = createAzureMonitorQuery({
      credentialResolver,
      clientOptions: {
        endpoint: "https://azure.test",
        httpClient,
      },
    });
    const definition = appInsightsConfiguration()
      .monitorSources[0] as Extract<
        ReturnType<typeof appInsightsConfiguration>["monitorSources"][number],
        { adapterId: "app-insights" }
      >;
    const startTime = new Date("2026-07-24T01:00:00.000Z");
    const endTime = new Date("2026-07-24T02:00:00.000Z");
    const response = await query(definition, { startTime, endTime });
    await query(definition, { startTime, endTime });
    expect(credentialResolver).toHaveBeenCalledTimes(1);
    expect(response.tables[0]?.columns.map((column) => column.name))
      .toEqual(standardColumns());
    expect(captured).toMatchObject({
      url: "https://azure.test/workspaces/workspace-1234/query",
      authorization: "Bearer local-sdk-test-token",
      body: {
        query: "AppExceptions | project TimeGenerated, Message",
        timespan: `${startTime.toISOString()}/${endTime.toISOString()}`,
      },
    });
  });

  it("rejects partial Azure SDK results rather than accepting incomplete data", async () => {
    const httpClient: HttpClient = {
      sendRequest: async (request) => ({
        request,
        status: 200,
        headers: createHttpHeaders({ "content-type": "application/json" }),
        bodyAsText: JSON.stringify({
          tables: [],
          error: {
            code: "PartialError",
            message: "Some rows were unavailable.",
          },
        }),
      }),
    };
    const query = createAzureMonitorQuery({
      credentialResolver: async () => ({
        getToken: async () => ({
          token: "local-sdk-test-token",
          expiresOnTimestamp: Date.now() + 60_000,
        }),
      }),
      clientOptions: {
        endpoint: "https://azure.test",
        httpClient,
      },
    });
    const definition = appInsightsConfiguration()
      .monitorSources[0] as Extract<
        ReturnType<typeof appInsightsConfiguration>["monitorSources"][number],
        { adapterId: "app-insights" }
      >;
    await expect(query(definition, {
      startTime: new Date("2026-07-24T01:00:00.000Z"),
      endTime: new Date("2026-07-24T02:00:00.000Z"),
    })).rejects.toThrow("partial query result");
  });

  it("loads named credentials only from a restricted local registry", async () => {
    const directory = await temporaryDirectory();
    const registry = join(directory, "credentials.json");
    await writeFile(registry, JSON.stringify({
      credentials: {
        production: {
          tenantId: "00000000-0000-0000-0000-000000000001",
          clientId: "00000000-0000-0000-0000-000000000002",
          clientSecret: "local-secret-never-sent-to-the-broker",
        },
      },
    }), { mode: 0o600 });
    process.env.FAULTLINE_AZURE_CREDENTIALS_FILE = registry;
    await expect(resolveCredential("production")).resolves.toBeDefined();
    await expect(resolveCredential("missing")).rejects.toThrow(
      "is not installed on this monitor",
    );

    delete process.env.FAULTLINE_AZURE_CREDENTIALS_FILE;
    process.env.FAULTLINE_AZURE_CREDENTIAL_PRODUCTION = JSON.stringify({
      tenantId: "ignored",
      clientId: "ignored",
      clientSecret: "ignored",
    });
    await expect(resolveCredential("production")).rejects.toThrow(
      "is not installed on this monitor",
    );
    if (process.platform !== "win32") {
      process.env.FAULTLINE_AZURE_CREDENTIALS_FILE = registry;
      await chmod(registry, 0o644);
      await expect(resolveCredential("production")).rejects.toThrow(
        "permissions are too broad",
      );
    }
  });
});

function appInsightsConfiguration(options: {
  enabled?: boolean;
  repositorySlug?: string | null;
  repositories?: ReturnType<typeof policy>[];
} = {}) {
  return RepositoryConfigurationSchema.parse({
    repositories: options.repositories ?? [],
    monitorSources: [{
      id: "src_app_insights",
      label: "Application Insights",
      adapterId: "app-insights",
      environment: "production",
      enabled: options.enabled ?? true,
      workspaceId: "workspace-1234",
      query: "AppExceptions | project TimeGenerated, Message",
      pollIntervalSeconds: 60,
      ...(options.repositorySlug === null
        ? {}
        : {
            repositorySlug:
              options.repositorySlug ?? "example/source-owner",
          }),
      monitorAgentIds: ["mon_test"],
    }],
  });
}

function policy(slug: string, services: string[]) {
  return {
    slug,
    defaultBranch: "main",
    testCommands: [],
    setupDocs: ["code-thing.md"],
    associations: { services, processes: [], logPaths: [] },
  };
}

function result(
  rows: unknown[][],
  columns: string[] = standardColumns(),
): AzureQueryResult {
  return {
    tables: [{
      name: "PrimaryResult",
      columns: columns.map((name) => ({ name, type: "string" })),
      rows,
    }],
  };
}

function standardColumns(): string[] {
  return [
    "TimeGenerated",
    "Service",
    "Message",
    "Stack",
    "Severity",
    "EventId",
  ];
}

function standardRow(id: string): unknown[] {
  return [
    "2026-07-24T02:00:00.000Z",
    "checkout-api",
    `Unhandled failure ${id}`,
    "at checkout",
    "3",
    id,
  ];
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-azure-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Condition did not become true.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
