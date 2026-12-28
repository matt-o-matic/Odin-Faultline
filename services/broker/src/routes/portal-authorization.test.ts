import {
  readFile,
  readdir,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PortalPermissionSchema } from "@faultline/contracts";
import {
  describe,
  expect,
  it,
} from "vitest";

const routeDirectory = dirname(fileURLToPath(import.meta.url));
const explicitNonPortalRoutes = new Map<string, string>([
  ["GET /api/ingestion/odin/:organizationId/:sourceId", "odin-project-credential"],
  ["GET /api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/resolution", "odin-project-credential"],
  ["POST /api/ingestion/odin/:organizationId/:sourceId/reports", "odin-project-credential"],
  ["POST /api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/reopenings", "odin-project-credential"],
  ["GET /health", "public-health"],
  ["GET /api/auth/session", "authentication"],
  ["GET /api/mobile/auth/config", "authentication"],
  ["POST /api/auth/setup", "authentication"],
  ["POST /api/auth/login", "authentication"],
  ["GET /api/auth/oidc/start", "authentication"],
  ["GET /api/auth/oidc/callback", "authentication"],
  ["POST /api/auth/logout", "authentication"],
  ["POST /api/device-enrollment/begin", "setup-credential"],
  ["POST /api/device-enrollment/:id/prove", "setup-credential"],
  ["POST /api/device-enrollment/:id/renew", "setup-credential"],
  ["PUT /api/device-enrollment/:id/steps/:step", "setup-credential"],
  ["POST /api/device-enrollment/:id/finalize", "setup-credential"],
  ["POST /api/device-enrollment/:id/cancel", "setup-credential"],
  ["POST /api/device-enrollment/:id/binding-cancel", "device-key-proof"],
  ["POST /api/agent-enrollment", "enrollment-credential"],
  ["POST /api/agent-tokens", "device-key-proof"],
  ["POST /api/agent/device-key", "device-key-proof"],
  ["POST /api/device-self-decommission", "device-key-proof"],
  ["POST /api/device-hardware-upgrades", "device-key-proof"],
  ["POST /api/device-hardware-upgrades/status", "device-key-proof"],
  [
    "GET /releases/:agentType/:platform/:architecture/:version/:file",
    "immutable-signed-release",
  ],
  [
    "GET /releases/device-update/:platform/:architecture/:version/:file",
    "immutable-signed-release",
  ],
]);

describe("broker route authorization inventory", () => {
  it("classifies every route and uses named permissions instead of local roles", async () => {
    const routes = await routeCalls();
    const classified = routes.map((route) => ({
      ...route,
      classification: classify(route),
    }));
    expect(
      classified.filter((route) => !route.classification),
      "Every route must declare portal, agent, internal, setup, auth, or public release authentication.",
    ).toEqual([]);
    expect(new Set(classified.map((route) => route.key)).size)
      .toBe(classified.length);

    const portalRoutes = classified.filter(
      (route) => route.classification === "portal-permission",
    );
    expect(portalRoutes.length).toBeGreaterThan(40);
    for (const route of portalRoutes) {
      expect(route.text).not.toMatch(
        /requirePortal(?:Permission|Mutation)\s*\([^)]*"(?:tenant-admin|operator|approver|viewer)"/s,
      );
      for (const permission of permissionArguments(route.text)) {
        expect(
          PortalPermissionSchema.safeParse(permission).success,
          `${route.key} uses unknown portal permission ${permission}`,
        ).toBe(true);
      }
    }
  });
});

interface RouteCall {
  key: string;
  text: string;
  file: string;
}

async function routeCalls(): Promise<RouteCall[]> {
  const routeFiles = (await readdir(routeDirectory))
    .filter((name) => name.endsWith(".ts")
      && !name.endsWith(".test.ts"))
    .map((name) => join(routeDirectory, name));
  const files = [
    join(routeDirectory, "..", "index.ts"),
    ...routeFiles,
  ];
  const routes: RouteCall[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    routes.push(...extractRouteCalls(content, file));
  }
  return routes.sort((left, right) => left.key.localeCompare(right.key));
}

function extractRouteCalls(
  content: string,
  file: string,
): RouteCall[] {
  const routes: RouteCall[] = [];
  const pattern = /app\.(get|post|put|patch|delete)\b/g;
  for (const match of content.matchAll(pattern)) {
    const method = match[1]!;
    const start = match.index;
    const open = callOpeningParenthesis(
      content,
      start + match[0].length,
    );
    if (open < 0) continue;
    const pathStart = nextNonWhitespace(content, open + 1);
    if (content[pathStart] !== "\"") continue;
    const pathEnd = quotedStringEnd(content, pathStart);
    if (pathEnd < 0) continue;
    const end = callClosingParenthesis(content, open);
    if (end < 0) continue;
    routes.push({
      key: `${method.toUpperCase()} ${content.slice(
        pathStart + 1,
        pathEnd,
      )}`,
      text: content.slice(start, end + 1),
      file,
    });
  }
  return routes;
}

function callOpeningParenthesis(
  content: string,
  offset: number,
): number {
  let angleDepth = 0;
  for (let index = offset; index < content.length; index += 1) {
    const character = content[index];
    if (character === "<") angleDepth += 1;
    if (character === ">") angleDepth = Math.max(0, angleDepth - 1);
    if (character === "(" && angleDepth === 0) return index;
    if (character === ";" || character === "\n\n") return -1;
  }
  return -1;
}

function nextNonWhitespace(content: string, offset: number): number {
  let index = offset;
  while (/\s/.test(content[index] ?? "")) index += 1;
  return index;
}

function quotedStringEnd(content: string, start: number): number {
  for (let index = start + 1; index < content.length; index += 1) {
    if (content[index] === "\\" && index + 1 < content.length) {
      index += 1;
      continue;
    }
    if (content[index] === "\"") return index;
  }
  return -1;
}

function callClosingParenthesis(
  content: string,
  open: number,
): number {
  let depth = 1;
  let quote: "\"" | "'" | "`" | undefined;
  let lineComment = false;
  let blockComment = false;
  for (let index = open + 1; index < content.length; index += 1) {
    const character = content[index]!;
    const next = content[index + 1];
    if (lineComment) {
      if (character === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === "\\") {
        index += 1;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "(") depth += 1;
    if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function classify(route: RouteCall): string | undefined {
  if (/requirePortal(?:Permission|Mutation)\s*\(/.test(route.text)
    || /preHandler:\s*requireReleaseView/.test(route.text)) {
    return "portal-permission";
  }
  if (/preHandler:\s*require(?:Compatibility)?Internal/.test(route.text)
    || /preHandler:\s*(?:input\.)?requireRoutingAnalysis/.test(route.text)) {
    return "internal-service";
  }
  if (/(?:authenticatedAgent|authenticatedDeveloper)\s*\(/.test(route.text)
    || /preHandler:\s*authenticateWebSocketAgent/.test(route.text)) {
    return "agent-identity";
  }
  return explicitNonPortalRoutes.get(route.key);
}

function permissionArguments(text: string): string[] {
  return [...text.matchAll(
    /requirePortal(?:Permission|Mutation)\s*\(([\s\S]*?)\)/g,
  )].flatMap((match) =>
    [...match[1]!.matchAll(/"([^"]+)"/g)].map(
      (permission) => permission[1]!,
    ));
}
