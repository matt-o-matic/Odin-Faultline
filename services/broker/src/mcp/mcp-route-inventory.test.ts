import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MCP_ROUTE_ALLOWLIST } from "./bridge.js";
import { MCP_TOOLS } from "./register.js";

const routeDirectory = join(dirname(fileURLToPath(import.meta.url)), "..", "routes");
// Routes registered from a template inside a loop.
const templatedRoutes: Record<string, string[]> = {
  "/api/incidents/:id/${kind}": ["/api/incidents/:id/merge", "/api/incidents/:id/mark-duplicate"],
  "/api/incidents/:id/${relation}": ["/api/incidents/:id/duplicates", "/api/incidents/:id/combined"],
};

async function registeredRoutes(): Promise<Set<string>> {
  const files = (await readdir(routeDirectory)).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  const routes = new Set<string>();
  for (const file of files) {
    const content = await readFile(join(routeDirectory, file), "utf8");
    for (const match of content.matchAll(/app\.(get|post|put|patch|delete)\b(?:<[^(]*?>)?\(\s*["`]([^"`]+)["`]/gs)) {
      for (const path of templatedRoutes[match[2]!] ?? [match[2]!]) {
        routes.add(`${match[1]!.toUpperCase()} ${path}`);
      }
    }
  }
  return routes;
}

describe("MCP route allowlist", () => {
  it("names only registered routes, and every tool stays inside it", async () => {
    const routes = await registeredRoutes();
    expect(MCP_ROUTE_ALLOWLIST.filter((route) => !routes.has(route))).toEqual([]);
    for (const tool of MCP_TOOLS) {
      expect(tool.routes.filter((route) => !MCP_ROUTE_ALLOWLIST.includes(route)), tool.name).toEqual([]);
    }
    expect(new Set(MCP_TOOLS.map((tool) => tool.name)).size).toBe(MCP_TOOLS.length);
  });

  it("excludes destructive console-only, realtime, mobile, auth, and administration routes", () => {
    for (const excluded of [
      "DELETE /api/jobs/:id",
      "POST /api/jobs/:id/workspace/cleanup",
      "POST /api/jobs/queue/cleanup",
      "GET /api/stream",
      "GET /api/jobs/:id/t3-sync",
      "POST /api/mobile/devices",
      "POST /api/auth/logout",
      "PATCH /api/memberships/:id/roles",
      "POST /api/sessions/:sessionId/revoke",
      "POST /api/connected-apps/:grantId/revoke",
      "POST /api/commands",
      "POST /api/devices/:id/decommission",
    ]) expect(MCP_ROUTE_ALLOWLIST).not.toContain(excluded);
    expect(MCP_ROUTE_ALLOWLIST.some((route) => /\/(?:mobile|auth|stream|memberships|connected-apps)\b/.test(route))).toBe(false);
  });

  it("annotates every write with a required idempotency key and every read as read-only", () => {
    for (const tool of MCP_TOOLS) {
      const schema = tool.input.shape as Record<string, unknown>;
      if (tool.annotations.readOnlyHint) {
        expect(tool.annotations.destructiveHint, tool.name).toBe(false);
        expect(schema, tool.name).not.toHaveProperty("idempotencyKey");
      } else {
        expect(tool.scope, tool.name).toBe("faultline.write");
        expect(tool.input.safeParse({}).success, tool.name).toBe(false);
        expect(schema, tool.name).toHaveProperty("idempotencyKey");
      }
    }
  });
});
