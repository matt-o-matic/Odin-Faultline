import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rateLimitIdentity,
  rateLimitPolicy,
  RequestRateLimiter,
} from "./rate-limit.js";

describe("RequestRateLimiter", () => {
  afterEach(() => vi.useRealTimers());

  it("enforces a fixed window and resets at the next boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:00:00.000Z"));
    const limiter = new RequestRateLimiter();
    expect((await limiter.consume("actor", 2, 60_000)).allowed).toBe(true);
    expect((await limiter.consume("actor", 2, 60_000)).remaining).toBe(0);
    expect((await limiter.consume("actor", 2, 60_000)).allowed).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect((await limiter.consume("actor", 2, 60_000)).allowed).toBe(true);
  });

  it("keeps the liveness path independent from PostgreSQL rate-limit writes", () => {
    expect(rateLimitPolicy({
      method: "GET",
      url: "/health",
    } as never)).toBeUndefined();
    expect(rateLimitPolicy({
      method: "GET",
      url: "/api/incidents",
    } as never)).toMatchObject({
      bucket: "read",
      limit: 600,
    });
  });

  it("keys anonymous OAuth clients on the forwarded caller address, not supplied credentials", () => {
    const oauth = (ip: string, authorization?: string) => ({ method: "POST", url: "/oauth/token", ip: "172.18.0.1",
      headers: { "x-forwarded-for": `198.51.100.9, ${ip}`, ...(authorization ? { authorization } : {}) } }) as never;
    expect(rateLimitPolicy(oauth("203.0.113.5"))).toMatchObject({ bucket: "oauth", limit: 60 });
    expect(rateLimitIdentity(oauth("203.0.113.5", "Bearer one"))).toBe(rateLimitIdentity(oauth("203.0.113.5", "Bearer two")));
    expect(rateLimitIdentity(oauth("203.0.113.5"))).not.toBe(rateLimitIdentity(oauth("203.0.113.6")));
  });

  it("keeps station run traffic out of the interactive mutation budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T14:24:00.000Z"));
    const limiter = new RequestRateLimiter();
    const station = "credential:station";
    const consume = async (method: string, url: string) => {
      const policy = rateLimitPolicy({ method, url } as never)!;
      return limiter.consume(`${policy.bucket}:${station}`, policy.limit, policy.windowMs);
    };
    // Five concurrent T3 runs on one station produced about 140 job
    // updates in a minute; the 121st update used to fail the run.
    for (let index = 0; index < 140; index += 1) {
      expect((await consume("PATCH", `/api/agent/jobs/job_${index % 5}`)).allowed).toBe(true);
    }
    expect((await consume("PUT", "/api/agent/observed-state")).allowed).toBe(true);
    expect((await consume("POST", "/api/agent/jobs/leases")).allowed).toBe(true);
    expect(rateLimitPolicy({ method: "POST", url: "/api/incidents/inc_1/jobs" } as never))
      .toMatchObject({ bucket: "mutation", limit: 120 });
  });

  it("renews leases even after a station exhausts its run update budget", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T14:24:00.000Z"));
    const limiter = new RequestRateLimiter();
    const consume = async (method: string, url: string) => {
      const policy = rateLimitPolicy({ method, url } as never)!;
      return limiter.consume(`${policy.bucket}:credential:station`, policy.limit, policy.windowMs);
    };
    let throttled = false;
    for (let index = 0; index < 1_300; index += 1) {
      throttled ||= !(await consume("PATCH", "/api/agent/jobs/job_1")).allowed;
    }
    expect(throttled).toBe(true);
    expect((await consume("POST", "/api/agent/jobs/leases")).allowed).toBe(true);
    expect((await consume("POST", "/api/agent/session/heartbeat")).allowed).toBe(true);
  });

  it("isolates agent-token limits by endpoint behind a shared proxy", () => {
    const first = rateLimitIdentity({
      body: { agentId: "mon_first" },
      headers: {},
      ip: "172.19.0.1",
      url: "/api/agent-tokens",
    } as never);
    const second = rateLimitIdentity({
      body: { agentId: "dev_second" },
      headers: {},
      ip: "172.19.0.1",
      url: "/api/agent-tokens",
    } as never);
    expect(first).not.toBe(second);
  });
});
