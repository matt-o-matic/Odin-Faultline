import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

/**
 * OAuth Client ID Metadata Documents: the client_id is an HTTPS URL whose
 * JSON document describes the client. Any client implementing the standard
 * may connect; the fetch itself is the attack surface, so it is HTTPS-only,
 * pinned to a public address after DNS resolution, size- and time-bounded,
 * never follows redirects, and is cached.
 */
export interface ClientMetadata {
  clientId: string;
  clientName?: string;
  clientUri?: string;
  redirectUris: string[];
}

export interface FetchedDocument {
  status: number;
  contentType?: string;
  cacheControl?: string;
  body: string;
}

export type MetadataFetcher = (url: URL) => Promise<FetchedDocument>;

export class ClientMetadataError extends Error {}

const maximumDocumentBytes = 16 * 1024;
const fetchTimeoutMilliseconds = 5_000;
const defaultCacheMilliseconds = 5 * 60_000;
const maximumCacheMilliseconds = 24 * 60 * 60_000;
const minimumCacheMilliseconds = 60_000;
const maximumCachedClients = 500;

export class ClientMetadataResolver {
  private readonly cache = new Map<string, { metadata: ClientMetadata; expiresAt: number }>();
  private readonly fetcher: MetadataFetcher;
  private readonly now: () => number;

  constructor(options: { fetcher?: MetadataFetcher; now?: () => number } = {}) {
    this.fetcher = options.fetcher ?? fetchPublicHttpsDocument;
    this.now = options.now ?? Date.now;
  }

  async resolve(clientId: string): Promise<ClientMetadata> {
    const url = clientIdUrl(clientId);
    if (!url) throw new ClientMetadataError("The client_id must be an HTTPS client metadata document URL.");
    const cached = this.cache.get(clientId);
    if (cached && cached.expiresAt > this.now()) return cached.metadata;
    let fetched: FetchedDocument;
    try {
      fetched = await this.fetcher(url);
    } catch (error) {
      throw error instanceof ClientMetadataError
        ? error
        : new ClientMetadataError("The client metadata document could not be retrieved.");
    }
    if (fetched.status !== 200) {
      throw new ClientMetadataError("The client metadata document could not be retrieved.");
    }
    if (fetched.contentType && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(fetched.contentType)) {
      throw new ClientMetadataError("The client metadata document must be JSON.");
    }
    const metadata = validateClientMetadata(clientId, fetched.body);
    if (this.cache.size >= maximumCachedClients) this.cache.clear();
    this.cache.set(clientId, {
      metadata,
      expiresAt: this.now() + cacheLifetime(fetched.cacheControl),
    });
    return metadata;
  }
}

/**
 * ChatGPT's document lists ["none", "private_key_jwt"] in its plural method list
 * while its legacy singular preference is "private_key_jwt"; this server
 * negotiates "none" with PKCE whenever the client offers it.
 */
function supportsPublicClientAuth(metadata: Record<string, unknown>): boolean {
  if (metadata.token_endpoint_auth_method === "none") return true;
  return ["token_endpoint_auth_methods", "token_endpoint_auth_methods_supported"].some((field) => {
    const methods = metadata[field];
    return Array.isArray(methods) && methods.includes("none");
  });
}

/** A client_id must be an HTTPS URL with a path, no credentials, query, fragment, or dot segments. */
export function clientIdUrl(value: string): URL | undefined {
  if (value.length > 2_048 || /[\u0000- \u007f]/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:"
    || url.username
    || url.password
    || url.search
    || url.hash
    || (url.port && url.port !== "443")
    || url.pathname === "/"
    || url.href !== value
    || value.split("?")[0]!.split("/").slice(3).some((segment) => segment === "." || segment === "..")) {
    return undefined;
  }
  return url;
}

