import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";

interface PendingRequest {
  request: IncomingMessage;
  response: ServerResponse;
  body: Buffer;
}

/**
 * A test-only transparent proxy that can hold the endpoint's revocation-ready
 * report. Holding only that report creates a deterministic drain/cancel race
 * without adding a test switch to production code.
 */
export class DecommissionTestProxy {
  private readonly pending: PendingRequest[] = [];
  private readonly sockets = new Set<Duplex>();
  private holding = false;
  private heldWaiters: Array<() => void> = [];
  private server = createServer((incoming, response) => {
    void this.handle(incoming, response);
  });

  constructor(
    private readonly listenPort: number,
    private readonly upstreamPort: number,
  ) {
    this.server.on("upgrade", (incoming, socket, head) => {
      this.forwardUpgrade(incoming, socket, head);
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveStart, rejectStart) => {
      this.server.once("error", rejectStart);
      this.server.listen(this.listenPort, "127.0.0.1", () => {
        this.server.off("error", rejectStart);
        resolveStart();
      });
    });
  }

  holdReadyReports(): void {
    this.holding = true;
  }

  async waitForHeldReport(timeoutMs = 120_000): Promise<void> {
    if (this.pending.length) return;
    await new Promise<void>((resolveWait, rejectWait) => {
      const timeout = setTimeout(() => {
        this.heldWaiters = this.heldWaiters.filter((waiter) => waiter !== ready);
        rejectWait(new Error("The endpoint did not report ready for revocation in time."));
      }, timeoutMs);
      const ready = () => {
        clearTimeout(timeout);
        resolveWait();
      };
      this.heldWaiters.push(ready);
    });
  }

  releaseReadyReports(): void {
    this.holding = false;
    for (const pending of this.pending.splice(0)) this.forward(pending);
  }

  async close(): Promise<void> {
    this.releaseReadyReports();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
      for (const socket of this.sockets) socket.destroy();
    });
  }

  private async handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const body = await readBody(incoming);
      const pending = { request: incoming, response, body };
      if (this.holding && isReadyReport(incoming)) {
        this.pending.push(pending);
        for (const waiter of this.heldWaiters.splice(0)) waiter();
        return;
      }
      this.forward(pending);
    } catch (error) {
      response.writeHead(502, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: error instanceof Error ? error.message : "Proxy request failed.",
      }));
    }
  }

  private forward(pending: PendingRequest): void {
    const upstream = request({
      hostname: "127.0.0.1",
      port: this.upstreamPort,
      method: pending.request.method,
      path: pending.request.url,
      headers: pending.request.headers,
    }, (upstreamResponse) => {
      pending.response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(pending.response);
    });
    upstream.on("error", (error) => {
      if (!pending.response.headersSent) {
        pending.response.writeHead(502, { "content-type": "application/json" });
      }
      pending.response.end(JSON.stringify({ error: error.message }));
    });
    upstream.end(pending.body);
  }

  private forwardUpgrade(incoming: IncomingMessage, client: Duplex, head: Buffer): void {
    const upstream = connect(this.upstreamPort, "127.0.0.1");
    upstream.once("connect", () => {
      const headerLines = [
        `${incoming.method} ${incoming.url} HTTP/${incoming.httpVersion}`,
        ...incoming.rawHeaders.reduce<string[]>((lines, value, index, values) => {
          if (index % 2 === 0) lines.push(`${value}: ${values[index + 1]}`);
          return lines;
        }, []),
        "",
        "",
      ];
      upstream.write(headerLines.join("\r\n"));
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  }
}

function isReadyReport(request: IncomingMessage): boolean {
  return request.method === "POST"
    && /^\/api(?:\/v1)?\/decommission\/[^/]+\/status(?:\?|$)/.test(request.url ?? "");
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > 16 * 1024 * 1024) throw new Error("Proxy request body is too large.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
