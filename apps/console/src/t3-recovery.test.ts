import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptT3Token, runT3Command, tokenSession, type T3TokenSession } from "./t3-recovery.js";
import { request } from "./api.js";

vi.mock("./api.js", () => ({ request: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe("T3 token delivery", () => {
  it("encrypts for the Device key and binds the token to the agent and session", async () => {
    const keys = await webcrypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["wrapKey", "unwrapKey"]);
    const publicKeyJwk = await webcrypto.subtle.exportKey("jwk", keys.publicKey);
    const session = { sessionId: "00000000-0000-4000-8000-000000000001", expiresAt: new Date(Date.now() + 60_000).toISOString(), publicKeyJwk } as T3TokenSession;
    const result = await encryptT3Token("agent-123", session, "private-test-token");
    expect(JSON.stringify(result)).not.toContain("private-test-token");
    const key = await webcrypto.subtle.unwrapKey("raw", Buffer.from(result.wrappedKey, "base64url"),
      keys.privateKey, "RSA-OAEP", { name: "AES-GCM" }, false, ["decrypt"]);
    const parameters = { name: "AES-GCM", iv: Buffer.from(result.iv, "base64url"),
      additionalData: new TextEncoder().encode(`faultline:t3-auth:agent-123:${session.sessionId}`) };
    const plaintext = await webcrypto.subtle.decrypt(parameters, key, Buffer.from(result.ciphertext, "base64url"));
    expect(new TextDecoder().decode(plaintext)).toBe("private-test-token");
    await expect(webcrypto.subtle.decrypt({ ...parameters,
      additionalData: new TextEncoder().encode(`faultline:t3-auth:other-agent:${session.sessionId}`),
    }, key, Buffer.from(result.ciphertext, "base64url"))).rejects.toThrow();
  });

  it("rejects expired and malformed prepare responses", () => {
    expect(() => tokenSession({ sessionId: "00000000-0000-4000-8000-000000000001", expiresAt: "2000-01-01T00:00:00Z", publicKeyJwk: { kty: "RSA", n: "n", e: "e" } })).toThrow("The token-entry session expired. Start token entry again.");
    expect(() => tokenSession({ sessionId: "s", expiresAt: new Date(Date.now() + 60_000).toISOString() })).toThrow(/invalid/);
  });
});

describe("T3 command polling", () => {
  it("waits for a verified terminal result rather than treating queueing as success", async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValueOnce({ state: "queued", envelope: { commandId: "cmd_test" } })
      .mockResolvedValueOnce({ state: "running", envelope: { commandId: "cmd_test" } })
      .mockResolvedValueOnce({ state: "succeeded", envelope: { commandId: "cmd_test" } });
    const progress = vi.fn();
    const result = runT3Command("agent", { type: "developer.engine.auth.verify", data: {} }, new AbortController().signal, progress);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await result).state).toBe("succeeded");
    expect(progress.mock.calls.flat()).toEqual(["Queued. Waiting for the Device…", "Checking T3 connection…"]);
  });

  it("stops polling when the recovery panel closes", async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValue({ state: "queued", envelope: { commandId: "cmd_test" } });
    const controller = new AbortController();
    const result = runT3Command("agent", { type: "developer.engine.auth.verify", data: {} }, controller.signal, () => undefined);
    const assertion = expect(result).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await assertion;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not accept a failed verification", async () => {
    vi.mocked(request).mockResolvedValue({ state: "failed", message: "Authentication rejected", envelope: { commandId: "cmd_test" } });
    await expect(runT3Command("agent", { type: "developer.engine.auth.verify", data: {} }, new AbortController().signal, () => undefined)).rejects.toThrow("T3 recovery did not complete");
  });

  it("shows only the contract's safe message for a recognized failure code", async () => {
    vi.mocked(request).mockResolvedValue({ state: "failed", message: "private-test-token", result: { reasonCode: "automatic_requires_local" }, envelope: { commandId: "cmd_test" } });
    await expect(runT3Command("agent", { type: "developer.engine.auth.reconnect", data: {} }, new AbortController().signal, () => undefined)).rejects.toThrow("Automatic reconnection requires a local T3 endpoint. Enter an access token instead.");
  });

  it("discards unknown reason codes and arbitrary server error messages", async () => {
    vi.mocked(request).mockResolvedValue({ state: "failed", message: "private-test-token", result: { reasonCode: "private-test-token" }, envelope: { commandId: "cmd_test" } });
    await expect(runT3Command("agent", { type: "developer.engine.auth.verify", data: {} }, new AbortController().signal, () => undefined)).rejects.toThrow("T3 recovery did not complete. Check that T3 is running, then try again.");
  });

  it("bounds waiting for an offline Device to three minutes", async () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), milliseconds);
      return controller.signal;
    });
    vi.mocked(request).mockResolvedValue({ state: "queued", envelope: { commandId: "cmd_test" } });
    const result = runT3Command("agent", { type: "developer.engine.auth.verify", data: {} }, new AbortController().signal, () => undefined);
    const assertion = expect(result).rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(180_000);
    await assertion;
    expect(request).toHaveBeenCalledTimes(180);
  });
});
