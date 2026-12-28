import { connect, type Socket } from "node:net";

export interface ClamavEndpoint {
  socketPath?: string;
  host?: string;
  port?: number;
}

export type ClamavScanResult =
  | { state: "clean"; signature?: string }
  | { state: "infected"; signature: string }
  | { state: "failed"; reason: string };

export interface ClamavScannerOptions {
  endpoint: ClamavEndpoint;
  timeoutMs?: number;
  maxBytes?: number;
  maxSignatureAgeMs?: number;
  connectImpl?: (options: { path?: string; host?: string; port?: number }) => Socket;
}

/**
 * Stream quarantined bytes to Odin's existing clamd using INSTREAM. This
 * client never exposes a quarantine path to clamd and never manages the
 * daemon lifecycle. Every non-clean outcome is fail-closed by the caller.
 */
export class ClamavInstreamScanner {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly connectImpl: NonNullable<ClamavScannerOptions["connectImpl"]>;
  private readonly maxSignatureAgeMs: number;

  constructor(private readonly options: ClamavScannerOptions) {
    if (!options.endpoint.socketPath && !(options.endpoint.host && options.endpoint.port)) {
      throw new Error("A local clamd Unix socket or loopback endpoint is required.");
    }
    if (options.endpoint.host && !isLoopbackHost(options.endpoint.host)) {
      throw new Error("ClamAV TCP endpoint must be loopback-only.");
    }
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
    this.maxSignatureAgeMs = options.maxSignatureAgeMs ?? 7 * 24 * 60 * 60 * 1_000;
    this.connectImpl = options.connectImpl ?? ((endpoint) => endpoint.path
      ? connect({ path: endpoint.path })
      : connect({ host: endpoint.host ?? "127.0.0.1", port: endpoint.port ?? 3310 }));
  }

