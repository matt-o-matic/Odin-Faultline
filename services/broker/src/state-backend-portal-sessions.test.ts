import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import {
  authenticatePostgresPortalSession,
  renewPostgresPortalSession,
} from "./state-backend-portal-sessions.js";

describe("PostgreSQL portal session authentication", () => {
  it("authenticates with an atomic conditional update instead of a preflight row lock", async () => {
    const queries: string[] = [];
    const session = { sessionId: "session_fixture" };
    const membership = { membershipId: "membership_fixture", status: "active" };
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        return sql.includes("RETURNING sessions.document")
          ? { rows: [{ document: session, membership }] }
          : { rows: [] };
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const pool = {
      connect: async () => client,
    } as unknown as Pool;

    await expect(authenticatePostgresPortalSession(
      pool,
      "hash_fixture",
      "2026-08-14T18:30:00.000Z",
    )).resolves.toEqual({ session, membership });

    expect(queries.join("\n")).not.toContain("FOR UPDATE");
    expect(queries.filter((query) => query.includes(
      "UPDATE faultline_portal_sessions",
    ))).toHaveLength(1);
    expect(queries.at(-1)).toBe("COMMIT");
  });
});

describe("PostgreSQL portal session refresh", () => {
  it("atomically retires one session before inserting its replacement", async () => {
    const queries: string[] = [];
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        return sql.includes("RETURNING sessions.organization_id")
          ? { rows: [{
              organization_id: "org_alpha",
              membership: { membershipId: "membership_fixture" },
            }] }
          : { rows: [] };
      },
      release: () => undefined,
    } as unknown as PoolClient;
    const pool = {
      connect: async () => client,
    } as unknown as Pool;

    await expect(renewPostgresPortalSession(pool, {
      tokenHash: "hash_fixture",
      now: "2026-08-14T18:30:00.000Z",
      replacement: {
        sessionId: "session_replacement",
        organizationId: "org_alpha",
        membershipId: "membership_fixture",
      },
    })).resolves.toEqual({ membershipId: "membership_fixture" });

    expect(queries.filter((query) => query.includes(
      "UPDATE faultline_portal_sessions",
    ))).toHaveLength(1);
    expect(queries.filter((query) => query.includes(
      "INSERT INTO faultline_portal_sessions",
    ))).toHaveLength(1);
    expect(queries.join("\n")).not.toContain("LOCK TABLE");
    expect(queries.at(-1)).toBe("COMMIT");
  });
});
