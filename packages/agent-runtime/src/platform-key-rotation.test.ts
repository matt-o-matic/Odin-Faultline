import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentInventorySchema, CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID,
  agentDeviceKeyRotationProof, agentTokenProof,
} from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider, type KeyDescriptor, type PlatformCryptoProvider } from "@faultline/platform-crypto";
import { AgentRuntime, writeProvisionedAgentIdentity } from "./index.js";
import { writeIdentity } from "./identity-storage.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture(createdAt = "2020-01-01T00:00:00.000Z") {
  const directory = await mkdtemp(join(tmpdir(), "faultline-key-rotation-"));
  directories.push(directory);
  const identityPath = join(directory, "identity.json");
  const cryptoRoot = join(directory, "crypto");
  const createProvider = () => new SoftwarePlatformCryptoProvider(cryptoRoot, undefined, { storagePlatform: "linux" });
  const provider = createProvider();
  const initial = await provider.createKey("developer", "Original fixture key");
  const agent = AgentInventorySchema.parse({
    id: "dev_rotation", organizationId: DEFAULT_ORGANIZATION_ID, deviceId: "dvc_rotation",
    type: "developer", role: "developer", lifecycleState: "active", displayName: "Rotation fixture",
    platform: { os: "linux", architecture: "x64", version: "fixture" },
    capabilities: [{ id: "developer.status", version: 1 }], status: "active",
    enrolledAt: new Date().toISOString(), negotiatedContractVersion: CONTRACT_VERSION,
  });
  await writeProvisionedAgentIdentity(identityPath, { agent, key: { ...initial, createdAt } });
  const state = {
    mode: "accept" as "accept" | "lost-before" | "lost-after" | "reject",
    registered: initial as Pick<KeyDescriptor, "keyId" | "publicJwk">,
    tokenKeyIds: [] as string[],
    submittedKeyIds: [] as string[],
    submittedNonces: [] as string[],
    createCalls: 0,
    includeCurrentKeyId: true,
    reportedCurrentKeyId: undefined as string | undefined,
  };
  const access = new Map<string, string>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/agent-tokens") {
      const body = JSON.parse(String(init?.body));
      state.tokenKeyIds.push(body.keyId);
      if (body.keyId !== state.registered.keyId) return Response.json({}, { status: 401 });
      expect(verify("sha256", Buffer.from(agentTokenProof(body.agentId, body.timestamp, body.nonce, body.contractVersion)),
        createPublicKey({ key: state.registered.publicJwk, format: "jwk" }), Buffer.from(body.signature, "base64url"))).toBe(true);
      const token = `fixture-access-${state.tokenKeyIds.length}`;
      access.set(token, body.keyId);
      return Response.json({
        accessToken: token, expiresAt: new Date(Date.now() + 3600_000).toISOString(), negotiatedContractVersion: CONTRACT_VERSION,
        ...(state.includeCurrentKeyId ? { currentKeyId: state.reportedCurrentKeyId ?? state.registered.keyId } : {}),
      });
    }
    const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /u, "");
    if (!token || access.get(token) !== state.registered.keyId) return Response.json({}, { status: 401 });
    if (url.pathname === "/api/ping") return Response.json({ ok: true });
    if (url.pathname !== "/api/agent/device-key") throw new Error("Unexpected fixture request.");
    const body = JSON.parse(String(init?.body));
    state.submittedKeyIds.push(body.newKeyId);
    state.submittedNonces.push(body.nonce);
    const persisted = JSON.parse(await readFile(identityPath, "utf8"));
    expect(persisted.pendingSigningKey).toMatchObject({ signingKey: { keyId: body.newKeyId }, publicJwk: body.newPublicKeyJwk });
    expect(verify("sha256", Buffer.from(agentDeviceKeyRotationProof(body.agentId, body.timestamp, body.nonce, body.newPublicKeyJwk, body.contractVersion)),
      createPublicKey({ key: body.newPublicKeyJwk, format: "jwk" }), Buffer.from(body.newKeySignature, "base64url"))).toBe(true);
    if (state.mode === "lost-before") throw new Error("Fixture connection interrupted before acceptance.");
    if (state.mode === "reject") return Response.json({}, { status: 400 });
    state.registered = { keyId: body.newKeyId, publicJwk: body.newPublicKeyJwk };
    access.clear();
    if (state.mode === "lost-after") throw new Error("Fixture connection interrupted after acceptance.");
    return Response.json({ rotated: true });
  };
  const runtime = async (crypto?: PlatformCryptoProvider) => {
    const current = crypto ?? createProvider();
    const observed: PlatformCryptoProvider = {
      probe: () => current.probe(), sign: (id, challenge) => current.sign(id, challenge),
      deleteKey: (id) => current.deleteKey(id), bindingCommitment: (challenge) => current.bindingCommitment(challenge),
      createKey: async (scope, label) => { state.createCalls += 1; return current.createKey(scope, label); },
    };
    const value = new AgentRuntime({
      brokerUrl: "https://broker.test", agentType: "developer", capabilities: agent.capabilities,
      identityPath, platformCrypto: observed, fetch: fetcher,
    });
    await value.initialize();
    return value;
  };
  return { directory, identityPath, provider, initial, agent, state, runtime };
}

