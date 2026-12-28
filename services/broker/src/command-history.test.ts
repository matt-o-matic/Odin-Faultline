import { describe, expect, it } from "vitest";
import {
  CommandAttemptSchema,
  CommandHistoryQuerySchema,
  CommandRecordSchema,
  CONTRACT_VERSION,
  type CommandAttempt,
  type CommandRecord,
} from "@faultline/contracts";
import { commandHistoryPage, publicCommandRecord } from "./command-history.js";

describe("command history", () => {
  it("exposes a prepared public encryption key but rejects results containing private material", () => {
    const record = command("org_alpha", "cmd_prepare", "failed", "2026-07-24T12:00:00.000Z", "cor_alpha");
    record.state = "succeeded";
    record.envelope.type = "developer.engine.auth.prepare";
    record.envelope.payload = { type: "developer.engine.auth.prepare", data: {} };
    record.result = {
      sessionId: "00000000-0000-4000-8000-000000000000",
      expiresAt: "2026-07-24T12:05:00.000Z",
      publicKeyJwk: { kty: "RSA", n: "public-modulus", e: "AQAB", alg: "RSA-OAEP-256", ext: true, key_ops: ["wrapKey"] },
    };
    expect(publicCommandRecord(record).result).toEqual(record.result);
    record.result.publicKeyJwk = { ...record.result.publicKeyJwk as object, d: "private-material" };
    expect(JSON.stringify(publicCommandRecord(record))).not.toContain("private-material");
    expect(publicCommandRecord(record).result).not.toHaveProperty("publicKeyJwk");
    record.state = "failed";
    record.result = { reasonCode: "automatic_requires_base_dir", token: "must-not-appear" };
    expect(publicCommandRecord(record).result).toEqual({ reasonCode: "automatic_requires_base_dir" });
  });
  it("filters, paginates stably, and keeps attempts inside the tenant", () => {
    const alphaOne = command(
      "org_alpha",
      "cmd_alpha_one",
      "failed",
      "2026-07-24T12:00:00.000Z",
      "cor_alpha",
    );
    const alphaTwo = command(
      "org_alpha",
      "cmd_alpha_two",
      "failed",
      "2026-07-24T12:00:00.000Z",
      "cor_alpha",
    );
    const beta = command(
      "org_beta",
      "cmd_beta",
      "failed",
      "2026-07-24T13:00:00.000Z",
      "cor_alpha",
    );
    const page = commandHistoryPage(
      [alphaOne, beta, alphaTwo],
      [
        attempt("org_alpha", "cmd_alpha_two"),
        attempt("org_beta", "cmd_alpha_two"),
      ],
      "org_alpha",
      CommandHistoryQuerySchema.parse({
        page: 1,
        pageSize: 1,
        state: "failed",
        correlationId: "cor_alpha",
      }),
    );

    expect(page.total).toBe(2);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.command.envelope.commandId).toBe("cmd_alpha_two");
    expect(page.items[0]?.attempts).toHaveLength(1);
    expect(page.items[0]?.attempts[0]?.organizationId).toBe("org_alpha");
    expect(page.items[0]?.attempts[0]?.message)
      .toBe("authorization [REDACTED]");
    expect(page.items[0]?.command.message).toBe("token [REDACTED]");
    expect(page.items[0]?.command.result).toEqual({
      available: true,
      fields: ["diagnostic"],
    });
  });

  it("compares filtered timestamps by instant rather than offset text", () => {
    const page = commandHistoryPage(
      [command(
        "org_alpha",
        "cmd_alpha_one",
        "failed",
        "2026-07-24T12:00:00.000Z",
        "cor_alpha",
      )],
      [],
      "org_alpha",
      CommandHistoryQuerySchema.parse({
        page: 1,
        pageSize: 10,
        from: "2026-07-24T08:30:00.000-04:00",
      }),
    );

    expect(page.total).toBe(0);
    expect(CommandHistoryQuerySchema.safeParse({
      from: "2026-07-24T13:00:00.000Z",
      to: "2026-07-24T08:30:00.000-04:00",
    }).success).toBe(false);
  });
});

function command(
  organizationId: string,
  commandId: string,
  state: "failed",
  updatedAt: string,
  correlationId: string,
): CommandRecord {
  return CommandRecordSchema.parse({
    organizationId,
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId,
      organizationId,
      target: { kind: "agent", agentId: "dev_test" },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "oidc:test",
      requestedAt: "2026-07-24T11:00:00.000Z",
      idempotencyKey: `idempotency-${commandId}`,
      correlationId,
      traceId: `trace_${commandId}`,
      approvalIds: [],
    },
    state,
    attempts: 1,
    updatedAt,
    outcomeCode: "execution-failed",
    message: "token=must-not-appear",
    result: {
      diagnostic: "bounded",
      token: "must-not-appear",
    },
  });
}

function attempt(
  organizationId: string,
  commandId: string,
): CommandAttempt {
  return CommandAttemptSchema.parse({
    organizationId,
    commandId,
    attempt: 1,
    state: "failed",
    updatedAt: "2026-07-24T12:00:00.000Z",
    outcomeCode: "execution-failed",
    message: "authorization: bearer-must-not-appear",
  });
}
