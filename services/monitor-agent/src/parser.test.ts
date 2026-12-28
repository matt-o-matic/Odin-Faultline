import { describe, expect, it } from "vitest";
import { parseLogLine } from "./parser.js";

const context = {
  source: "pm2" as const,
  service: "orders",
  environment: "test",
  repository: { slug: "acme/orders" },
  occurredAt: "2026-07-21T20:00:00.000Z",
};

describe("parseLogLine", () => {
  it("extracts structured errors", () => {
    const parsed = parseLogLine(
      JSON.stringify({ level: "fatal", message: "Database connection failed", stack: "Error: failed\n at connect" }),
      context,
    );

    expect(parsed).toMatchObject({ severity: "critical", message: "Database connection failed" });
  });

  it("ignores routine output", () => {
    expect(parseLogLine("server listening on 3000", context)).toBeUndefined();
    expect(parseLogLine("Build complete: 0 errors, 0 failed checks", context)).toBeUndefined();
  });
});
