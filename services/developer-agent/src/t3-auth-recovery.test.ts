import { spawn, type SpawnOptions } from "node:child_process";
import { webcrypto } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { T3AuthRecovery, resolveT3AuthRecoveryBaseDir, runT3AuthCommand, type T3ManualAuthSession } from "./t3-auth-recovery.js";

const directories: string[] = [];
const recoveries: T3AuthRecovery[] = [];
afterEach(async () => {
  for (const recovery of recoveries.splice(0)) recovery.dispose();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(verifyToken = vi.fn(async (_token: string) => {})) {
  const directory = await mkdtemp(join(tmpdir(), "faultline-t3-auth-"));
  directories.push(directory);
  const accessTokenFile = join(directory, "credential");
  await writeFile(accessTokenFile, "original-token", { mode: 0o600 });
  const options = { endpoint: "http://127.0.0.1:3773", accessTokenFile, baseDir: directory, verifyToken };
  const recovery = new T3AuthRecovery(options);
  recoveries.push(recovery);
  return { directory, accessTokenFile, recovery, options, verifyToken };
}

async function encrypt(session: T3ManualAuthSession, token: string, agentId = "agent_fixture") {
  const rsa = await webcrypto.subtle.importKey("jwk", session.publicKeyJwk, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
  const aes = await webcrypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await webcrypto.subtle.encrypt({
    name: "AES-GCM", iv,
    additionalData: new TextEncoder().encode(`faultline:t3-auth:${agentId}:${session.sessionId}`),
  }, aes, new TextEncoder().encode(token));
  const wrapped = await webcrypto.subtle.wrapKey("raw", aes, rsa, "RSA-OAEP");
  return {
    sessionId: session.sessionId,
    wrappedKey: Buffer.from(wrapped).toString("base64url"),
    iv: Buffer.from(iv).toString("base64url"),
    ciphertext: Buffer.from(ciphertext).toString("base64url"),
  };
}

describe("T3 credential recovery", () => {
  it("discovers the default data directory only when bounded local runtime metadata identifies the configured endpoint", async () => {
    const { directory } = await fixture();
    await mkdir(join(directory, "userdata"));
    const metadata = join(directory, "userdata", "server-runtime.json");
    const runtime = { version: 1, origin: "http://127.0.0.1:3773", pid: process.pid };
    await writeFile(metadata, JSON.stringify(runtime));
    await expect(resolveT3AuthRecoveryBaseDir(runtime.origin, undefined, directory)).resolves.toBe(directory);
    await expect(resolveT3AuthRecoveryBaseDir("http://127.0.0.1:4773", undefined, directory)).resolves.toBeUndefined();
    await expect(resolveT3AuthRecoveryBaseDir(`${runtime.origin}/different`, undefined, directory)).resolves.toBeUndefined();
    await writeFile(metadata, "x".repeat(4097));
    await expect(resolveT3AuthRecoveryBaseDir(runtime.origin, undefined, directory)).resolves.toBeUndefined();
    await rm(metadata);
    await writeFile(join(directory, "runtime"), JSON.stringify(runtime));
    await symlink(join(directory, "runtime"), metadata);
    await expect(resolveT3AuthRecoveryBaseDir(runtime.origin, undefined, directory)).resolves.toBeUndefined();
  });

  it("accepts browser-compatible encryption once, verifies before saving, and restricts file permissions", async () => {
    const state = await fixture();
    state.verifyToken.mockImplementation(async (token) => {
      expect(token).toBe("replacement-secret");
      expect(await readFile(state.accessTokenFile, "utf8")).toBe("original-token");
    });
    const session = await state.recovery.beginManualSession("agent_fixture");
    expect(session.publicKeyJwk).not.toHaveProperty("d");
    const payload = await encrypt(session, "replacement-secret");
    expect(JSON.stringify(payload)).not.toContain("replacement-secret");
    await state.recovery.submitManualToken("agent_fixture", payload);
    expect(await readFile(state.accessTokenFile, "utf8")).toBe("replacement-secret\n");
    expect((await stat(state.accessTokenFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(state.directory)).toEqual(["credential"]);
    await expect(state.recovery.submitManualToken("agent_fixture", payload)).rejects.toThrow("invalid or expired");
    expect(state.verifyToken).toHaveBeenCalledTimes(1);
  });

  it("preserves the previous credential and hides verifier errors when candidate authentication fails", async () => {
    const state = await fixture(vi.fn(async () => { throw new Error("provider echoed replacement-secret"); }));
    const payload = await encrypt(await state.recovery.beginManualSession("agent_fixture"), "replacement-secret");
    await expect(state.recovery.submitManualToken("agent_fixture", payload)).rejects.toThrow("The saved credential was not changed");
    expect(await readFile(state.accessTokenFile, "utf8")).toBe("original-token");
    expect(await readdir(state.directory)).toEqual(["credential"]);
  });

  it("rejects a session on another agent and rejects mismatched authenticated data", async () => {
    const { recovery, verifyToken } = await fixture();
    const session = await recovery.beginManualSession("agent_fixture");
    const payload = await encrypt(session, "secret", "wrong_agent");
    await expect(recovery.submitManualToken("wrong_agent", payload)).rejects.toThrow("invalid or expired");
    await expect(recovery.submitManualToken("agent_fixture", payload)).rejects.toThrow("encrypted token could not be accepted");
    await expect(recovery.submitManualToken("agent_fixture", payload)).rejects.toThrow("invalid or expired");
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("expires manual sessions and replaces previous sessions", async () => {
    const { options, verifyToken } = await fixture();
    let now = Date.now();
    const recovery = new T3AuthRecovery({ ...options, now: () => now });
    recoveries.push(recovery);
    const first = await encrypt(await recovery.beginManualSession("agent_fixture"), "secret");
    const second = await encrypt(await recovery.beginManualSession("agent_fixture"), "secret");
    await expect(recovery.submitManualToken("agent_fixture", first)).rejects.toThrow("invalid or expired");
    now += 5 * 60_000;
    await expect(recovery.submitManualToken("agent_fixture", second)).rejects.toThrow("session expired");
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("bounds encrypted payloads and consumes a tampered submission", async () => {
    const { recovery, verifyToken } = await fixture();
    const payload = await encrypt(await recovery.beginManualSession("agent_fixture"), "secret");
    await expect(recovery.submitManualToken("agent_fixture", { ...payload, ciphertext: "A".repeat(6000) })).rejects.toThrow("encrypted token");
    await expect(recovery.submitManualToken("agent_fixture", payload)).rejects.toThrow("invalid or expired");
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it("serializes recovery, uses fixed offline npx arguments, and verifies generated tokens", async () => {
    const { options, accessTokenFile } = await fixture();
    let finish!: (value: string) => void;
    const runCommand = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const recovery = new T3AuthRecovery({ ...options, runCommand });
    recoveries.push(recovery);
    const pending = recovery.reconnectAutomatically();
    await expect(recovery.reconnectAutomatically()).rejects.toThrow("already in progress");
    await expect(recovery.beginManualSession("agent_fixture")).rejects.toThrow("already in progress");
    expect(runCommand).toHaveBeenCalledWith([
      "--offline", "--yes", "--package=t3@0.0.38", "t3", "auth", "session", "issue", "--base-dir", options.baseDir, "--token-only",
    ]);
    finish("generated-fixture-token\n");
    await pending;
    expect(options.verifyToken).toHaveBeenCalledWith("generated-fixture-token");
    expect(await readFile(accessTokenFile, "utf8")).toBe("generated-fixture-token\n");
  });

  it("does not issue against a remote instance or an unknown local data directory", async () => {
    const { options } = await fixture();
    const runCommand = vi.fn(async () => "secret");
    const remote = new T3AuthRecovery({ ...options, endpoint: "https://other.example.test", runCommand });
    const unknown = new T3AuthRecovery({ ...options, baseDir: undefined, runCommand });
    await expect(remote.reconnectAutomatically()).rejects.toThrow("local T3 endpoint");
    await expect(unknown.reconnectAutomatically()).rejects.toThrow("authRecoveryBaseDir");
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("does not expose command output on failure or accept malformed token output", async () => {
    const { options, accessTokenFile } = await fixture();
    const runCommand = vi.fn(async (): Promise<string> => { throw new Error("stdout=top-secret"); });
    const recovery = new T3AuthRecovery({ ...options, runCommand });
    recoveries.push(recovery);
    await expect(recovery.reconnectAutomatically()).rejects.toThrow(/^T3 could not issue an access token\./);
    runCommand.mockImplementation(async () => "a\nb");
    await expect(recovery.reconnectAutomatically()).rejects.toThrow("invalid");
    expect(await readFile(accessTokenFile, "utf8")).toBe("original-token");
  });

  it("refuses to replace a symlink and cleans up temporary files", async () => {
    const state = await fixture();
    const alias = join(state.directory, "alias");
    await symlink(state.accessTokenFile, alias);
    const recovery = new T3AuthRecovery({ ...state.options, accessTokenFile: alias, runCommand: async () => "secret" });
    recoveries.push(recovery);
    await expect(recovery.reconnectAutomatically()).rejects.toThrow("could not be saved");
    expect(await readFile(state.accessTokenFile, "utf8")).toBe("original-token");
    expect((await readdir(state.directory)).sort()).toEqual(["alias", "credential"]);
  });
});

describe("T3 auth subprocess resource limits", () => {
  it("captures stdout privately with fixed argv and no inherited provider secrets", async () => {
    let command: string | undefined;
    let args: readonly string[] | undefined;
    const launch = (file: string, argv: string[], options: SpawnOptions) => {
      command = file;
      args = argv;
      expect(options?.env?.OPENAI_API_KEY).toBeUndefined();
      expect(options?.env?.npm_config_offline).toBe("true");
      return spawn(process.execPath, ["-e", 'process.stdout.write("fixture-token")'], options);
    };
    await expect(runT3AuthCommand(["fixture"], { launch })).resolves.toBe("fixture-token");
    expect(command).toBe("npx");
    expect(args).toEqual(["fixture"]);
  });

  it("terminates a timed-out child process without leaking its output", async () => {
    let pid: number | undefined;
    const launch = (_file: string, _argv: string[], options: SpawnOptions) => {
      const child = spawn(process.execPath, ["-e", 'process.stdout.write("secret"); setInterval(() => {}, 1000)'], options);
      pid = child.pid;
      return child;
    };
    await expect(runT3AuthCommand([], { launch, timeoutMs: 100 })).rejects.toThrow(/^T3 credential issuance failed\.$/);
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("terminates excessive output and never includes stderr in failures", async () => {
    const launch = (_file: string, _argv: string[], options: SpawnOptions) => spawn(process.execPath, [
      "-e", 'process.stderr.write("secret".repeat(1000)); setInterval(() => {}, 1000)',
    ], options);
    await expect(runT3AuthCommand([], { launch })).rejects.toThrow(/^T3 credential issuance failed\.$/);
  });

  it("kills a descendant that ignores termination after the npx parent exits", async () => {
    const { directory } = await fixture();
    const pidFile = join(directory, "descendant-pid");
    const launch = (_file: string, _argv: string[], options: SpawnOptions) => spawn(process.execPath, [
      "-e", `
        const { spawn } = require("node:child_process");
        const { writeFileSync } = require("node:fs");
        const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
        writeFileSync(process.argv[1], String(child.pid));
        setInterval(() => {}, 1000);
      `, pidFile,
    ], options);
    await expect(runT3AuthCommand([], { launch, timeoutMs: 300 })).rejects.toThrow("issuance failed");
    const pid = Number(await readFile(pidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000, interval: 20 });
  });
});
