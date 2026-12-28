import { describe, expect, it } from "vitest";
import { providerAccountReport } from "./t3-engine-support.js";
import type { T3ProviderDescriptor } from "./t3-client.js";

const observedAt = "2026-09-09T15:00:00.000Z";
const checkedAt = "2026-09-09T14:55:00.000Z";
const provider: T3ProviderDescriptor = {
  instanceId: "codex-personal", driver: "codex", enabled: true, installed: true,
  status: "ready", authenticationStatus: "authenticated", models: [],
};
const window = {
  id: "primary", kind: "session", label: "Session", usedPercent: 37.5,
  windowDurationMins: 300, resetsAt: "2026-09-09T18:00:00.000Z",
};

describe("T3 provider account reporting", () => {
  it("keeps each provider instance's windows and T3 collection time", () => {
    const report = providerAccountReport([
      { ...provider, usageLimits: { checkedAt, windows: [window] } },
      { ...provider, instanceId: "claude-work", driver: "claudeCode", usageLimits: {
        checkedAt, windows: [{ ...window, id: "seven_day", kind: "weekly", label: "Weekly",
          usedPercent: 100, windowDurationMins: 10080 }],
      } },
    ], observedAt);
    expect(report.supportsLimitReporting).toBe(true);
    expect(report.supportsAccountLinking).toBe(false);
    expect(report.accounts[0]?.limits).toEqual({
      availability: "available", source: "t3", collectedAt: checkedAt,
      windows: [{ id: "primary", label: "Session", usedPercent: 37.5,
        windowDurationMinutes: 300, resetsAt: window.resetsAt }],
    });
    expect(report.accounts[1]).toMatchObject({
      id: "claude-work", limits: { windows: [{ id: "seven_day", usedPercent: 100 }] },
    });
  });

  it("preserves a reported zero without inventing a reset time or duration", () => {
    const report = providerAccountReport([{ ...provider, usageLimits: {
      checkedAt, windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 0 }],
    } }], observedAt);
    expect(report.accounts[0]?.limits).toMatchObject({
      availability: "available", windows: [{ id: "primary", usedPercent: 0 }],
    });
    expect(report.accounts[0]?.limits.windows[0]).not.toHaveProperty("resetsAt");
    expect(report.accounts[0]?.limits.windows[0]).not.toHaveProperty("windowDurationMinutes");
  });

  it("keeps older T3 providers usable without claiming quota is unlimited", () => {
    const report = providerAccountReport([provider], observedAt);
    expect(report.supportsLimitReporting).toBe(false);
    expect(report.accounts[0]).toMatchObject({
      active: true, authenticated: true, limits: { availability: "unknown", windows: [] },
    });
  });

  it.each(["unsupported", "probeFailed"])("reports %s without forwarding raw provider errors", (reason) => {
    const report = providerAccountReport([{ ...provider, usageLimits: {
      checkedAt, windows: [window], unavailable: { reason, message: "private-token-fixture" },
    } }], observedAt);
    expect(report.supportsLimitReporting).toBe(true);
    expect(report.accounts[0]?.limits).toMatchObject({
      availability: "unavailable", collectedAt: checkedAt, windows: [],
    });
    expect(JSON.stringify(report)).not.toContain("private-token-fixture");
  });

  it.each([null, {}, { checkedAt: "bad", windows: [window] }, { checkedAt, windows: [] },
    { checkedAt, windows: [{ ...window, usedPercent: 101 }] },
    { checkedAt, windows: [{ ...window, resetsAt: "bad" }] },
  ])("isolates unreadable or empty limits from provider availability: %j", (usageLimits) => {
    const report = providerAccountReport([{ ...provider, usageLimits }], observedAt);
    expect(report.accounts[0]).toMatchObject({
      active: true, authenticated: true, limits: { availability: "unknown", windows: [] },
    });
  });

  it("ignores unreadable windows alongside usable ones and bounds the published list", () => {
    const report = providerAccountReport([{ ...provider, usageLimits: {
      checkedAt, windows: [null, { ...window, usedPercent: -1 },
        ...Array.from({ length: 25 }, (_, id) => ({ ...window, id: String(id) }))],
    } }], observedAt);
    expect(report.accounts[0]?.limits.windows).toHaveLength(20);
    expect(report.accounts[0]?.limits.windows[0]?.id).toBe("0");
  });

  it("reports provider authentication failures separately from station credentials", () => {
    const report = providerAccountReport([{
      instanceId: "codex-provider",
      driver: "codex",
      enabled: true,
      installed: true,
      status: "ready",
      authenticationStatus: "unauthenticated",
      models: [],
    }], "2026-08-13T23:00:00.000Z");

    expect(report.accounts[0]).toMatchObject({
      id: "codex-provider",
      active: true,
      authenticated: false,
      limits: {
        reason: "T3 provider codex-provider is not authenticated. "
          + "Authenticate it in the operator-managed T3 environment.",
      },
    });
  });
});