export function validateClientMetadata(clientId: string, body: string): ClientMetadata {
  let document: unknown;
  try {
    document = JSON.parse(body);
  } catch {
    throw new ClientMetadataError("The client metadata document is not valid JSON.");
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new ClientMetadataError("The client metadata document must be a JSON object.");
  }
  const metadata = document as Record<string, unknown>;
  if (metadata.client_id !== clientId) {
    throw new ClientMetadataError("The client metadata document's client_id must equal its URL.");
  }
  if (!supportsPublicClientAuth(metadata)) {
    throw new ClientMetadataError("Only public clients with token_endpoint_auth_method \"none\" are supported.");
  }
  if ("client_secret" in metadata || "client_secret_expires_at" in metadata) {
    throw new ClientMetadataError("A client metadata document must not contain a client secret.");
  }
  if (metadata.grant_types !== undefined
    && (!Array.isArray(metadata.grant_types) || !metadata.grant_types.includes("authorization_code"))) {
    throw new ClientMetadataError("The client must support the authorization_code grant.");
  }
  if (metadata.response_types !== undefined
    && (!Array.isArray(metadata.response_types) || !metadata.response_types.includes("code"))) {
    throw new ClientMetadataError("The client must support the code response type.");
  }
  const redirectUris = metadata.redirect_uris;
  if (!Array.isArray(redirectUris)
    || redirectUris.length < 1
    || redirectUris.length > 20
    || !redirectUris.every((uri) => typeof uri === "string" && redirectUriAllowed(uri))) {
    throw new ClientMetadataError("The client metadata document must list valid redirect_uris.");
  }
  return {
    clientId,
    clientName: boundedText(metadata.client_name, 200),
    clientUri: typeof metadata.client_uri === "string" && /^https:\/\//.test(metadata.client_uri)
      ? boundedText(metadata.client_uri, 2_048)
      : undefined,
    redirectUris: redirectUris as string[],
  };
}

/** Redirects must be absolute HTTPS URLs, or loopback HTTP for native clients. */
export function redirectUriAllowed(value: string): boolean {
  if (value.length > 2_048) return false;
  try {
    const url = new URL(value);
    if (url.hash || url.username || url.password) return false;
    return url.protocol === "https:"
      || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname));
  } catch {
    return false;
  }
}

// Separate lists: an IPv6 rule such as ::ffff:0:0/96 would otherwise match
// every IPv4 address checked against the same BlockList.
const blockedIpv4 = new BlockList();
const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blockedIpv4.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48],
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7],
  ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blockedIpv6.addSubnet(network, prefix, "ipv6");

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address, "ipv4");
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (mapped) return isPublicAddress(mapped);
    return !blockedIpv6.check(address, "ipv6");
  }
  return false;
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** Resolves the host and refuses to connect unless every address is public. */
function publicOnlyLookup(
  hostname: string,
  options: { all?: boolean },
  callback: LookupCallback,
): void {
  dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (!addresses.length || !addresses.every((entry) => isPublicAddress(entry.address))) {
      return callback(Object.assign(new Error("Client metadata host is not publicly routable."), {
        code: "EADDRNOTAVAIL",
      }), []);
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

export const fetchPublicHttpsDocument: MetadataFetcher = (url) => {
  if (url.protocol !== "https:") {
    return Promise.reject(new ClientMetadataError("Client metadata must be fetched over HTTPS."));
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && !isPublicAddress(url.hostname.replace(/^\[|\]$/g, ""))) {
    return Promise.reject(new ClientMetadataError("Client metadata host is not publicly routable."));
  }
  return new Promise<FetchedDocument>((resolve, reject) => {
    const request = httpsRequest(url, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": "Faultline-MCP-Authorization/1" },
      lookup: publicOnlyLookup as never,
      timeout: fetchTimeoutMilliseconds,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maximumDocumentBytes) {
          request.destroy(new ClientMetadataError("The client metadata document is too large."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        contentType: header(response.headers["content-type"]),
        cacheControl: header(response.headers["cache-control"]),
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    const deadline = setTimeout(() => request.destroy(new Error("Client metadata request timed out.")), fetchTimeoutMilliseconds);
    deadline.unref();
    request.on("close", () => clearTimeout(deadline));
    request.on("timeout", () => request.destroy(new Error("Client metadata request timed out.")));
    request.on("error", reject);
    request.end();
  });
};

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function cacheLifetime(cacheControl: string | undefined): number {
  if (cacheControl && /\bno-store\b|\bno-cache\b/i.test(cacheControl)) return minimumCacheMilliseconds;
  const maxAge = Number(/\bmax-age=(\d{1,9})\b/i.exec(cacheControl ?? "")?.[1]);
  if (!Number.isFinite(maxAge)) return defaultCacheMilliseconds;
  return Math.min(maximumCacheMilliseconds, Math.max(minimumCacheMilliseconds, maxAge * 1_000));
}

function boundedText(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return trimmed ? trimmed.slice(0, maximum) : undefined;
}
