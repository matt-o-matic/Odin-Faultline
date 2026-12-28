import { createHash } from "node:crypto";
import { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { POSTGRES_IDLE_POOL_OPTIONS } from "./postgres-pool.js";

interface BucketState { windowStart: number; hits: number }

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

/**
 * Fixed-window request limiter. PostgreSQL is authoritative in fabric mode so
 * limits remain effective across horizontally scaled broker processes; local
 * compatibility mode uses a bounded in-memory map.
 */
export class RequestRateLimiter {
  private readonly memory = new Map<string, BucketState>();
  private readonly pool?: Pool;
  private databaseConsumes = 0;

  constructor(databaseUrl?: string) {
    if (databaseUrl) this.pool = new Pool({ connectionString: databaseUrl, max: 3, ...POSTGRES_IDLE_POOL_OPTIONS });
  }

  async initialize(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS faultline_rate_limits (
        bucket_key text PRIMARY KEY,
        window_start bigint NOT NULL,
        hits integer NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await this.pool.query("DELETE FROM faultline_rate_limits WHERE updated_at < now() - interval '24 hours'");
  }

  async consume(key: string, limit: number, windowMs: number): Promise<RateLimitDecision> {
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
    let hits: number;
    if (this.pool) {
      const result = await this.pool.query<{ hits: number }>(`
        INSERT INTO faultline_rate_limits (bucket_key, window_start, hits)
        VALUES ($1, $2, 1)
        ON CONFLICT (bucket_key) DO UPDATE SET
          window_start = CASE WHEN faultline_rate_limits.window_start = EXCLUDED.window_start THEN faultline_rate_limits.window_start ELSE EXCLUDED.window_start END,
          hits = CASE WHEN faultline_rate_limits.window_start = EXCLUDED.window_start THEN faultline_rate_limits.hits + 1 ELSE 1 END,
          updated_at = now()
        RETURNING hits
      `, [key, windowStart]);
      hits = result.rows[0]?.hits ?? limit + 1;
      this.databaseConsumes += 1;
      if (this.databaseConsumes % 10_000 === 0) {
        await this.pool.query("DELETE FROM faultline_rate_limits WHERE updated_at < now() - interval '24 hours'");
      }
    } else {
      const prior = this.memory.get(key);
      const next = prior?.windowStart === windowStart ? { windowStart, hits: prior.hits + 1 } : { windowStart, hits: 1 };
      this.memory.set(key, next);
      hits = next.hits;
      if (this.memory.size > 20_000) this.pruneMemory(windowStart - windowMs);
    }
    return {
      allowed: hits <= limit,
      limit,
      remaining: Math.max(0, limit - hits),
      resetAt: windowStart + windowMs,
    };
  }

  async close(): Promise<void> { await this.pool?.end(); }

  private pruneMemory(cutoff: number): void {
    for (const [key, state] of this.memory) if (state.windowStart < cutoff) this.memory.delete(key);
  }
}

export function rateLimitPolicy(request: FastifyRequest): {
  bucket: string;
  limit: number;
  windowMs: number;
} | undefined {
  const path = request.url.split("?", 1)[0] ?? request.url;
  if (path === "/health") return undefined;
  if (path.startsWith("/oauth/")) return { bucket: "oauth", limit: 60, windowMs: 60_000 };
  if (["/api/auth/login", "/api/auth/setup", "/api/agent-enrollment", "/api/agent-tokens"].includes(path)) {
    return { bucket: "authentication", limit: 20, windowMs: 60_000 };
  }
  // Lease renewals and heartbeats prove a station is alive. They get their
  // own bucket so a station's run traffic can never starve them into an
  // expired lease.
  if (path === "/api/agent/jobs/leases" || path === "/api/agent/session/heartbeat") {
    return { bucket: "agent-liveness", limit: 120, windowMs: 60_000 };
  }
  if (path.startsWith("/api/agent/events/") || path === "/api/agent/artifacts") {
    return { bucket: "agent-ingress", limit: 240, windowMs: 60_000 };
  }
  const mutation = request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS";
  // A station publishes every engine activity and progress checkpoint for
  // each concurrent run, which far exceeds an interactive client's budget.
  if (mutation && path.startsWith("/api/agent/")) {
    return { bucket: "agent-mutation", limit: 1_200, windowMs: 60_000 };
  }
  if (mutation) {
    return { bucket: "mutation", limit: 120, windowMs: 60_000 };
  }
  return { bucket: "read", limit: 600, windowMs: 60_000 };
}

export function rateLimitIdentity(request: FastifyRequest): string {
  const path = request.url.split("?", 1)[0] ?? request.url;
  const body = request.body;
  const agentId = path === "/api/agent-tokens"
    && body !== null
    && typeof body === "object"
    && "agentId" in body
    && typeof body.agentId === "string"
    && /^(?:dev|mon)_[A-Za-z0-9._-]{1,156}$/.test(body.agentId)
      ? body.agentId
      : undefined;
  // OAuth clients are anonymous public clients, so a supplied credential is no identity:
  // key them on the caller's address, which Apache appends last to X-Forwarded-For.
  if (path.startsWith("/oauth/")) {
    return createHash("sha256").update(`oauth:${forwardedClientAddress(request)}`).digest("hex").slice(0, 32);
  }
  const authorization = request.headers.authorization;
  const cookie = request.headers.cookie;
  const credential = authorization || cookie;
  const source = agentId
    ? `agent:${agentId}`
    : credential
      ? `credential:${credential}`
      : `ip:${request.ip}`;
  return createHash("sha256").update(source).digest("hex").slice(0, 32);
}

function forwardedClientAddress(request: FastifyRequest): string {
  const forwarded = request.headers["x-forwarded-for"];
  const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded ?? "").split(",").at(-1)?.trim();
  return last || request.ip;
}
