import { EngineAccountReportSchema } from "@faultline/contracts";
import { describe, expect, it } from "vitest";
import { engineHealth } from "./engine-health.js";

describe("engineHealth", () => {
  it("surfaces an active account's authentication failure reason", () => {
    const report = EngineAccountReportSchema.parse({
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
          reason: "Authenticate this provider in T3.",
        },
      }],
    });

    expect(engineHealth(report, "T3 unavailable")).toEqual({
      authenticated: false,
      detail: "Authenticate this provider in T3.",
    });
  });
});
