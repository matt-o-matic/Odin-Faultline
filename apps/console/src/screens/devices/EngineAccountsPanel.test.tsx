import {
  EngineAccountReportSchema,
  type AgentObservedState,
} from "@faultline/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EngineAccountsPanel,
  observedEngineReports,
} from "./EngineAccountsPanel.js";

describe("engine account operations panel", () => {
  it("prefers the provider-neutral report list over the legacy single report", () => {
    const codex = report("codex", true);
    const claude = report("claude-code", false);
    const observed = {
      engineAccounts: codex,
      engineAccountReports: [codex, claude],
    } as AgentObservedState;

    expect(observedEngineReports(observed).map((item) => item.adapterId))
      .toEqual(["codex", "claude-code"]);
  });

  it("advertises the operator remediation when T3 has no authenticated account", () => {
    const t3 = EngineAccountReportSchema.parse({
      adapterId: "t3",
      adapterLabel: "T3 Code",
      supportsLimitReporting: false,
      supportsAccountLinking: false,
      observedAt: "2026-08-13T23:00:00.000Z",
      accounts: [{
        id: "t3:environment",
        provider: "t3",
        label: "T3 environment",
        active: false,
        authenticated: false,
        limits: {
          availability: "unavailable",
          source: "unavailable",
          collectedAt: "2026-08-13T23:00:00.000Z",
          windows: [],
          reason: "T3 credential file could not be read. Issue a station "
            + "access token with `t3 auth session issue --token-only`.",
        },
      }],
    });

    const html = renderToStaticMarkup(<EngineAccountsPanel reports={[t3]} />);

    expect(html).toContain("T3 Code needs attention");
    expect(html).toContain("T3 credential file could not be read.");
    expect(html).toContain("t3 auth session issue --token-only");
  });

  it("directs provider authentication failures to T3 without issuing a station token", () => {
    const t3 = EngineAccountReportSchema.parse({
      adapterId: "t3",
      adapterLabel: "T3 Code",
      supportsLimitReporting: false,
      supportsAccountLinking: false,
      observedAt: "2026-08-13T23:00:00.000Z",
      accounts: [{
        id: "codex-provider",
        provider: "codex",
        label: "T3 provider: codex-provider",
        active: true,
        authenticated: false,
        limits: {
          availability: "unknown",
          source: "unknown",
          collectedAt: "2026-08-13T23:00:00.000Z",
          windows: [],
          reason: "T3 provider codex-provider is not authenticated. "
            + "Authenticate it in the operator-managed T3 environment.",
        },
      }],
    });

    const html = renderToStaticMarkup(<EngineAccountsPanel reports={[t3]} />);

    expect(html).toContain("Authenticate it in the operator-managed T3 environment.");
    expect(html).not.toContain("t3 auth session issue");
  });
});

function report(adapterId: string, available: boolean) {
  const observedAt = "2026-07-24T21:15:24.120Z";
  return EngineAccountReportSchema.parse({
    adapterId,
    adapterLabel: adapterId === "codex" ? "Codex" : "Claude Code",
    supportsLimitReporting: adapterId === "codex",
    supportsAccountLinking: adapterId === "codex",
    observedAt,
    accounts: [{
      id: `${adapterId}_account`,
      provider: adapterId,
      label: adapterId === "codex"
        ? "matthew@example.com"
        : "Claude account",
      email: adapterId === "codex" ? "matthew@example.com" : undefined,
      plan: "pro",
      active: true,
      authenticated: true,
      limits: available
        ? {
            availability: "available",
            source: "app-server",
            collectedAt: observedAt,
            windows: [{
              id: "spark-primary",
              label: "GPT-5.3-Codex-Spark",
              usedPercent: 31,
              windowDurationMinutes: 10_080,
              resetsAt: "2026-07-31T08:55:03.000Z",
            }],
          }
        : {
            availability: "unavailable",
            source: "unavailable",
            collectedAt: observedAt,
            windows: [],
            reason: "This engine exposes no usage endpoint.",
          },
    }],
  });
}