describe("durable endpoint key rotation", () => {
  it("recovers an accepted key after losing the response and restarting with the old key rejected", async () => {
    const value = await fixture();
    value.state.mode = "lost-after";
    await expect((await value.runtime()).rotateDeviceKeyIfDue()).rejects.toThrow("after acceptance");
    const staged = await readFile(value.identityPath, "utf8");
    expect(JSON.parse(staged)).toMatchObject({ signingKey: { keyId: value.initial.keyId }, pendingSigningKey: { signingKey: { keyId: value.state.registered.keyId } } });
    expect(staged).not.toContain('"d"');
    expect(staged).not.toContain("privateKey");
    const reconstructed = await value.runtime();
    expect((await reconstructed.authenticatedFetch("/api/ping")).ok).toBe(true);
    expect(reconstructed.inventory()).toMatchObject({ id: value.agent.id, deviceId: value.agent.deviceId });
    const recovered = JSON.parse(await readFile(value.identityPath, "utf8"));
    expect(recovered.signingKey.keyId).toBe(value.state.registered.keyId);
    expect(recovered.pendingSigningKey).toBeUndefined();
    expect(value.state.createCalls).toBe(1);
    expect(value.state.submittedKeyIds).toHaveLength(1);
    expect(value.state.tokenKeyIds).toEqual([value.initial.keyId, value.state.registered.keyId]);
    await expect(value.provider.sign(value.initial.keyId, "old key")).rejects.toThrow("not found");
    expect((await stat(value.identityPath)).mode & 0o777).toBe(0o600);
    expect((await readdir(value.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("continues with the old identity after rejection, then retries the same durable key", async () => {
    const value = await fixture();
    value.state.mode = "reject";
    await expect((await value.runtime()).rotateDeviceKeyIfDue()).rejects.toThrow("400");
    const first = JSON.parse(await readFile(value.identityPath, "utf8"));
    const restarted = await value.runtime();
    expect((await restarted.authenticatedFetch("/api/ping")).ok).toBe(true);
    await expect(value.provider.sign(value.initial.keyId, "retained old key")).resolves.toHaveProperty("signature");
    expect(JSON.parse(await readFile(value.identityPath, "utf8")).signingKey.keyId).toBe(value.initial.keyId);
    value.state.mode = "accept";
    expect(await restarted.rotateDeviceKeyIfDue()).toBe(true);
    expect(value.state.submittedKeyIds).toEqual([first.pendingSigningKey.signingKey.keyId, first.pendingSigningKey.signingKey.keyId]);
    expect(new Set(value.state.submittedNonces).size).toBe(2);
    expect(value.state.createCalls).toBe(1);
  });

  it("retains both keys when the Hub accepts an overlap key or cannot report its current key", async () => {
    const value = await fixture();
    value.state.mode = "lost-after";
    await expect((await value.runtime()).rotateDeviceKeyIfDue()).rejects.toThrow("after acceptance");
    value.state.reportedCurrentKeyId = "pkey_newer-fixture-key";
    await expect((await value.runtime()).authenticatedFetch("/api/ping")).rejects.toThrow("no longer the Hub's current key");
    value.state.includeCurrentKeyId = false;
    await expect((await value.runtime()).authenticatedFetch("/api/ping")).rejects.toThrow("Update the Hub");
    const saved = JSON.parse(await readFile(value.identityPath, "utf8"));
    expect(saved.signingKey.keyId).toBe(value.initial.keyId);
    expect(saved.pendingSigningKey.signingKey.keyId).toBe(value.state.registered.keyId);
    await expect(value.provider.sign(value.initial.keyId, "retained old key")).resolves.toHaveProperty("signature");
    await expect(value.provider.sign(value.state.registered.keyId, "retained pending key")).resolves.toHaveProperty("signature");
    expect(value.state.createCalls).toBe(1);
  });

  it("reuses a pending key after an interrupted request even if the ordinary age threshold has not elapsed", async () => {
    const value = await fixture(new Date().toISOString());
    value.state.mode = "lost-before";
    const first = await value.runtime();
    expect(await first.rotateDeviceKeyIfDue()).toBe(false);
    await expect(first.rotateDeviceKeyIfDue(0)).rejects.toThrow("before acceptance");
    value.state.mode = "accept";
    expect(await (await value.runtime()).rotateDeviceKeyIfDue()).toBe(true);
    expect(new Set(value.state.submittedKeyIds).size).toBe(1);
    expect(value.state.createCalls).toBe(1);
  });

  it("serializes concurrent rotation requests and preserves the 90-day schedule", async () => {
    const value = await fixture();
    const runtime = await value.runtime();
    expect(await Promise.all([runtime.rotateDeviceKeyIfDue(), runtime.rotateDeviceKeyIfDue(), runtime.rotateDeviceKeyIfDue()])).toEqual([true, false, false]);
    expect(value.state.createCalls).toBe(1);
    expect(value.state.submittedKeyIds).toHaveLength(1);
  });

  it("does not upgrade early automatically or accept a software fallback during explicit hardware upgrade", async () => {
    const value = await fixture(new Date().toISOString());
    const provider: PlatformCryptoProvider = {
      probe: async () => ({ available: true, assuranceLevel: "hardware_bound", provider: "macos_secure_enclave", hardwareBacked: true, detail: "Fixture capability only" }),
      createKey: (scope, label) => value.provider.createKey(scope, label),
      sign: (id, challenge) => value.provider.sign(id, challenge), deleteKey: (id) => value.provider.deleteKey(id),
      bindingCommitment: (challenge) => value.provider.bindingCommitment(challenge),
    };
    const runtime = await value.runtime(provider);
    expect(await runtime.rotateDeviceKeyIfDue()).toBe(false);
    expect(value.state.createCalls).toBe(0);
    await expect(runtime.upgradeHardwareKey()).rejects.toThrow("did not create a hardware-backed");
    expect(value.state.submittedKeyIds).toEqual([]);
    expect(JSON.parse(await readFile(value.identityPath, "utf8")).signingKey.keyId).toBe(value.initial.keyId);
    await expect(value.provider.sign(value.initial.keyId, "retained old key")).resolves.toHaveProperty("signature");
  });

  it("rejects explicit upgrade when hardware capability is unavailable", async () => {
    const value = await fixture(new Date().toISOString());
    await expect((await value.runtime()).upgradeHardwareKey()).rejects.toThrow("unavailable");
    expect(value.state.createCalls).toBe(0);
  });

  it("reports an explicit pending hardware upgrade as completed after recovering a lost response", async () => {
    const value = await fixture(new Date().toISOString());
    const provider: PlatformCryptoProvider = {
      probe: async () => ({ available: true, assuranceLevel: "hardware_bound", provider: "macos_secure_enclave", hardwareBacked: true, detail: "Fixture capability only" }),
      createKey: async (scope, label) => ({
        ...await value.provider.createKey(scope, label),
        assuranceLevel: "hardware_bound",
        assuranceEvidence: { provider: "macos_secure_enclave", hardwareBacked: true },
      }),
      sign: (id, challenge) => value.provider.sign(id, challenge), deleteKey: (id) => value.provider.deleteKey(id),
      bindingCommitment: (challenge) => value.provider.bindingCommitment(challenge),
    };
    value.state.mode = "lost-after";
    await expect((await value.runtime(provider)).upgradeHardwareKey()).rejects.toThrow("after acceptance");
    const reconstructed = await value.runtime(provider);
    expect(await reconstructed.upgradeHardwareKey()).toBe(true);
    expect(await reconstructed.upgradeHardwareKey()).toBe(false);
    expect(reconstructed.credentialProtection()).toMatchObject({ kind: "macos-secure-enclave", degraded: false });
    expect(value.state.createCalls).toBe(1);
    expect(reconstructed.inventory()).toMatchObject({ id: value.agent.id, deviceId: value.agent.deviceId });
  });

  it("orders concurrent durable identity writes and leaves no temporary files", async () => {
    const value = await fixture();
    const identity = JSON.parse(await readFile(value.identityPath, "utf8"));
    const writes: Promise<void>[] = [];
    for (let index = 0; index < 50; index += 1) {
      identity.sequence = index;
      writes.push(writeIdentity(value.identityPath, identity));
    }
    await Promise.all(writes);
    expect(JSON.parse(await readFile(value.identityPath, "utf8")).sequence).toBe(49);
    expect((await readdir(value.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
