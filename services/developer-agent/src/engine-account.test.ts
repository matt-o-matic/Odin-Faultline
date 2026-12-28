import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EngineAccount } from "@faultline/contracts";
import {
  CODEX_USAGE_ENDPOINT,
  codexSubprocessEnvironment,
  collectLimitWindows,
  engineLimitRefreshInterval,
  EngineAccountMonitor,
  loginInstructions,
  parseLimitSnapshot,
  probeCodexAccount,
  readCodexLocalAuth,
  type CodexLocalAuth,
} from "./engine-account.js";

describe("Codex limit parsing", () => {
  it("parses every app-server rate-limit window and ignores unknown fields", () => {
    const snapshot = parseLimitSnapshot({
      rateLimits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_780_000_000, futureField: true },
        secondary: { usedPercent: 48.5, windowDurationMins: 10_080, resetsAt: 1_780_100_000 },
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_780_000_000 } },
      },
      unknownTopLevel: { value: "preserved by provider, ignored by Faultline" },
    }, "app-server");

    expect(snapshot.availability).toBe("available");
    expect(snapshot.source).toBe("app-server");
    expect(snapshot.windows).toEqual([
      expect.objectContaining({ label: "Codex · Primary", usedPercent: 25, windowDurationMinutes: 300 }),
      expect.objectContaining({ label: "Secondary", usedPercent: 48.5, windowDurationMinutes: 10_080 }),
    ]);
  });

  it("parses snake-case vendor windows including separate code-review limits", () => {
    const windows = collectLimitWindows({
      rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: 1_780_000_000 },
      },
      code_review_rate_limit: {
        primary_window: { used_percent: 6, limit_window_seconds: 604_800, reset_at: 1_780_200_000 },
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows.map((window) => window.label)).toEqual(["Primary Window", "Code Review Rate Limit · Primary Window"]);
  });

  it("keeps coincident windows from distinct named buckets while removing the legacy duplicate", () => {
    const windows = collectLimitWindows({
      rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_780_000_000 } },
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_780_000_000 } },
        reviews: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_780_000_000 } },
      },
    });

    expect(windows).toHaveLength(2);
    expect(windows.map((window) => window.id)).toEqual([
      "rateLimitsByLimitId.codex.primary",
      "rateLimitsByLimitId.reviews.primary",
    ]);
  });

  it("uses provider display names and accepts millisecond timestamp strings", () => {
    const windows = collectLimitWindows({
      rateLimitsByLimitId: {
        codex_spark: {
          limitName: "GPT-5.3-Codex-Spark",
          primary: {
            usedPercent: 7,
            windowDurationMins: 10_080,
            resetsAt: "1785259823000",
          },
        },
      },
    });

    expect(windows).toEqual([
      expect.objectContaining({
        id: "rateLimitsByLimitId.codex_spark.primary",
        label: "GPT-5.3-Codex-Spark · Primary",
        usedPercent: 7,
        resetsAt: "2026-07-28T17:30:23.000Z",
      }),
    ]);
  });

  it.each([
    ["an unrecognized shape", { changed: "shape" }],
    ["an out-of-range percentage", {
      rateLimits: {
        primary: { usedPercent: 140, windowDurationMins: 300, resetsAt: 1_780_000_000 },
      },
    }],
    ["a window missing its reset time", {
      rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: 300 },
      },
    }],
  ])("reports unavailable instead of inventing or retaining limit values for %s", (_case, value) => {
    expect(parseLimitSnapshot(value, "vendor-endpoint")).toMatchObject({
      availability: "unavailable",
      source: "unavailable",
      windows: [],
    });
  });

  it("returns only safe device-flow instructions from Codex login output", () => {
    expect(loginInstructions("Open https://auth.openai.com/device and enter code: ABCD-EFGH\naccess_token=must-not-leak")).toBe(
      "Open https://auth.openai.com/device and enter code ABCD-EFGH. Faultline never receives the resulting credential.",
    );
  });

  it("retains safe linked-account identities while never treating an inactive account's limits as current", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-engine-accounts-"));
    const registry = join(root, "accounts.json");
    try {
      const first = new EngineAccountMonitor(registry, async () => account("account-one", "one@example.test"));
      await first.refresh();

      const second = new EngineAccountMonitor(registry, async () => account("account-two", "two@example.test"));
      const report = await second.refresh();
      expect(report.accounts).toHaveLength(2);
      expect(report.accounts.find((value) => value.id === "account-one")).toMatchObject({
        active: false,
        limits: { availability: "unavailable", windows: [] },
      });
      expect(report.accounts.find((value) => value.id === "account-two")).toMatchObject({
        active: true,
        limits: { availability: "available" },
      });
      expect(await readFile(registry, "utf8")).not.toMatch(/token|credential|authorization/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("replaces prior values with unavailable when an unexpected probe fails", async () => {
    let fail = false;
    const monitor = new EngineAccountMonitor(undefined, async () => {
      if (fail) throw new Error("unexpected internal failure");
      return account("account-one", "one@example.test");
    });
    expect((await monitor.refresh()).accounts[0]?.limits.availability)
      .toBe("available");

    fail = true;
    const failed = await monitor.refresh();
    const active = failed.accounts.find((value) => value.active);
    expect(active).toMatchObject({
      id: "codex_unavailable",
      authenticated: false,
      limits: { availability: "unavailable", windows: [] },
    });
    expect(failed.accounts.every((value) =>
      value.limits.availability === "unavailable")).toBe(true);
  });

  it("bounds the polling cadence so invalid configuration cannot create a hot loop", () => {
    expect(engineLimitRefreshInterval(undefined)).toBe(300_000);
    expect(engineLimitRefreshInterval("60000")).toBe(60_000);
    expect(engineLimitRefreshInterval("3600000")).toBe(3_600_000);
    expect(engineLimitRefreshInterval("0")).toBe(300_000);
    expect(engineLimitRefreshInterval("not-a-number")).toBe(300_000);
  });
});

describe("Codex account limit retrieval", () => {
  it("prefers app-server limits and keeps fallback credentials local", async () => {
    let fallbackCalls = 0;
    let refreshCalls = 0;
    const auth = localAuth();
    const result = await probeCodexAccount({
      readAppServer: async () => ({
        accountResult: {
          account: {
            type: "chatgpt",
            email: auth.email,
            planType: "pro",
            futureField: true,
          },
        },
        limitsResult: rateLimits(31),
      }),
      readLocalAuth: async () => auth,
      refreshAuthentication: async () => {
        refreshCalls += 1;
      },
      request: async () => {
        fallbackCalls += 1;
        throw new Error("fallback must not run");
      },
      now: () => "2026-07-24T12:00:00.000Z",
    });

    expect(result).toMatchObject({
      email: "one@example.test",
      plan: "pro",
      authenticated: true,
      limits: {
        availability: "available",
        source: "app-server",
        collectedAt: "2026-07-24T12:00:00.000Z",
        windows: [{ usedPercent: 31 }],
      },
    });
    expect(fallbackCalls).toBe(0);
    expect(refreshCalls).toBe(0);
    expect(JSON.stringify(result)).not.toContain(auth.accessToken);
  });

  it("uses only the fixed vendor endpoint after Codex refreshes its own token", async () => {
    const priorEndpoint = process.env.CODEX_USAGE_ENDPOINT;
    process.env.CODEX_USAGE_ENDPOINT = "https://attacker.invalid/collect";
    const auth = localAuth();
    let refreshCalls = 0;
    let requestedUrl = "";
    let authorization = "";
    try {
      const result = await probeCodexAccount({
        readAppServer: async () => ({
          accountResult: {
            account: {
              type: "chatgpt",
              email: auth.email,
              planType: "pro",
            },
          },
          limitsFailure: "Method is unavailable.",
        }),
        refreshAuthentication: async () => {
          refreshCalls += 1;
        },
        readLocalAuth: async () => auth,
        request: async (input, init) => {
          requestedUrl = String(input);
          authorization = new Headers(init?.headers).get("authorization") ?? "";
          return Response.json({
            ...rateLimits(42),
            unknownVendorField: { accepted: true },
          });
        },
        now: () => "2026-07-24T12:05:00.000Z",
      });

      expect(requestedUrl).toBe(CODEX_USAGE_ENDPOINT);
      expect(requestedUrl).not.toContain("attacker.invalid");
      expect(authorization).toBe(`Bearer ${auth.accessToken}`);
      expect(refreshCalls).toBe(1);
      expect(result.limits).toMatchObject({
        availability: "available",
        source: "vendor-endpoint",
        windows: [{ usedPercent: 42 }],
      });
      expect(JSON.stringify(result)).not.toContain(auth.accessToken);
    } finally {
      restoreEnvironment("CODEX_USAGE_ENDPOINT", priorEndpoint);
    }
  });

  it("uses the same opaque identity across retrieval paths", async () => {
    const auth = localAuth();
    const common = {
      readLocalAuth: async () => auth,
      refreshAuthentication: async () => undefined,
      now: () => "2026-07-24T12:05:00.000Z",
    };
    const appServer = await probeCodexAccount({
      ...common,
      readAppServer: async () => ({
        accountResult: {
          account: { type: "chatgpt", email: auth.email, planType: "pro" },
        },
        limitsResult: rateLimits(10),
      }),
    });
    const fallback = await probeCodexAccount({
      ...common,
      readAppServer: async () => {
        throw new Error("app-server unavailable");
      },
      request: async () => Response.json(rateLimits(11)),
    });

    expect(fallback.id).toBe(appServer.id);
    expect(fallback.id).not.toContain(auth.accountId!);
  });

  it("reports unavailable without stale values and never blocks authenticated use", async () => {
    const auth = localAuth();
    const result = await probeCodexAccount({
      readAppServer: async () => ({
        accountResult: {
          account: { type: "chatgpt", email: auth.email, planType: "pro" },
        },
        limitsFailure: "Method unavailable.",
      }),
      refreshAuthentication: async () => undefined,
      readLocalAuth: async () => auth,
      request: async () => new Response(null, { status: 503 }),
      now: () => "2026-07-24T12:10:00.000Z",
    });

    expect(result).toMatchObject({
      active: true,
      authenticated: true,
      limits: {
        availability: "unavailable",
        source: "unavailable",
        collectedAt: "2026-07-24T12:10:00.000Z",
        windows: [],
      },
    });
    expect(result.limits.reason).toContain("HTTP 503");
  });

  it("reads but never rewrites the bounded local Codex auth file", async () => {
    const root = await mkdtemp(join(tmpdir(), "faultline-codex-auth-"));
    const priorHome = process.env.CODEX_HOME;
    const claims = Buffer.from(JSON.stringify({
      email: "auth@example.test",
      account_id: "account-auth",
      plan_type: "pro",
    })).toString("base64url");
    const serialized = `${JSON.stringify({
      tokens: {
        access_token: "fixture-access-token",
        id_token: `header.${claims}.signature`,
      },
    }, null, 2)}\n`;
    try {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "auth.json"), serialized, {
        encoding: "utf8",
        mode: 0o600,
      });
      const before = await stat(join(root, "auth.json"));
      process.env.CODEX_HOME = root;

      const auth = await readCodexLocalAuth();
      const after = await stat(join(root, "auth.json"));
      expect(auth).toMatchObject({
        accountId: "account-auth",
        email: "auth@example.test",
        plan: "pro",
      });
      expect(await readFile(join(root, "auth.json"), "utf8")).toBe(serialized);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    } finally {
      restoreEnvironment("CODEX_HOME", priorHome);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not pass API, provider, or access tokens to Codex helper processes", () => {
    const values = new Map([
      ["CODEX_ACCESS_TOKEN", process.env.CODEX_ACCESS_TOKEN],
      ["CODEX_API_KEY", process.env.CODEX_API_KEY],
      ["OPENAI_API_KEY", process.env.OPENAI_API_KEY],
      ["GH_TOKEN", process.env.GH_TOKEN],
      ["DOTNET_ROOT", process.env.DOTNET_ROOT],
    ]);
    process.env.CODEX_ACCESS_TOKEN = "access-secret";
    process.env.CODEX_API_KEY = "codex-secret";
    process.env.OPENAI_API_KEY = "openai-secret";
    process.env.GH_TOKEN = "github-secret";
    process.env.DOTNET_ROOT = "/opt/dotnet";
    try {
      const environment = codexSubprocessEnvironment();
      expect(environment.CODEX_HOME).toBeTruthy();
      if (process.platform !== "win32") {
        expect(environment.DOTNET_ROOT).toBe("/opt/dotnet");
      }
      expect(environment).not.toHaveProperty("CODEX_ACCESS_TOKEN");
      expect(environment).not.toHaveProperty("CODEX_API_KEY");
      expect(environment).not.toHaveProperty("OPENAI_API_KEY");
      expect(environment).not.toHaveProperty("GH_TOKEN");
    } finally {
      for (const [name, value] of values) restoreEnvironment(name, value);
    }
  });
});

function account(id: string, email: string): EngineAccount {
  return {
    id,
    provider: "codex",
    label: email,
    email,
    active: true,
    authenticated: true,
    limits: {
      availability: "available",
      source: "app-server",
      collectedAt: "2026-07-22T12:00:00.000Z",
      windows: [{ id: "primary", label: "Primary", usedPercent: 10, resetsAt: "2026-07-22T13:00:00.000Z" }],
    },
  };
}

function localAuth(): CodexLocalAuth {
  return {
    accessToken: "fixture-local-access-token",
    accountId: "account-one",
    email: "one@example.test",
    plan: "pro",
  };
}

function rateLimits(usedPercent: number) {
  return {
    rateLimits: {
      primary: {
        usedPercent,
        windowDurationMins: 300,
        resetsAt: 1_780_000_000,
      },
    },
  };
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
