import { realpath, readFile, stat } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import type { FastifyInstance } from "fastify";

const contentTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const reservedPrefixes = ["/api", "/health", "/metrics", "/releases"];

export async function registerPortalStatic(app: FastifyInstance, configuredRoot: string | undefined): Promise<void> {
  if (!configuredRoot?.trim()) return;
  const root = await realpath(resolve(configuredRoot));
  const indexPath = await safeRegularFile(root, resolve(root, "index.html"));
  if (!indexPath) throw new Error(`FAULTLINE_PORTAL_ROOT does not contain a regular index.html: ${root}`);

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = safePathname(request.raw.url);
    if (!pathname || reservedPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      return reply.code(404).send({ error: "Route not found" });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return reply.code(404).send({ error: "Route not found" });
    }

    const requested = pathname === "/" ? indexPath : await safeRegularFile(root, resolve(root, pathname.slice(1)));
    const selected = requested ?? (looksLikeClientRoute(pathname) ? indexPath : undefined);
    if (!selected) return reply.code(404).send({ error: "Asset not found" });

    const body = await readFile(selected);
    const isIndex = selected === indexPath;
    reply
      .type(contentTypes[extname(selected).toLowerCase()] ?? "application/octet-stream")
      .header("cache-control", isIndex ? "no-cache" : "public, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("referrer-policy", "same-origin");
    return request.method === "HEAD" ? reply.send() : reply.send(body);
  });
}

async function safeRegularFile(root: string, candidate: string): Promise<string | undefined> {
  const relativePath = relative(root, candidate);
  if (relativePath.startsWith("..") || resolve(root, relativePath) !== candidate) return undefined;
  const info = await stat(candidate).catch(() => undefined);
  if (!info?.isFile()) return undefined;
  const canonical = await realpath(candidate).catch(() => undefined);
  if (!canonical) return undefined;
  const canonicalRelative = relative(root, canonical);
  return canonicalRelative.startsWith("..") ? undefined : canonical;
}

function safePathname(rawUrl: string | undefined): string | undefined {
  try {
    return decodeURIComponent(new URL(rawUrl ?? "/", "http://faultline.invalid").pathname);
  } catch {
    return undefined;
  }
}

function looksLikeClientRoute(pathname: string): boolean {
  const finalSegment = pathname.split("/").at(-1) ?? "";
  return !finalSegment.includes(".");
}
