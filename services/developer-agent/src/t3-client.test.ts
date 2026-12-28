import { EventEmitter } from "node:events";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import {
  HttpT3Transport,
  isT3SettlementConflict,
  T3AuthError,
  T3CommandRejectedError,
  T3ContractError,
  T3DependencyError,
  T3HttpError,
  T3RouteUnavailableError,
  T3StreamEndedError,
  sanitizeValue,
  streamItem,
} from "./t3-client.js";

const NOW = "2026-08-04T16:00:00.000Z";
const ENVIRONMENT = { environmentId: "env_fixture", orchestrationProtocolVersion: 2, capabilities: {} };

function projection(threadId = "thread_fixture") {
  return {
    thread: { id: threadId, projectId: "project_fixture", runtimeMode: "full-access", interactionMode: "default" },
    runs: [{ id: "run_1", status: "running", userMessageId: "message_1", ordinal: 1 }],
    messages: [{ id: "message_1", role: "user", text: "Investigate", runId: "run_1" }],
  };
}

describe("T3 public transport contract", () => {
  it("forwards a thread read's abort signal to the HTTP request", async () => {
    const controller = new AbortController();
    const transport = new HttpT3Transport({
      endpoint: "http://127.0.0.1:3773",
      request: async (_url, init) => {
        expect(init?.signal).toBe(controller.signal);
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
          controller.abort(new Error("Timed out"));
        });
      },
    });
    await expect(transport.getThread("thread", controller.signal)).rejects.toThrow();
  });

  it("verifies a candidate against the exact endpoint without caching it or following redirects", async () => {
    const accessTokenFile = join(tmpdir(), `faultline-t3-candidate-${Date.now()}`);
    await writeFile(accessTokenFile, "original-fixture-token", { mode: 0o600 });
    const authorization: unknown[] = [];
    const transport = new HttpT3Transport({
      endpoint: "http://127.0.0.1:3773",
      accessTokenFile,
      request: async (url, init) => {
        authorization.push((init?.headers as Record<string, string>).authorization);
        if (String(url).endsWith("/api/auth/websocket-ticket")) {
          expect(String(url)).toBe("http://127.0.0.1:3773/api/auth/websocket-ticket");
          expect(init?.redirect).toBe("error");
          return Response.json({ ticket: "fixture-ticket" });
        }
        return Response.json(ENVIRONMENT);
      },
    });
    try {
      await transport.getEnvironment();
      await transport.verifyAccessToken("candidate-fixture-token");
      await writeFile(accessTokenFile, "replacement-fixture-token");
      transport.invalidateAuthentication();
      await transport.getEnvironment();
      expect(authorization).toEqual([
        "Bearer original-fixture-token", "Bearer candidate-fixture-token", "Bearer replacement-fixture-token",
      ]);
    } finally { await rm(accessTokenFile, { force: true }); }
  });

  it("never includes candidate tokens or response bodies in verification failures", async () => {
    for (const status of [401, 403, 500, 302, 200]) {
      const transport = new HttpT3Transport({
        endpoint: "https://t3.example.test",
        request: async () => new Response("secret-candidate", { status }),
      });
      await expect(transport.verifyAccessToken("secret-candidate")).rejects.not.toThrow("secret-candidate");
    }
    const transport = new HttpT3Transport({ request: async () => { throw new Error("secret-candidate"); } });
    await expect(transport.verifyAccessToken("secret-candidate")).rejects.not.toThrow("secret-candidate");
  });

  it("refuses a T3 server that does not speak orchestration protocol 2", async () => {
    for (const environment of [
      { environmentId: "env_v1", serverVersion: "0.0.45" },
      { environmentId: "env_v3", serverVersion: "0.1.0", orchestrationProtocolVersion: 3 },
    ]) {
      const transport = new HttpT3Transport({ request: async () => Response.json(environment) });
      const failure = await transport.getEnvironment().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(T3DependencyError);
      expect(String((failure as Error).message)).toMatch(/requires protocol 2/);
    }
    const upgraded = new HttpT3Transport({ request: async () => Response.json(ENVIRONMENT) });
    await expect(upgraded.getEnvironment()).resolves.toMatchObject({ orchestrationProtocolVersion: 2 });
  });

  it("preserves active subscriptions when authentication is invalidated", async () => {
    const socket = new FixtureSocket("ws://fixture", false);
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: () => socket as unknown as WebSocket,
    });
    const stream = transport.subscribeThread("thread_fixture", 0)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({ kind: "synchronized" });
    transport.invalidateAuthentication();
    expect(socket.closed).toBe(false);
    socket.emit("message", Buffer.from(JSON.stringify({
      _tag: "Chunk", requestId: socket.requestId, values: [{ kind: "synchronized" }],
    })));
    expect((await stream.next()).value).toEqual({ kind: "synchronized" });
    await stream.return?.();
  });

  it("authenticates each socket with a fresh ticket and never puts the credential on the socket", async () => {
    const accessTokenFile = join(tmpdir(), `faultline-t3-pending-${Date.now()}`);
    await writeFile(accessTokenFile, "original-fixture-token", { mode: 0o600 });
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => { requestStarted = resolve; });
    const pendingSocket = new FixtureSocket("ws://fixture");
    pendingSocket.send = (value) => {
      pendingSocket.sent.push(JSON.parse(value) as Record<string, unknown>);
      requestStarted();
    };
    const authorization: unknown[] = [];
    const socketOptions: unknown[] = [];
    const socketUrls: string[] = [];
    let tickets = 0;
    const transport = new HttpT3Transport({
      accessTokenFile,
      request: async (_url, init) => {
        authorization.push((init?.headers as Record<string, string>).authorization);
        tickets += 1;
        return Response.json({ ticket: `ticket_${tickets}` });
      },
      websocketFactory: (url, options) => {
        socketUrls.push(url);
        socketOptions.push(options);
        return (socketUrls.length === 1 ? pendingSocket : new FixtureSocket(url)) as unknown as WebSocket;
      },
    });
    const pending = transport.getServerConfig().then((value) => ({ value }), (error: unknown) => ({ error }));
    try {
      await started;
      await writeFile(accessTokenFile, "replacement-fixture-token");
      transport.invalidateAuthentication();
      expect(pendingSocket.closed).toBe(false);
      await expect(transport.getServerConfig()).resolves.toMatchObject({
        providers: expect.arrayContaining([expect.objectContaining({ instanceId: "codex" })]),
      });
      pendingSocket.emit("message", Buffer.from(JSON.stringify({
        _tag: "Exit", requestId: pendingSocket.requestId, exit: { _tag: "Success", value: { providers: [] } },
      })));
      await expect(pending).resolves.toEqual({ value: { providers: [] } });
      expect(authorization).toEqual(["Bearer original-fixture-token", "Bearer replacement-fixture-token"]);
      expect(socketUrls.map((url) => new URL(url).searchParams.get("wsTicket"))).toEqual(["ticket_1", "ticket_2"]);
      expect(socketOptions).toEqual([undefined, undefined]);
    } finally {
      pendingSocket.close();
      await pending;
      await rm(accessTokenFile, { force: true });
    }
  });

  it("uses T3's public project and orchestration HTTP routes with the protocol header", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const accessTokenFile = join(tmpdir(), `faultline-t3-token-${Date.now()}`);
    await writeFile(accessTokenFile, "fixture-t3-credential", { mode: 0o600 });
    const transport = new HttpT3Transport({
      endpoint: "https://t3.example.test",
      accessTokenFile,
      request: async (url, init) => {
        requests.push({ url: String(url), init });
        const path = new URL(String(url)).pathname;
        if (path === "/.well-known/t3/environment") {
          return Response.json({
            environmentId: "env_fixture",
            label: "T3 fixture",
            serverVersion: "0.0.46",
            orchestrationProtocolVersion: 2,
            platform: { os: "linux", arch: "x64", machine: "server" },
            capabilities: { repositoryIdentity: true, threadSettlement: true, threadPinning: true },
          });
        }
        if (path === "/api/projects") {
          return Response.json({ projects: [
            { id: "project_fixture", title: "fixture", workspaceRoot: "/srv/fixture", deletedAt: null },
            { id: "project_deleted", workspaceRoot: "/srv/old", deletedAt: NOW },
          ] });
        }
        if (path === "/api/projects/mutate") {
          return Response.json({ id: JSON.parse(String(init?.body)).projectId, workspaceRoot: "/srv/new" });
        }
        if (path === "/api/orchestration/threads/thread_fixture") {
          return Response.json({ snapshotSequence: 17, projection: projection() });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      await expect(transport.getEnvironment()).resolves.toEqual({
        environmentId: "env_fixture",
        label: "T3 fixture",
        serverVersion: "0.0.46",
        orchestrationProtocolVersion: 2,
        platform: { os: "linux", arch: "x64" },
        capabilities: { repositoryIdentity: true, threadSettlement: true },
      });
      await expect(transport.listProjects()).resolves.toEqual([
        { id: "project_fixture", title: "fixture", workspaceRoot: "/srv/fixture" },
      ]);
      await transport.createProject({
        projectId: "project_new",
        title: "new",
        workspaceRoot: "/srv/new",
        defaultModelSelection: { instanceId: "codex", model: "gpt-5.6-luna" },
      });
      const thread = await transport.getThread("thread_fixture");
      expect(thread.snapshotSequence).toBe(17);
      expect(thread.projection).toMatchObject({
        thread: { id: "thread_fixture" },
        runs: [{ id: "run_1", status: "running" }],
        providerTurns: [],
        runtimeRequests: [],
      });

      expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
        "/.well-known/t3/environment",
        "/api/projects",
        "/api/projects/mutate",
        "/api/orchestration/threads/thread_fixture",
      ]);
      expect(JSON.parse(String(requests[2]?.init?.body))).toMatchObject({
        type: "project.create",
        commandId: expect.stringMatching(/^faultline_t3_/),
        projectId: "project_new",
        workspaceRoot: "/srv/new",
        createWorkspaceRootIfMissing: false,
      });
      expect(requests[3]?.init?.headers).toMatchObject({
        accept: "application/json",
        authorization: "Bearer fixture-t3-credential",
        "x-t3-orchestration-protocol": "2",
      });
    } finally {
      await rm(accessTokenFile, { force: true });
    }
  });

  it.each([
    ["is provisioned while the transport is running", undefined],
    ["was initially empty", ""],
    ["was rotated after T3 rejected the cached token", "expired-t3-credential"],
  ] as const)("re-reads a credential file that %s", async (_case, initial) => {
    const accessTokenFile = join(tmpdir(), `faultline-t3-token-reread-${Date.now()}-${Math.random()}`);
    if (initial !== undefined) await writeFile(accessTokenFile, initial, { mode: 0o600 });
    const transport = new HttpT3Transport({
      endpoint: "https://t3.example.test",
      accessTokenFile,
      request: async (_url, init) => {
        const headers = new Headers(init?.headers);
        return headers.get("authorization") === "Bearer current-t3-credential"
          ? Response.json(ENVIRONMENT)
          : new Response("unauthorized", { status: 401 });
      },
    });

    try {
      await expect(transport.getEnvironment()).rejects.toBeInstanceOf(T3AuthError);
      await writeFile(accessTokenFile, "current-t3-credential", { mode: 0o600 });
      await expect(transport.getEnvironment()).resolves.toMatchObject({
        environmentId: "env_fixture",
      });
    } finally {
      await rm(accessTokenFile, { force: true });
    }
  });

  it("opens protocol 2 sockets with a wsTicket and uses the RPC request/chunk/ack/exit envelopes", async () => {
    const requests: string[] = [];
    const sockets: FixtureSocket[] = [];
    const transport = new HttpT3Transport({
      endpoint: "https://t3.example.test",
      request: async (url) => {
        requests.push(String(url));
        return Response.json({ ticket: "ticket_fixture" });
      },
      websocketFactory: (url) => {
        const socket = new FixtureSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    const items: unknown[] = [];
    let failure: unknown;
    try {
      for await (const item of transport.subscribeThread("thread_fixture", 23)) {
        items.push(item);
      }
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(T3StreamEndedError);
    expect(requests).toEqual(["https://t3.example.test/api/auth/websocket-ticket"]);
    const socket = sockets[0]!;
    const url = new URL(socket.url);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe("wss://t3.example.test/ws");
    expect(url.searchParams.get("orchestrationProtocol")).toBe("2");
    expect(url.searchParams.get("wsTicket")).toBe("ticket_fixture");
    expect(url.searchParams.has("ticket")).toBe(false);
    expect(socket.sent[0]).toEqual({
      _tag: "Request",
      id: socket.requestId,
      tag: "orchestration.subscribeThread",
      payload: { threadId: "thread_fixture", afterSequence: 23, requestCompletionMarker: true },
      headers: [],
    });
    expect(socket.sent[1]).toEqual({ _tag: "Ack", requestId: socket.requestId });
    expect(items).toEqual([{ kind: "synchronized" }]);

    // Without a cursor T3 starts the stream with a snapshot.
    const fresh = transport.subscribeThread("thread_fixture", undefined)[Symbol.asyncIterator]();
    await fresh.next().catch(() => undefined);
    expect(sockets[1]?.sent[0]?.payload).toEqual({ threadId: "thread_fixture", requestCompletionMarker: true });
    await fresh.return?.();
  });

  it("dispatches commands over RPC and classifies T3's typed rejections", async () => {
    const exits: unknown[] = [
      { _tag: "Success", value: { sequence: 42 } },
      { _tag: "Failure", cause: [{ _tag: "Fail", error: {
        _tag: "OrchestrationV2DispatchCommandError", commandId: "cmd_settle", commandType: "thread.settle",
        message: "Thread thread_fixture has active or blocked work and cannot be settled.",
      } }] },
      { _tag: "Failure", cause: [{ _tag: "Fail", error: {
        _tag: "OrchestrationV2DispatchCommandError", commandId: "cmd_run", commandType: "run.interrupt",
        message: "Run run_1 is not interruptible.",
      } }] },
      { _tag: "Failure", cause: [{ _tag: "Fail", error: {
        _tag: "OrchestrationV2DispatchCommandError", commandId: "cmd_dispatch", commandType: "message.dispatch",
        message: "The selected model was rejected by the provider instance.",
      } }] },
      { _tag: "Failure", cause: [{ _tag: "Die", defect: "Expected { readonly \"type\": \"thread.create\" } but token=abc123 was sent" }] },
      { _tag: "Failure", cause: [{ _tag: "Fail", error: {
        _tag: "EnvironmentAuthorizationError", message: "scope required", requiredScope: "orchestration:operate",
      } }] },
    ];
    const sockets: FixtureSocket[] = [];
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: (url) => {
        const socket = new FixtureSocket(url);
        const exit = exits[sockets.length];
        socket.reply = (request) => ({ _tag: "Exit", requestId: request.id, exit });
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    const command = { type: "thread.settle", commandId: "cmd_settle", threadId: "thread_fixture" };

    await expect(transport.dispatch(command)).resolves.toMatchObject({ commandId: "cmd_settle", sequence: 42 });
    expect(sockets[0]?.sent[0]).toMatchObject({ _tag: "Request", tag: "orchestration.dispatchCommand", payload: command });

    const settle = await transport.dispatch(command).catch((error: unknown) => error);
    expect(settle).toBeInstanceOf(T3CommandRejectedError);
    expect(isT3SettlementConflict(settle)).toBe(true);
    const interrupt = await transport.dispatch(command).catch((error: unknown) => error);
    expect(interrupt).toBeInstanceOf(T3CommandRejectedError);
    expect(isT3SettlementConflict(interrupt)).toBe(false);
    expect(String((interrupt as Error).message)).toContain("not interruptible");
    await expect(transport.dispatch(command)).rejects.toBeInstanceOf(T3RouteUnavailableError);
    const malformed = await transport.dispatch(command).catch((error: unknown) => error);
    expect(malformed).toBeInstanceOf(T3ContractError);
    expect(String((malformed as Error).message)).not.toContain("abc123");
    const scope = await transport.dispatch(command).catch((error: unknown) => error);
    expect(scope).toBeInstanceOf(T3AuthError);
    expect(String((scope as Error).message)).toContain("orchestration:operate");
    expect(sockets.every((socket) => socket.closed)).toBe(true);
  });

  it("explains a protocol upgrade refusal instead of reporting a bare socket failure", async () => {
    const socket = new FixtureSocket("ws://fixture");
    Object.defineProperty(socket, "readyState", { value: WebSocket.CONNECTING });
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: () => {
        queueMicrotask(() => socket.emit("error", new Error("Unexpected server response: 426")));
        return socket as unknown as WebSocket;
      },
    });
    const failure = await transport.getServerConfig().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(T3DependencyError);
    expect(String((failure as Error).message)).toContain("orchestration protocol 2");
  });

  it("stores prompt images through T3 before they are dispatched", async () => {
    const socket = new FixtureSocket("ws://fixture");
    socket.reply = (request) => ({
      _tag: "Exit",
      requestId: request.id,
      exit: { _tag: "Success", value: { attachments: [{ type: "image", id: "attachment_1", name: "screen.png", mimeType: "image/png", sizeBytes: 3 }] } },
    });
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: () => socket as unknown as WebSocket,
    });
    const image = { type: "image" as const, name: "screen.png", mimeType: "image/png", sizeBytes: 3, dataUrl: "data:image/png;base64,AAAA" };
    await expect(transport.persistAttachments({ threadId: "thread_fixture", messageId: "message_1", attachments: [image] }))
      .resolves.toEqual([{ type: "image", id: "attachment_1", name: "screen.png", mimeType: "image/png", sizeBytes: 3 }]);
    expect(socket.sent[0]).toMatchObject({
      tag: "assets.persistChatAttachments",
      payload: { threadId: "thread_fixture", messageId: "message_1", attachments: [image] },
    });
  });

  it("reads T3's provider and model catalog through server.getConfig", async () => {
    const sockets: FixtureSocket[] = [];
    const transport = new HttpT3Transport({
      endpoint: "https://t3.example.test",
      request: async () => Response.json({ ticket: "ticket_fixture" }),
      websocketFactory: (url) => {
        const socket = new FixtureSocket(url);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    await expect(transport.getServerConfig()).resolves.toEqual({
      providers: [{
        instanceId: "codex",
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        authenticationStatus: "authenticated",
        models: [{
          slug: "gpt-5.6-luna",
          name: "GPT-5.6-Luna",
          optionDescriptors: [{
            id: "reasoningEffort",
            type: "select",
            currentValue: "medium",
            options: [
              { id: "medium", isDefault: true },
              { id: "max" },
            ],
          }, {
            id: "fastMode",
            type: "boolean",
            currentValue: false,
            options: [],
          }],
        }, {
          slug: "claude-haiku-4-5",
          name: "Claude Haiku 4.5",
          optionDescriptors: [],
        }],
      }, {
        instanceId: "antigravity",
        driver: "antigravity",
        enabled: true,
        installed: true,
        status: "unavailable",
        authenticationStatus: "authenticated",
        models: [],
      }],
    });
    expect(sockets[0]?.sent[0]).toMatchObject({
      _tag: "Request",
      tag: "server.getConfig",
      payload: {},
      headers: [],
    });
  });

  it("preserves optional usage snapshots from server.getConfig without requiring them", async () => {
    const usageLimits = {
      checkedAt: NOW,
      windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 25 }],
    };
    const socket = new FixtureSocket("ws://fixture");
    socket.reply = (request) => ({
      _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value: {
        providers: [usageLimits, undefined, { unexpected: true }].map((limits, index) => ({
          instanceId: `codex-${index}`, driver: "codex", enabled: true, installed: true,
          status: "ready", auth: { status: "authenticated" }, models: [], usageLimits: limits,
        })),
      } },
    });
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: () => socket as unknown as WebSocket,
    });
    const config = await transport.getServerConfig();
    expect(config.providers[0]?.usageLimits).toEqual(usageLimits);
    expect(config.providers[1]).not.toHaveProperty("usageLimits");
    expect(config.providers[2]?.usageLimits).toEqual({ unexpected: true });
    expect(socket.closed).toBe(true);
  });

  it("keeps a quiet subscription open by default and closes it on caller cancellation", async () => {
    vi.useFakeTimers();
    vi.stubEnv("T3_STREAM_IDLE_TIMEOUT_MS", "");
    const socket = new FixtureSocket("ws://fixture", false);
    const caller = new AbortController();
    const transport = new HttpT3Transport({
      request: async () => Response.json({ ticket: "fixture" }),
      websocketFactory: () => socket as unknown as WebSocket,
    });
    const stream = transport.subscribeThread("thread_fixture", 0, caller.signal)[Symbol.asyncIterator]();
    try {
      expect((await stream.next()).value).toEqual({ kind: "synchronized" });
      const pending = stream.next().then((value) => ({ value }), (error: unknown) => ({ error }));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(socket.closed).toBe(false);
      socket.emit("message", Buffer.from(JSON.stringify({
        _tag: "Chunk", requestId: socket.requestId, values: [{ kind: "synchronized" }],
      })));
      expect(await pending).toMatchObject({ value: { value: { kind: "synchronized" }, done: false } });
      caller.abort();
      await expect(stream.next()).rejects.toThrow("subscription was aborted");
      expect(socket.closed).toBe(true);
    } finally {
      caller.abort();
      await stream.return?.();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("closes an open subscription on idle timeout instead of waiting for socket completion", async () => {
    const sockets: FixtureSocket[] = [];
    const transport = new HttpT3Transport({
      endpoint: "https://t3.example.test",
      idleTimeoutMs: 5,
      request: async () => Response.json({ ticket: "ticket_fixture" }),
      websocketFactory: (url) => {
        const socket = new FixtureSocket(url, false);
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    let failure: unknown;
    try {
      for await (const _item of transport.subscribeThread("thread_fixture", 23)) {
        // The synchronized marker is intentionally nonterminal.
      }
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(T3StreamEndedError);
    expect(sockets[0]?.closed).toBe(true);
  });

  it("reads protocol 2 stream items and drops malformed ones", () => {
    expect(streamItem({ kind: "synchronized" })).toEqual({ kind: "synchronized" });
    expect(streamItem({ kind: "snapshot", snapshotSequence: 9, projection: projection() }, "thread_fixture"))
      .toMatchObject({ kind: "snapshot", snapshotSequence: 9, projection: { thread: { id: "thread_fixture" } } });
    // A snapshot for another thread is never applied to this one.
    expect(streamItem({ kind: "snapshot", snapshotSequence: 9, projection: projection("other") }, "thread_fixture"))
      .toBeUndefined();
    expect(streamItem({ kind: "event", sequence: 24, event: { id: "event_1", type: "run.updated", payload: {} } }))
      .toEqual({ kind: "event", sequence: 24, event: { id: "event_1", type: "run.updated", payload: {} } });
    expect(streamItem({ kind: "event", event: { type: "run.updated", payload: {} } })).toBeUndefined();
    expect(streamItem({ kind: "unknown" })).toBeUndefined();
  });

  it("redacts credentials but keeps token counts", () => {
    expect(sanitizeValue({ token: "top-secret", text: "Bearer abcdefghijklmnopqrstuvwxyz123456" })).toEqual({
      token: "[redacted]",
      text: "Bearer [redacted]",
    });
    expect(sanitizeValue({ inputTokens: 31_537, outputTokens: 522, accessTokens: "secret-value" })).toEqual({
      inputTokens: 31_537,
      outputTokens: 522,
      accessTokens: "[redacted]",
    });
    expect(sanitizeValue({
      turnTokenUsage: { inputTokens: 9, cachedInputTokens: 4 },
      tokenUsage: { usedTokens: 12 },
      tokenUsageToken: "secret",
      sessionToken: { value: "secret" },
    })).toEqual({
      turnTokenUsage: { inputTokens: 9, cachedInputTokens: 4 },
      tokenUsage: { usedTokens: 12 },
      tokenUsageToken: "[redacted]",
      sessionToken: "[redacted]",
    });
  });

  it("classifies structured HTTP failures without collapsing them into route rejection", async () => {
    const transportFor = (response: Response) => new HttpT3Transport({
      endpoint: "https://t3.example.test",
      request: async () => response,
    });

    await expect(transportFor(Response.json(
      { error: { code: "auth-failure", message: "token rejected" } },
      { status: 401 },
    )).listProjects()).rejects.toBeInstanceOf(T3AuthError);
    await expect(transportFor(Response.json(
      { _tag: "EnvironmentInternalError", code: "internal_error", message: "projection store unavailable" },
      { status: 503 },
    )).listProjects()).rejects.toThrow(/projection store unavailable/);
    await expect(transportFor(Response.json(
      { error: { code: "conflict", message: "request conflict" } },
      { status: 409 },
    )).listProjects()).rejects.toBeInstanceOf(T3HttpError);
    await expect(transportFor(Response.json(
      { error: { code: "route-unavailable", message: "selected model is unavailable" } },
      { status: 409 },
    )).listProjects()).rejects.toBeInstanceOf(T3RouteUnavailableError);
    await expect(transportFor(Response.json(
      { error: { code: "model-route-failure", message: "generic model-route failure" } },
      { status: 409 },
    )).listProjects()).rejects.toBeInstanceOf(T3HttpError);
    await expect(transportFor(Response.json(
      { failure: { message: "provider was rejected by the selected environment" } },
      { status: 409 },
    )).listProjects()).rejects.toBeInstanceOf(T3RouteUnavailableError);
    await expect(transportFor(new Response("not-json")).listProjects())
      .rejects.toBeInstanceOf(T3ContractError);
    await expect(transportFor(Response.json({ projects: "none" })).listProjects())
      .rejects.toBeInstanceOf(T3ContractError);
    await expect(transportFor(Response.json({ snapshotSequence: "x", projection: projection() })).getThread("thread_fixture"))
      .rejects.toBeInstanceOf(T3ContractError);
  });
});

class FixtureSocket extends EventEmitter {
  readonly readyState: number = WebSocket.OPEN;
  readonly sent: Record<string, any>[] = [];
  requestId?: string;
  closed = false;
  reply?: (request: Record<string, any>) => Record<string, unknown>;

  constructor(readonly url: string, private readonly exitAfterSync = true) {
    super();
  }

  send(value: string): void {
    const message = JSON.parse(value) as Record<string, any>;
    this.sent.push(message);
    if (message._tag !== "Request") return;
    this.requestId = message.id;
    queueMicrotask(() => {
      if (this.reply) {
        this.emit("message", Buffer.from(JSON.stringify(this.reply(message))));
        return;
      }
      if (message.tag === "server.getConfig") {
        this.emit("message", Buffer.from(JSON.stringify({
          _tag: "Exit",
          requestId: message.id,
          exit: {
            _tag: "Success",
            value: {
              providers: [{
                instanceId: "codex",
                driver: "codex",
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated", email: "private@example.test" },
                models: [{
                  slug: "gpt-5.6-luna",
                  name: "GPT-5.6-Luna",
                  capabilities: {
                    optionDescriptors: [{
                      id: "reasoningEffort",
                      type: "select",
                      currentValue: "medium",
                      options: [
                        { id: "medium", isDefault: true },
                        { id: "max" },
                      ],
                    }, {
                      id: "fastMode",
                      type: "boolean",
                      currentValue: false,
                    }],
                  },
                }, {
                  slug: "claude-haiku-4-5",
                  name: "Claude Haiku 4.5",
                  capabilities: null,
                }],
              }, {
                instanceId: "antigravity",
                driver: "antigravity",
                enabled: true,
                installed: true,
                status: "ready",
                availability: "unavailable",
                auth: { status: "authenticated" },
                models: [],
              }],
            },
          },
        })));
        return;
      }
      this.emit("message", Buffer.from(JSON.stringify({
        _tag: "Chunk",
        requestId: message.id,
        values: [{ kind: "synchronized" }],
      })));
      if (this.exitAfterSync) {
        this.emit("message", Buffer.from(JSON.stringify({
          _tag: "Exit",
          requestId: message.id,
          exit: { _tag: "Success", value: null },
        })));
      }
    });
  }

  close(): void {
    this.closed = true;
    this.emit("close");
  }
}
