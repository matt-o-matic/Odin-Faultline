import { describe, expect, it } from "vitest";
import { EngineAccountReportSchema } from "@faultline/contracts";
import { EngineLimitPublisher } from "./engine-limit-publisher.js";

describe("engine limit snapshot retention", () => {
  it("deduplicates per adapter instead of dropping simultaneous reports", async () => {
    const operationKeys: string[] = [];
    const publisher = new EngineLimitPublisher(async (_path, init) => {
      const body = JSON.parse(String(init?.body)) as {
        operationKey: string;
      };
      operationKeys.push(body.operationKey);
      return Response.json({ id: `art_${operationKeys.length}` }, {
        status: 201,
      });
    }, "agt_developer");
    const codex = accountReport();
    const claude = EngineAccountReportSchema.parse({
      ...codex,
      adapterId: "claude-code",
      adapterLabel: "Claude Code",
    });

    expect(await publisher.publish(codex)).toBe(true);
    expect(await publisher.publish(claude)).toBe(true);
    expect(await publisher.publish(codex)).toBe(false);
    expect(operationKeys).toEqual([
      `agt_developer:engine-limit:codex:${codex.observedAt}`,
      `agt_developer:engine-limit:claude-code:${claude.observedAt}`,
    ]);
  });

  it("does not upload in compatibility mode and never turns broker failure into an engine failure", async () => {
    let attempts = 0;
    const unavailable = new EngineLimitPublisher(async () => {
      attempts += 1;
      throw new Error("broker offline");
    }, "agt_developer");
    const compatibility = new EngineLimitPublisher(async () => {
      attempts += 1;
      return new Response(null, { status: 201 });
    });

    expect(await unavailable.publish(accountReport())).toBe(false);
    expect(await compatibility.publish(accountReport())).toBe(false);
    expect(attempts).toBe(1);
  });
});

function accountReport() {
  return EngineAccountReportSchema.parse({
    adapterId: "codex",
    adapterLabel: "Codex",
    supportsLimitReporting: true,
    observedAt: "2026-07-22T19:45:00.000Z",
    accounts: [{
      id: "acct_test",
      provider: "codex",
      label: "Linked account",
      active: true,
      authenticated: true,
      limits: {
        availability: "available",
        source: "app-server",
        collectedAt: "2026-07-22T19:45:00.000Z",
        windows: [{ id: "codex.primary", label: "Codex · Primary", usedPercent: 42, resetsAt: "2026-07-22T20:45:00.000Z" }],
      },
    }],
  });
}