  scan(bytes: Uint8Array): Promise<ClamavScanResult> {
    if (bytes.byteLength > this.maxBytes) {
      return Promise.resolve({ state: "failed", reason: "stream-limit" });
    }
    return new Promise((resolve) => {
      let socket: Socket | undefined;
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let onData: ((chunk: Buffer) => void) | undefined;
      let onError: (() => void) | undefined;
      let onClose: (() => void) | undefined;
      let onConnect: (() => void) | undefined;
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        if (!socket) return;
        if (onData) socket.removeListener("data", onData);
        if (onError) socket.removeListener("error", onError);
        if (onClose) socket.removeListener("close", onClose);
        if (onConnect) socket.removeListener("connect", onConnect);
      };
      const finish = (result: ClamavScanResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket?.destroy();
        resolve(result);
      };
      try {
        socket = this.connectImpl(this.options.endpoint.socketPath
          ? { path: this.options.endpoint.socketPath }
          : { host: this.options.endpoint.host, port: this.options.endpoint.port });
      } catch {
        finish({ state: "failed", reason: "daemon-unavailable" });
        return;
      }
      timeout = setTimeout(() => finish({ state: "failed", reason: "timeout" }), this.timeoutMs);
      onError = () => finish({ state: "failed", reason: "daemon-unavailable" });
      onClose = () => {
        if (!settled) finish({ state: "failed", reason: "daemon-closed" });
      };
      socket.once("error", onError);
      socket.once("close", onClose);
      let response = Buffer.alloc(0);
      onData = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        if (response.byteLength > 8 * 1024) {
          finish({ state: "failed", reason: "response-limit" });
          return;
        }
        if (!response.includes(0)) return;
        const line = response.toString("utf8").split("\0", 1)[0]?.trim() ?? "";
        if (/^stream:\s+OK$/iu.test(line)) finish({ state: "clean" });
        else {
          const infected = line.match(/^stream:\s+(.+?)\s+FOUND$/iu);
          finish(infected?.[1]
            ? { state: "infected", signature: infected[1] }
            : { state: "failed", reason: "invalid-response" });
        }
      };
      socket.on("data", onData);
      onConnect = () => {
        void streamInChunks(socket!, bytes, () => finish({ state: "failed", reason: "daemon-unavailable" }));
      };
      socket.once("connect", onConnect);
    });
  }

  async readiness(): Promise<ClamavScanResult> {
    const result = await this.command("zPING\0", /^PONG$/iu);
    if (result.state !== "clean") return result;
    const version = await this.command("zVERSION\0", /clamav/iu);
    if (version.state !== "clean") return version;
    const timestamp = clamdSignatureTimestamp(version.detail ?? "");
    if (timestamp === undefined) return { state: "failed", reason: "signature-date-unavailable" };
    if (!Number.isFinite(timestamp) || Date.now() - timestamp > this.maxSignatureAgeMs) return { state: "failed", reason: "signatures-stale" };
    return { state: "clean", signature: version.detail };
  }

  private command(command: string, expected: RegExp): Promise<ClamavScanResult & { detail?: string }> {
    return new Promise((resolve) => {
      let socket: Socket | undefined;
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let onData: ((chunk: Buffer) => void) | undefined;
      let onError: (() => void) | undefined;
      let onClose: (() => void) | undefined;
      let onConnect: (() => void) | undefined;
      const cleanup = () => {
        if (timeout) clearTimeout(timeout);
        if (!socket) return;
        if (onData) socket.removeListener("data", onData);
        if (onError) socket.removeListener("error", onError);
        if (onClose) socket.removeListener("close", onClose);
        if (onConnect) socket.removeListener("connect", onConnect);
      };
      const finish = (result: ClamavScanResult & { detail?: string }) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket?.destroy();
        resolve(result);
      };
      try {
        socket = this.connectImpl(this.options.endpoint.socketPath
          ? { path: this.options.endpoint.socketPath }
          : { host: this.options.endpoint.host, port: this.options.endpoint.port });
      } catch {
        finish({ state: "failed", reason: "daemon-unavailable" });
        return;
      }
      timeout = setTimeout(() => finish({ state: "failed", reason: "timeout" }), this.timeoutMs);
      onError = () => finish({ state: "failed", reason: "daemon-unavailable" });
      onClose = () => { if (!settled) finish({ state: "failed", reason: "daemon-closed" }); };
      socket.once("error", onError);
      socket.once("close", onClose);
      let response = Buffer.alloc(0);
      onData = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        if (response.byteLength > 8 * 1024) { finish({ state: "failed", reason: "response-limit" }); return; }
        if (!response.includes(0)) return;
        const detail = response.toString("utf8").split("\0", 1)[0]?.trim() ?? "";
        finish(expected.test(detail) ? { state: "clean", signature: detail, detail } : { state: "failed", reason: "invalid-response", detail });
      };
      socket.on("data", onData);
      onConnect = () => { socket?.write(Buffer.from(command, "binary")); };
      socket.once("connect", onConnect);
    });
  }
}

function clamdSignatureTimestamp(version: string): number | undefined {
  const iso = /\b\d{4}[-/]\d{2}[-/]\d{2}(?:[T\s]\d{2}:\d{2}:\d{2})?\b/u.exec(version)?.[0];
  if (iso) {
    const timestamp = Date.parse(iso.replace(/\//gu, "-"));
    if (Number.isFinite(timestamp)) return timestamp;
  }
  // clamd VERSION commonly reports `Wed Jan 17 11:25:13 2024` after the
  // signature database version. Keep this parser bounded and locale-neutral.
  const longDate = /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}\b/iu.exec(version)?.[0];
  if (longDate) {
    const timestamp = Date.parse(longDate);
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return undefined;
}

async function streamInChunks(socket: Socket, bytes: Uint8Array, fail: () => void): Promise<void> {
  try {
    if (!socket.write(Buffer.from("zINSTREAM\0", "binary"))) await onceDrain(socket);
    for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
      const chunk = Buffer.from(bytes.subarray(offset, Math.min(offset + 64 * 1024, bytes.byteLength)));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(chunk.byteLength, 0);
      if (!socket.write(length)) await onceDrain(socket);
      if (!socket.write(chunk)) await onceDrain(socket);
    }
    const end = Buffer.alloc(4);
    if (!socket.write(end)) await onceDrain(socket);
  } catch {
    fail();
  }
}

function onceDrain(socket: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      socket.removeListener("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      socket.removeListener("drain", onDrain);
      reject(error);
    };
    socket.once("drain", onDrain);
    socket.once("error", onError);
  });
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "localhost"
    || normalized === "127.0.0.1"
    || normalized === "::1"
    || normalized === "[::1]";
}
