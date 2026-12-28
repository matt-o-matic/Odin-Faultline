import { createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { AGENT_TRANSPORT_VERSION, AgentInventorySchema, CONTRACT_VERSION, DEFAULT_ORGANIZATION_ID, RepositoryDesiredStateSchema, SUPPORTED_CONTRACT_VERSIONS, agentTokenProof, type AgentInventory, type CommandRecord } from "@faultline/contracts";
import { SoftwarePlatformCryptoProvider } from "@faultline/platform-crypto";
import {
  AgentRuntime,
  commandRejection,
  validateDesiredState,
  writeProvisionedAgentIdentity,
} from "./index.js";
import type {
  DeviceCredentialStore,
  ProtectedDeviceSecret,
} from "./credential-store.js";

const temporaryDirectories: string[] = [];
const testCredentialStore: DeviceCredentialStore = {
  protect: async (_account, secret) => ({ kind: "restricted-file", value: secret }),
  reveal: async (secret: ProtectedDeviceSecret) => {
    if (secret.kind !== "restricted-file") {
      throw new Error("Test credential storage received an unexpected secret kind.");
    }
    return secret.value;
  },
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AgentRuntime", () => {
  it("lets a caller-controlled download finish past the former request limit and still cancel", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-download-deadline-"));
    temporaryDirectories.push(directory);
    const provider = new SoftwarePlatformCryptoProvider(join(directory, "crypto"), undefined, { storagePlatform: "linux" });
    const identityPath = join(directory, "identity.json");
    await writeProvisionedAgentIdentity(identityPath, {
      agent: AgentInventorySchema.parse({ ...testAgent("active"), deviceId: "dvc_download", role: "developer", lifecycleState: "active" }),
      key: await provider.createKey("developer", "Download test"),
    });
    const deadlines: Array<{ milliseconds: number; controller: AbortController }> = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      deadlines.push({ milliseconds, controller });
      return controller.signal;
    });
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let requestSignal: AbortSignal | null | undefined;
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test", agentType: "developer", capabilities: [], identityPath, platformCrypto: provider,
      fetch: async (input, init) => {
        if (new URL(String(input)).pathname === "/api/agent-tokens") {
          return json({ accessToken: "agent_download_access_token_long_enough", expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), negotiatedContractVersion: CONTRACT_VERSION });
        }
        requestSignal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(new TextEncoder().encode("first chunk"));
            requestSignal?.addEventListener("abort", () => controller.error(requestSignal?.reason), { once: true });
          },
        }));
      },
    });
    await runtime.initialize();
    const caller = new AbortController();
    const response = await runtime.authenticatedFetch("/releases/device-candidate/test", { signal: caller.signal });
    const body = response.text().then((text) => ({ text }), (error: unknown) => ({ error }));
    for (const deadline of deadlines.filter(({ milliseconds }) => milliseconds <= 30 * 1_000)) {
      deadline.controller.abort(new Error("Former request deadline"));
    }
    if (!requestSignal?.aborted) {
      stream.enqueue(new TextEncoder().encode("; last chunk"));
      stream.close();
    }
    expect(await body).toEqual({ text: "first chunk; last chunk" });

    const cancelled = await runtime.authenticatedFetch("/releases/device-candidate/test", { signal: caller.signal });
    const cancelledBody = expect(cancelled.text()).rejects.toThrow("Operator cancelled download");
    caller.abort(new Error("Operator cancelled download"));
    await cancelledBody;

    const stopped = await runtime.authenticatedFetch("/releases/device-candidate/test");
    const stoppedBody = expect(stopped.text()).rejects.toThrow("Agent runtime stopped");
    runtime.stop();
    await stoppedBody;
  });

  it("abandons a WebSocket that never confirms session authority", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-agent-runtime-session-timeout-",
    ));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const provider = new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto"),
      undefined,
      { storagePlatform: "linux" },
    );
    const key = await provider.createKey(
      "developer",
      "Provisioned developer endpoint",
    );
    await writeProvisionedAgentIdentity(identityPath, {
      agent: AgentInventorySchema.parse({
        ...testAgent("active"),
        deviceId: "dvc_runtime-session-timeout",
        role: "developer",
        lifecycleState: "active",
      }),
      key,
    });
    const server = new WebSocketServer({ port: 0 });
    await once(server, "listening");
    server.on("connection", () => undefined);
    const address = server.address();
    if (typeof address === "string" || !address) {
      throw new Error("WebSocket test server did not bind a TCP port.");
    }
    const runtime = new AgentRuntime({
      brokerUrl: `http://127.0.0.1:${address.port}`,
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      fetch: async (input) => {
        const url = new URL(
          typeof input === "string"
            ? input
            : input instanceof URL ? input : input.url,
        );
        if (url.pathname === "/api/agent-tokens") {
          return json({
            accessToken: "agent_test_access_token_long_enough",
            expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
            negotiatedContractVersion: CONTRACT_VERSION,
          });
        }
        throw new Error(`Unexpected request ${url.pathname}`);
      },
      platformCrypto: provider,
      sessionAuthorityTimeoutMs: 50,
    });
    await runtime.initialize();
    let observedError: unknown;
    let resolveError!: () => void;
    const errorObserved = new Promise<void>((resolvePromise) => {
      resolveError = resolvePromise;
    });
    const running = runtime.run(
      async () => ({ state: "succeeded" }),
      (error) => {
        observedError = error;
        resolveError();
      },
    );

    await errorObserved;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    expect(observedError).toMatchObject({
      message: "Agent WebSocket session authority confirmation timed out.",
    });
    expect(runtime.connectionState()).toMatchObject({
      state: "reconnecting",
      reconnects: 1,
    });

    runtime.stop();
    await running;
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  });

  it("refreshes persisted capabilities and reports them before command transport", async () => {
    const directory = await mkdtemp(join(
      tmpdir(),
      "faultline-agent-runtime-capabilities-",
    ));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    let observed: Record<string, unknown> | undefined;
    const capabilities = [
      { id: "developer.investigation.revalidate", version: 1 },
      { id: "developer.status", version: 1 },
    ];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL ? input : input.url,
      );
      if (url.pathname === "/api/agent-enrollment") {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          supportedContractVersions: [...SUPPORTED_CONTRACT_VERSIONS],
        });
        return json({
          agent: {
            ...testAgent("pending"),
            supportedContractVersions: [1],
            negotiatedContractVersion: 1,
          },
        }, 201);
      }
      if (url.pathname === "/api/agent-tokens") {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          contractVersion: 1,
        });
        return json({
          accessToken: "agent_test_access_token_long_enough",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          negotiatedContractVersion: 1,
        });
      }
      if (url.pathname === "/api/agent/observed-state") {
        expect(new Headers(init?.headers).get("x-faultline-contract-version"))
          .toBe("1");
        observed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return json(observed);
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities,
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      fetch: fetcher,
      credentialStore: testCredentialStore,
    });

    await expect(runtime.initialize()).resolves.toMatchObject({
      capabilities,
    });
    await runtime.reportObservedState({ activeCommands: [] });

    expect(observed).toMatchObject({ capabilities });
    expect(JSON.parse(await readFile(identityPath, "utf8")))
      .toMatchObject({ agent: { capabilities } });
  });

  it("authenticates and rotates a provisioned P-256 endpoint without persisting private key material", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-platform-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const provider = new SoftwarePlatformCryptoProvider(
      join(directory, "platform-crypto"),
      undefined,
      { storagePlatform: "linux" },
    );
    const initialKey = await provider.createKey("developer", "Provisioned developer endpoint");
    const agent = AgentInventorySchema.parse({
      ...testAgent("active"),
      deviceId: "dvc_runtime-platform",
      role: "developer",
      lifecycleState: "active",
    });
    await writeProvisionedAgentIdentity(identityPath, {
      agent,
      key: { ...initialKey, createdAt: "2020-01-01T00:00:00.000Z" },
    });

    let tokenRequests = 0;
    let rotatedKeyId: string | undefined;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (url.pathname === "/api/agent-tokens") {
        tokenRequests += 1;
        const body = JSON.parse(String(init?.body)) as {
          agentId: `dev_${string}`;
          transportVersion: number;
          timestamp: string;
          nonce: string;
          signature: string;
          algorithm: string;
          keyId: string;
        };
        expect(body.transportVersion).toBe(AGENT_TRANSPORT_VERSION);
        expect(body.algorithm).toBe("ES256");
        expect(body.keyId).toBe(initialKey.keyId);
        expect(verify(
          "sha256",
          Buffer.from(agentTokenProof(body.agentId, body.timestamp, body.nonce)),
          createPublicKey({ key: initialKey.publicJwk, format: "jwk" }),
          Buffer.from(body.signature, "base64url"),
        )).toBe(true);
        return json({
          accessToken: "agent_test_access_token_long_enough",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          negotiatedContractVersion: CONTRACT_VERSION,
        });
      }
      if (url.pathname === "/api/ping") return json({ ok: true });
      if (url.pathname === "/api/agent/device-key") {
        const body = JSON.parse(String(init?.body)) as {
          agentId: `dev_${string}`;
          timestamp: string;
          nonce: string;
          newPublicKeyJwk: JsonWebKey & Record<string, unknown>;
          newKeySignature: string;
          newKeyAlgorithm: string;
          newKeyId: string;
        };
        rotatedKeyId = body.newKeyId;
        expect(body.newKeyAlgorithm).toBe("ES256");
        expect(verify(
          "sha256",
          Buffer.from([
            CONTRACT_VERSION,
            "rotate-device-key",
            body.agentId,
            body.timestamp,
            body.nonce,
            [body.newPublicKeyJwk.kty, body.newPublicKeyJwk.crv, body.newPublicKeyJwk.x].join(":"),
          ].join("\n")),
          createPublicKey({ key: body.newPublicKeyJwk, format: "jwk" }),
          Buffer.from(body.newKeySignature, "base64url"),
        )).toBe(true);
        return json({ rotated: true });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities: agent.capabilities,
      identityPath,
      fetch: fetcher,
      platformCrypto: provider,
    });
    await runtime.initialize();

    const responses = await Promise.all([
      runtime.authenticatedFetch("/api/ping"),
      runtime.authenticatedFetch("/api/ping"),
    ]);
    expect(responses.every((response) => response.ok)).toBe(true);
    expect(await runtime.rotateDeviceKeyIfDue()).toBe(true);
    expect(tokenRequests).toBe(1);
    expect(rotatedKeyId).toMatch(/^pkey_/);
    await expect(provider.sign(initialKey.keyId, "old-key-check")).rejects.toThrow(/not found/i);

    const persisted = await readFile(identityPath, "utf8");
    expect(persisted).toContain(rotatedKeyId);
    expect(persisted).not.toContain('"d"');
    expect(persisted).not.toContain("privateKey");
  });

  it("enrolls once, proves possession of its device key, and executes typed commands idempotently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    let publicKeyJwk: JsonWebKey | undefined;
    const transitions: string[] = [];
    const command = testCommand();
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (url.pathname === "/api/agent-enrollment") {
        const body = JSON.parse(String(init?.body)) as { publicKeyJwk: JsonWebKey };
        publicKeyJwk = body.publicKeyJwk;
        return json({ agent: testAgent("pending") }, 201);
      }
      if (url.pathname === "/api/agent-tokens") {
        const body = JSON.parse(String(init?.body)) as { agentId: string; timestamp: string; nonce: string; signature: string };
        expect(verify(
          null,
          Buffer.from(agentTokenProof(body.agentId as `dev_${string}`, body.timestamp, body.nonce)),
          createPublicKey({ key: publicKeyJwk!, format: "jwk" }),
          Buffer.from(body.signature, "base64url"),
        )).toBe(true);
        return json({ accessToken: "agent_test_access_token_long_enough", expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), negotiatedContractVersion: CONTRACT_VERSION });
      }
      if (url.pathname.startsWith("/api/agent/commands/")) {
        const body = JSON.parse(String(init?.body)) as { state: string };
        transitions.push(body.state);
        return json({ ...command, state: body.state });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      fetch: fetcher,
      credentialStore: testCredentialStore,
    });
    await runtime.initialize();
    const queuedRuntime = runtime as unknown as {
      activeSessionId: string;
      enqueueCommand(record: CommandRecord): Promise<void>;
      drainPendingCommands(
        handler: () => Promise<{ state: "succeeded"; message: string }>,
      ): Promise<void>;
    };
    queuedRuntime.activeSessionId = `ses_${"s".repeat(24)}`;
    await queuedRuntime.enqueueCommand(command);
    expect(await readFile(identityPath, "utf8")).toContain(
      '"pendingCommands": [',
    );
    await queuedRuntime.drainPendingCommands(async () => ({
      state: "succeeded",
      message: "Reported",
    }));

    expect(transitions).toEqual(["acknowledged", "running", "succeeded"]);
    const persisted = await readFile(identityPath, "utf8");
    expect(persisted).toContain(command.envelope.commandId);
    expect(persisted).not.toContain("enroll_a_secure_single_use_token_value");
    if (process.platform === "win32") {
      expect(persisted).toContain("windows-dpapi");
      expect(persisted).not.toContain("privateKeyJwk");
    }
  });

  it("replays a locally journaled terminal result without repeating the handler after a reporting failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-replay-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const command = testCommand();
    let handlerCalls = 0;
    let terminalReports = 0;
    const transitions: string[] = [];
    const commonFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (url.pathname === "/api/agent-enrollment") return json({ agent: testAgent("pending") }, 201);
      if (url.pathname === "/api/agent-tokens") return json({ accessToken: "agent_test_access_token_long_enough", expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), negotiatedContractVersion: CONTRACT_VERSION });
      if (url.pathname.startsWith("/api/agent/commands/")) {
        const body = JSON.parse(String(init?.body)) as { state: string };
        transitions.push(body.state);
        if (body.state === "succeeded") {
          terminalReports += 1;
          if (terminalReports === 1) return json({ error: "simulated disconnect" }, 503);
        }
        return json({ ...command, state: body.state });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const options = {
      brokerUrl: "https://broker.test",
      agentType: "developer" as const,
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      fetch: commonFetch,
      credentialStore: testCredentialStore,
    };
    const first = new AgentRuntime(options);
    await first.initialize();
    const executeFirst = first as unknown as { execute(record: CommandRecord, handler: () => Promise<{ state: "succeeded" }>): Promise<void> };
    await expect(executeFirst.execute(command, async () => { handlerCalls += 1; return { state: "succeeded" }; })).rejects.toThrow(/rejected command state/i);

    const second = new AgentRuntime({ ...options, enrollmentToken: undefined });
    await second.initialize();
    const executeSecond = second as unknown as { execute(record: CommandRecord, handler: () => Promise<{ state: "succeeded" }>): Promise<void> };
    await executeSecond.execute(command, async () => { handlerCalls += 1; return { state: "succeeded" }; });

    expect(handlerCalls).toBe(1);
    expect(terminalReports).toBe(2);
    expect(transitions).toEqual([
      "acknowledged",
      "running",
      "succeeded",
      "succeeded",
    ]);
  });

  it("drains a locally journaled command after the broker has deleted it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-deleted-command-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const command = testCommand();
    let handlerCalls = 0;
    let terminalReports = 0;
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (url.pathname === "/api/agent-enrollment") return json({ agent: testAgent("pending") }, 201);
      if (url.pathname === "/api/agent-tokens") {
        return json({
          accessToken: "agent_test_access_token_long_enough",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          negotiatedContractVersion: CONTRACT_VERSION,
        });
      }
      if (url.pathname.startsWith("/api/agent/commands/")) {
        const body = JSON.parse(String(init?.body)) as { state: string };
        if (body.state === "succeeded") {
          terminalReports += 1;
          return terminalReports === 1
            ? json({ error: "simulated disconnect" }, 503)
            : json({ error: "Command not found." }, 404);
        }
        return json({ ...command, state: body.state });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const options = {
      brokerUrl: "https://broker.test",
      agentType: "developer" as const,
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      fetch: fetcher,
      credentialStore: testCredentialStore,
    };
    const first = new AgentRuntime(options);
    await first.initialize();
    const executeFirst = first as unknown as {
      execute(record: CommandRecord, handler: () => Promise<{ state: "succeeded" }>): Promise<void>;
    };
    await expect(executeFirst.execute(command, async () => {
      handlerCalls += 1;
      return { state: "succeeded" };
    })).rejects.toThrow(/rejected command state/i);

    const second = new AgentRuntime({ ...options, enrollmentToken: undefined });
    await second.initialize();
    const replay = second as unknown as {
      enqueueCommand(record: CommandRecord): Promise<void>;
      drainPendingCommands(handler: () => Promise<{ state: "succeeded" }>): Promise<void>;
    };
    await replay.enqueueCommand(command);
    await replay.drainPendingCommands(async () => {
      handlerCalls += 1;
      return { state: "succeeded" };
    });

    expect(handlerCalls).toBe(1);
    expect(terminalReports).toBe(2);
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toMatchObject({
      pendingCommands: [],
    });
  });

  it.each([204, 404])("does not execute a retired persisted command after a %s response", async (status) => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-retired-command-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const command = testCommand();
    let handlerCalls = 0;
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      credentialStore: testCredentialStore,
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
        if (url.pathname === "/api/agent-enrollment") return json({ agent: testAgent("pending") }, 201);
        if (url.pathname === "/api/agent-tokens") {
          return json({ accessToken: "agent_test_access_token_long_enough", expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(), negotiatedContractVersion: CONTRACT_VERSION });
        }
        if (url.pathname.startsWith("/api/agent/commands/")) {
          return new Response(null, { status });
        }
        throw new Error(`Unexpected request ${url.pathname}`);
      },
    });
    await runtime.initialize();
    const replay = runtime as unknown as {
      enqueueCommand(record: CommandRecord): Promise<void>;
      drainPendingCommands(handler: () => Promise<{ state: "succeeded" }>): Promise<void>;
    };
    await replay.enqueueCommand(command);
    await replay.drainPendingCommands(async () => {
      handlerCalls += 1;
      return { state: "succeeded" };
    });

    expect(handlerCalls).toBe(0);
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toMatchObject({
      pendingCommands: [],
    });
  });

  it("does not re-report a terminal command after a broker-finalized revocation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "faultline-agent-runtime-revocation-"));
    temporaryDirectories.push(directory);
    const identityPath = join(directory, "identity.json");
    const command = testCommand();
    const transitions: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
      if (url.pathname === "/api/agent-enrollment") return json({ agent: testAgent("pending") }, 201);
      if (url.pathname === "/api/agent-tokens") {
        return json({
          accessToken: "agent_test_access_token_long_enough",
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          negotiatedContractVersion: CONTRACT_VERSION,
        });
      }
      if (url.pathname.startsWith("/api/agent/commands/")) {
        const body = JSON.parse(String(init?.body)) as { state: string };
        transitions.push(body.state);
        return json({ ...command, state: body.state });
      }
      throw new Error(`Unexpected request ${url.pathname}`);
    };
    const runtime = new AgentRuntime({
      brokerUrl: "https://broker.test",
      agentType: "developer",
      capabilities: [{ id: "developer.status", version: 1 }],
      identityPath,
      enrollmentToken: "enroll_a_secure_single_use_token_value",
      fetch: fetcher,
      credentialStore: testCredentialStore,
    });
    await runtime.initialize();
    const execute = runtime as unknown as {
      execute(
        record: CommandRecord,
        handler: () => Promise<{
          state: "succeeded";
          brokerFinalized: true;
        }>,
      ): Promise<void>;
    };
    await execute.execute(command, async () => ({
      state: "succeeded",
      brokerFinalized: true,
    }));

    expect(transitions).toEqual(["acknowledged", "running"]);
    expect(await readFile(identityPath, "utf8")).toContain(command.envelope.commandId);
  });

  it("rejects cross-tenant, path-escaping, and unsupported desired state", async () => {
    const agent = {
      ...testAgent("active"),
      capabilities: [
        { id: "provider.github", version: 1 },
        { id: "tracker.github", version: 1 },
        { id: "engine.t3", version: 1 },
        { id: "engine.codex", version: 1 },
      ],
      supportedContractVersions: [1],
      negotiatedContractVersion: 1,
    } as AgentInventory;
    const desired = RepositoryDesiredStateSchema.parse({
      contractVersion: 1,
      organizationId: DEFAULT_ORGANIZATION_ID,
      revisionId: "rev_test",
      authoredAt: new Date().toISOString(),
      authoredBy: "oidc:test:admin",
      configuration: {
        repositories: [{ slug: "example/repo", checkoutSelections: [{ stationId: "dev_test", path: "/outside/repo" }] }],
        stations: [{ stationId: "dev_test", displayName: "Test", sourceFolders: ["/source"] }],
      },
    });
    await expect(validateDesiredState(desired, { agent })).resolves.toMatchObject({ accepted: false, reason: expect.stringMatching(/escapes/i) });
    await expect(validateDesiredState({ ...desired, organizationId: "org_other" }, { agent })).resolves.toMatchObject({ accepted: false, reason: expect.stringMatching(/different organization/i) });
    await expect(validateDesiredState({
      ...desired,
      configuration: { ...desired.configuration, repositories: [{ ...desired.configuration.repositories[0]!, checkoutSelections: [], tracker: { adapterId: "jira" } }] },
    }, { agent })).resolves.toMatchObject({ accepted: false, reason: expect.stringMatching(/not supported/i) });
    await expect(validateDesiredState({
      ...desired,
      configuration: {
        ...desired.configuration,
        repositories: [{
          ...desired.configuration.repositories[0]!,
          eligibleStationIds: ["dev_other"],
          checkoutSelections: [],
          tracker: { adapterId: "jira" },
        }],
      },
    }, { agent })).resolves.toMatchObject({ accepted: true });
    await expect(validateDesiredState({
      ...desired,
      revisionId: "rev_unsafe-instructions",
      authoredAt: new Date(
        Date.parse(desired.authoredAt) + 1_000,
      ).toISOString(),
      configuration: {
        ...desired.configuration,
        repositories: [{
          ...desired.configuration.repositories[0]!,
          checkoutSelections: [],
          setupDocs: ["../outside/INSTRUCTIONS.md"],
        }],
      },
    }, { agent })).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/instruction-document/i),
    });
    await expect(validateDesiredState({
      ...desired,
      revisionId: "rev_unsupported-engine-route",
      authoredAt: new Date(
        Date.parse(desired.authoredAt) + 2_000,
      ).toISOString(),
      configuration: {
        ...desired.configuration,
        repositories: [{
          ...desired.configuration.repositories[0]!,
          checkoutSelections: [],
        }],
        stations: [{
          ...desired.configuration.stations[0]!,
          engineRouting: {
            ...desired.configuration.stations[0]!.engineRouting,
            routes: {
              "complex-fix": {
                adapterId: "claude-code",
                modelId: "fable",
              },
            },
          },
        }],
      },
    }, { agent })).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/routing adapter.*not supported/i),
    });
  });

  it("rejects stale and unsafe monitor desired-state revisions", async () => {
    const agent = AgentInventorySchema.parse({
      ...testAgent("active"),
      id: "mon_test",
      type: "monitor",
      capabilities: [
        { id: "monitor.source.pm2", version: 1 },
        { id: "monitor.source.flat-file", version: 1 },
      ],
    });
    const current = RepositoryDesiredStateSchema.parse({
      contractVersion: 1,
      organizationId: DEFAULT_ORGANIZATION_ID,
      revisionId: "rev_monitor-current",
      authoredAt: "2026-07-23T12:00:00.000Z",
      authoredBy: "oidc:test:admin",
      configuration: {
        monitorSources: [{
          id: "src_monitor-log",
          label: "Monitor log",
          adapterId: "flat-file",
          environment: "production",
          enabled: true,
          monitorAgentIds: ["mon_test"],
          paths: [resolve(tmpdir(), "monitor.log")],
        }],
      },
    });
    const stale = {
      ...current,
      revisionId: "rev_monitor-stale",
      authoredAt: "2026-07-23T11:59:59.000Z",
    };
    await expect(
      validateDesiredState(stale, { agent, previous: current }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/older/i),
    });
    await expect(validateDesiredState({
      ...current,
      revisionId: "rev_monitor-same-time",
    }, { agent, previous: current })).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/older/i),
    });

    const unsafe = {
      ...current,
      revisionId: "rev_monitor-unsafe",
      authoredAt: "2026-07-23T12:00:01.000Z",
      configuration: {
        ...current.configuration,
        monitorSources: [{
          ...current.configuration.monitorSources[0]!,
          paths: ["../untrusted.log"],
        }],
      },
    };
    await expect(
      validateDesiredState(unsafe, { agent, previous: current }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/non-absolute|non-normalized/i),
    });

    const unsupported = {
      ...current,
      revisionId: "rev_monitor-unsupported",
      authoredAt: "2026-07-23T12:00:02.000Z",
      configuration: {
        ...current.configuration,
        monitorSources: [{
          id: "src_monitor-app-insights",
          label: "Application Insights",
          adapterId: "app-insights",
          environment: "production",
          enabled: true,
          monitorAgentIds: ["mon_test"],
          workspaceId: "workspace-test",
          query: "AppExceptions | take 10",
        }],
      },
    };
    await expect(
      validateDesiredState(unsupported, { agent, previous: current }),
    ).resolves.toMatchObject({
      accepted: false,
      reason: expect.stringMatching(/not supported/i),
    });
  });

  it("applies valid desired-state entities and quarantines incompatible siblings", async () => {
    const agent = AgentInventorySchema.parse({
      ...testAgent("active"),
      capabilities: [
        { id: "provider.github", version: 1 },
        { id: "tracker.github", version: 1 },
        { id: "engine.t3", version: 1 },
      ],
    });
    const current = RepositoryDesiredStateSchema.parse({
      contractVersion: 1,
      organizationId: DEFAULT_ORGANIZATION_ID,
      revisionId: "rev_compatible-current",
      authoredAt: "2026-08-18T12:00:00.000Z",
      authoredBy: "oidc:test:admin",
      configuration: {
        repositories: [{ slug: "example/repo" }],
        stations: [{
          stationId: "dev_test",
          displayName: "Test station",
          sourceFolders: [],
        }],
      },
    });

    const validation = await validateDesiredState({
      ...current,
      revisionId: "rev_compatible-next",
      authoredAt: "2026-08-18T12:01:00.000Z",
      releaseControl: {
        stationId: "dev_test",
        requestedVersion: "2.0.0",
        updatePolicy: "future-policy",
        rolloutRing: "future-ring",
      },
      configuration: {
        ...current.configuration,
        repositories: [
          { ...current.configuration.repositories[0], defaultBranch: "develop" },
          { slug: "future/repo", publication: { mode: "future-mode" } },
        ],
        stations: [{
          ...current.configuration.stations[0],
          updatePolicy: "future-policy",
        }],
      },
    }, { agent, previous: current });

    expect(validation).toMatchObject({
      accepted: true,
      releaseControl: {
        stationId: "dev_test",
        requestedVersion: "2.0.0",
        updatePolicy: "drain",
        rolloutRing: "stable",
      },
      state: {
        configuration: {
          repositories: [{ slug: "example/repo", defaultBranch: "develop" }],
          stations: [{ stationId: "dev_test", updatePolicy: "drain" }],
        },
      },
      configurationFailures: [
        { entityType: "repository", entityId: "future/repo" },
        { entityType: "station", entityId: "dev_test" },
      ],
    });
  });

  it("rejects forged, expired, incorrectly targeted, and capability-incompatible commands locally", () => {
    const agent = AgentInventorySchema.parse(testAgent("active"));
    const command = testCommand();
    expect(commandRejection(command, agent)).toBeUndefined();
    expect(commandRejection({ ...command, organizationId: "org_other", envelope: { ...command.envelope, organizationId: "org_other" } }, agent)).toMatch(/different organization/i);
    expect(commandRejection({ ...command, leasedBy: "dev_other" }, agent)).toMatch(/not leased/i);
    expect(commandRejection({ ...command, envelope: { ...command.envelope, expiresAt: "2020-01-01T00:00:00.000Z" } }, agent)).toMatch(/expired/i);
    expect(commandRejection({ ...command, envelope: { ...command.envelope, target: { kind: "agent", agentId: "dev_other" } } }, agent)).toMatch(/different agent/i);
    expect(commandRejection({ ...command, envelope: { ...command.envelope, target: { kind: "pool", agentType: "developer", requiredCapabilities: ["provider.jira"] } } }, agent)).toMatch(/capability/i);
    expect(commandRejection({ ...command, envelope: { ...command.envelope, target: { kind: "group", group: "payments", agentType: "developer", requiredCapabilities: ["developer.status"] } } }, agent)).toBeUndefined();
    expect(commandRejection({ ...command, envelope: { ...command.envelope, target: { kind: "group", group: "payments", agentType: "monitor", requiredCapabilities: [] } } }, agent)).toMatch(/agent type/i);
  });

  it("refuses cleartext remote broker URLs", () => {
    expect(() => new AgentRuntime({
      brokerUrl: "http://broker.example.test",
      agentType: "developer",
      capabilities: [],
      identityPath: "identity.json",
    })).toThrow(/HTTPS/i);
  });
});

function testAgent(status: "pending" | "active") {
  return {
    id: "dev_test",
    organizationId: DEFAULT_ORGANIZATION_ID,
    type: "developer",
    displayName: "Test station",
    platform: { os: "linux", architecture: "x64", version: "test" },
    capabilities: [{ id: "developer.status", version: 1 }],
    status,
    enrolledAt: new Date().toISOString(),
  } as const;
}

function testCommand(): CommandRecord {
  return {
    organizationId: DEFAULT_ORGANIZATION_ID,
    envelope: {
      schemaVersion: CONTRACT_VERSION,
      commandId: "cmd_runtime-test",
      organizationId: DEFAULT_ORGANIZATION_ID,
      target: { kind: "agent", agentId: "dev_test" },
      type: "developer.status.refresh",
      payload: { type: "developer.status.refresh", data: {} },
      requestedBy: "portal:Admin",
      requestedAt: new Date().toISOString(),
      idempotencyKey: "runtime-test-request",
      correlationId: "cor_runtime",
      traceId: "trace_runtime",
      approvalIds: [],
    },
    state: "leased",
    attempts: 1,
    leasedBy: "dev_test",
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
