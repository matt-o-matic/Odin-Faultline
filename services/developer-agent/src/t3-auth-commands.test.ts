import { describe, expect, it, vi } from "vitest";
import type { CommandRecord } from "@faultline/contracts";
import type { T3EngineAdapter } from "./t3-engine.js";
import { createT3AuthCommandHandler } from "./t3-auth-commands.js";
import * as recoveryModule from "./t3-auth-recovery.js";

function fixture(authenticated: boolean) {
  const events: string[] = [];
  const engine = {
    connectionSettings: { endpoint: "http://127.0.0.1:3773", accessTokenFile: "/tmp/unused-test-token" },
    invalidateAuthentication: () => { events.push("invalidate"); },
    accountReport: () => ({ accounts: [{ active: true, authenticated }] }),
    modelCatalog: () => ({ availability: "available", models: [{ available: true }] }),
  } as unknown as T3EngineAdapter;
  const refresh = vi.fn(async () => { events.push("refresh"); });
  const publish = vi.fn(async () => { events.push("publish"); });
  return { engine, refresh, publish, events };
}
const command = { envelope: { payload: { type: "developer.engine.auth.verify", data: {} } } } as CommandRecord;

describe("T3 auth command completion", () => {
  it("rediscovers the T3 data directory when automatic recovery is retried", async () => {
    const resolveDirectory = vi.spyOn(recoveryModule, "resolveT3AuthRecoveryBaseDir")
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce("/tmp/disposable-t3");
    const reconnect = vi.spyOn(recoveryModule.T3AuthRecovery.prototype, "reconnectAutomatically")
      .mockRejectedValueOnce(new recoveryModule.T3RecoveryError("automatic_requires_base_dir"))
      .mockResolvedValueOnce();
    try {
      const handle = createT3AuthCommandHandler({ ...fixture(true), agentId: () => "dev_test" });
      const reconnectCommand = { envelope: { payload: { type: "developer.engine.auth.reconnect", data: {} } } } as CommandRecord;
      expect(await handle(reconnectCommand)).toMatchObject({ state: "failed", result: { reasonCode: "automatic_requires_base_dir" } });
      expect(await handle(reconnectCommand)).toMatchObject({ state: "succeeded" });
      expect(resolveDirectory).toHaveBeenCalledTimes(2);
    } finally {
      resolveDirectory.mockRestore();
      reconnect.mockRestore();
    }
  });
  it("invalidates credentials and publishes refreshed state before reporting success", async () => {
    const options = fixture(true);
    const handle = createT3AuthCommandHandler({ ...options, agentId: () => "dev_test" });
    expect(await handle(command)).toMatchObject({ state: "succeeded" });
    expect(options.events).toEqual(["invalidate", "refresh", "publish"]);
  });

  it("reports failed authentication as failure even when the status probe completed", async () => {
    const options = fixture(false);
    const handle = createT3AuthCommandHandler({ ...options, agentId: () => "dev_test" });
    expect(await handle(command)).toMatchObject({ state: "failed", outcomeCode: "provider" });
    expect(options.publish).toHaveBeenCalledOnce();
  });

  it("requires a successful Hub observation report and hides arbitrary transport errors", async () => {
    const options = fixture(true);
    options.publish.mockRejectedValueOnce(new Error("secret-credential-value"));
    const handle = createT3AuthCommandHandler({ ...options, agentId: () => "dev_test" });
    const result = await handle(command);
    expect(result.state).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("secret-credential-value");
  });

  it("rejects duplicate recovery while an earlier verification is running", async () => {
    const options = fixture(true);
    let finish!: () => void;
    options.refresh.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const handle = createT3AuthCommandHandler({ ...options, agentId: () => "dev_test" });
    const first = handle(command);
    expect(await handle(command)).toMatchObject({ state: "rejected" });
    finish();
    expect(await first).toMatchObject({ state: "succeeded" });
  });
});
