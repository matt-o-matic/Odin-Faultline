import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { PORTS } from "@faultline/contracts";
import { isBrokerProxyPath } from "./route-policy.js";

const port = Number(process.env.FAULTLINE_PORTAL_PORT ?? PORTS.console);
const host = process.env.FAULTLINE_PORTAL_HOST ?? "0.0.0.0";
const broker = new URL(process.env.FAULTLINE_BROKER_URL ?? `http://127.0.0.1:${PORTS.broker}`);
const projectRoot = resolve(process.env.FAULTLINE_PROJECT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
const staticRoot = resolve(projectRoot, process.env.FAULTLINE_PORTAL_STATIC_ROOT ?? "apps/console/dist");

const server = createServer(async (incoming, response) => {
  try {
    setSecurityHeaders(response);
    const url = new URL(incoming.url ?? "/", `http://${incoming.headers.host ?? "localhost"}`);
    if (url.pathname === "/health") return json(response, 200, { service: "portal-host", status: "online", port, broker: broker.origin, now: new Date().toISOString() });
    if (isBrokerProxyPath(url.pathname)) return proxy(incoming, response, url);
    if (incoming.method !== "GET" && incoming.method !== "HEAD") return json(response, 405, { error: "Method not allowed" });
    return serveStatic(response, url.pathname, incoming.method === "HEAD");
  } catch (error) {
    if (!response.headersSent) json(response, 500, { error: error instanceof Error ? error.message : "Portal host failure" });
    else response.destroy(error instanceof Error ? error : undefined);
  }
});

server.requestTimeout = 0;
server.headersTimeout = 65_000;
server.keepAliveTimeout = 60_000;
server.listen(port, host, () => process.stdout.write(`Faultline portal listening on http://${host}:${port}\n`));

function proxy(incoming: IncomingMessage, response: ServerResponse, url: URL): void {
  const transport = broker.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = { ...incoming.headers, host: broker.host, "x-forwarded-host": incoming.headers.host ?? "", "x-forwarded-proto": process.env.FAULTLINE_PUBLIC_PROTOCOL ?? "http" };
  const outbound = transport({ protocol: broker.protocol, hostname: broker.hostname, port: broker.port, method: incoming.method, path: `${url.pathname}${url.search}`, headers }, (proxied) => {
    response.writeHead(proxied.statusCode ?? 502, proxied.headers);
    proxied.pipe(response);
  });
  outbound.on("error", () => { if (!response.headersSent) json(response, 502, { error: "Broker is unavailable" }); else response.destroy(); });
  incoming.on("aborted", () => outbound.destroy());
  incoming.pipe(outbound);
}

async function serveStatic(response: ServerResponse, pathname: string, head: boolean): Promise<void> {
  const relative = decodeURIComponent(pathname).replace(/^\/+/, "");
  const candidate = resolve(staticRoot, relative || "index.html");
  const fromStaticRoot = relativePath(staticRoot, candidate);
  if (fromStaticRoot === ".." || fromStaticRoot.startsWith(`..${sep}`) || isAbsolute(fromStaticRoot)) return json(response, 400, { error: "Unsafe path" });
  let file = candidate;
  try {
    const metadata = await stat(file);
    if (!metadata.isFile()) file = resolve(staticRoot, "index.html");
  } catch {
    file = resolve(staticRoot, "index.html");
  }
  const metadata = await stat(file);
  response.statusCode = 200;
  response.setHeader("content-type", contentType(file));
  response.setHeader("content-length", String(metadata.size));
  response.setHeader("cache-control", file.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
  if (head) { response.end(); return; }
  await pipeline(createReadStream(file), response);
}

function relativePath(root: string, candidate: string): string {
  return relative(resolve(root), resolve(candidate));
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const value = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(value) });
  response.end(value);
}

function contentType(file: string): string {
  return ({ ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json; charset=utf-8", ".woff2": "font/woff2" } as Record<string, string>)[extname(file).toLowerCase()] ?? "application/octet-stream";
}
