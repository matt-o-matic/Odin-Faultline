import {
  sign,
  type KeyObject,
} from "node:crypto";
import {
  agentTokenProof,
  CONTRACT_VERSION,
  type AgentInventory,
  type CommandRecord,
} from "@faultline/contracts";
import WebSocket from "ws";

export interface ScaleAgentFixture {
  agent: AgentInventory;
  privateKey: KeyObject;
  accessToken?: string;
}

export interface ConnectedScaleAgent {
  fixture: ScaleAgentFixture;
  sessionId: string;
  socket: WebSocket;
}

export async function mintAgentToken(
  origin: string,
  fixture: ScaleAgentFixture,
  nonce: string,
): Promise<string> {
  const timestamp = new Date().toISOString();
  const signature = sign(
    null,
    Buffer.from(agentTokenProof(fixture.agent.id, timestamp, nonce)),
    fixture.privateKey,
  ).toString("base64url");
  const response = await fetch(`${origin}/api/agent-tokens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: fixture.agent.id,
      timestamp,
      nonce,
      signature,
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Agent token mint failed with ${response.status}: ${await response.text()}`,
    );
  }
  const body = await response.json() as { accessToken?: unknown };
  if (typeof body.accessToken !== "string") {
    throw new Error("Agent token response did not contain an access token.");
  }
  fixture.accessToken = body.accessToken;
  return body.accessToken;
}

export async function connectAgent(
  origin: string,
  fixture: ScaleAgentFixture,
  sessionId: string,
): Promise<ConnectedScaleAgent> {
  if (!fixture.accessToken) throw new Error("Agent has no access token.");
  const socket = new WebSocket(origin.replace(/^http/, "ws")
    + "/api/agent/socket", {
    headers: agentHeaders(fixture.accessToken, sessionId),
  });
  socket.on("error", () => {
    // Close/message waiters surface the authoritative result.
  });
  const connected = waitForMessage(socket, (message) =>
    message.type === "connected"
    && message.sessionId === sessionId);
  await Promise.all([
    waitForOpen(socket),
    connected,
  ]);
  return { fixture, sessionId, socket };
}

export async function expectConnectionRejected(
  origin: string,
  fixture: ScaleAgentFixture,
  sessionId: string,
): Promise<void> {
  if (!fixture.accessToken) throw new Error("Agent has no access token.");
  const socket = new WebSocket(origin.replace(/^http/, "ws")
    + "/api/agent/socket", {
    headers: agentHeaders(fixture.accessToken, sessionId),
  });
  socket.on("error", () => {
    // Capacity rejection is asserted through the close code.
  });
  const code = await waitForClose(socket);
  if (code !== 1013) {
    throw new Error(
      `Expected Agent connection capacity close 1013, received ${code}.`,
    );
  }
}

export async function waitForCommand(
  connection: ConnectedScaleAgent,
): Promise<CommandRecord> {
  const message = await waitForMessage(
    connection.socket,
    (candidate) => candidate.type === "command",
  );
  return message.command as CommandRecord;
}

export async function completeCommand(
  origin: string,
  connection: ConnectedScaleAgent,
  commandId: string,
): Promise<void> {
  for (const state of ["acknowledged", "running", "succeeded"] as const) {
    const response = await fetch(
      `${origin}/api/agent/commands/${commandId}`,
      {
        method: "PATCH",
        headers: {
          ...agentHeaders(
            connection.fixture.accessToken!,
            connection.sessionId,
          ),
          "content-type": "application/json",
        },
        body: JSON.stringify({ state }),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Command ${state} failed with ${response.status}: ${await response.text()}`,
      );
    }
  }
}

export function closeAgent(connection: ConnectedScaleAgent): void {
  if (
    connection.socket.readyState === WebSocket.OPEN
    || connection.socket.readyState === WebSocket.CONNECTING
  ) connection.socket.close(1000);
}

export function waitForAgentClose(
  connection: ConnectedScaleAgent,
): Promise<number> {
  return waitForClose(connection.socket);
}

function agentHeaders(
  accessToken: string,
  sessionId: string,
): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    "x-faultline-contract-version": String(CONTRACT_VERSION),
    "x-faultline-session-id": sessionId,
  };
}

function waitForOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolveOpen, rejectOpen) => {
    const timeout = setTimeout(() => {
      rejectOpen(new Error("Timed out opening Agent WebSocket."));
    }, 10_000);
    socket.once("open", () => {
      clearTimeout(timeout);
      resolveOpen();
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      rejectOpen(new Error(`Agent WebSocket open failed: ${error.message}`));
    });
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timeout);
      rejectOpen(new Error(
        `Agent WebSocket upgrade returned HTTP ${response.statusCode}.`,
      ));
    });
  });
}

function waitForMessage(
  socket: WebSocket,
  predicate: (message: Record<string, any>) => boolean,
): Promise<Record<string, any>> {
  return new Promise((resolveMessage, rejectMessage) => {
    const timeout = setTimeout(() => {
      cleanup();
      rejectMessage(new Error("Timed out waiting for Agent message."));
    }, 10_000);
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const message = JSON.parse(data.toString()) as Record<string, any>;
        if (!predicate(message)) return;
        cleanup();
        resolveMessage(message);
      } catch {
        // Ignore unrelated malformed frames; the broker will close if needed.
      }
    };
    const onClose = (code: number) => {
      cleanup();
      rejectMessage(new Error(
        `Agent socket closed with ${code} before the expected message.`,
      ));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
}

function waitForClose(socket: WebSocket): Promise<number> {
  if (socket.readyState === WebSocket.CLOSED) {
    return Promise.resolve(1006);
  }
  return new Promise((resolveClose, rejectClose) => {
    const timeout = setTimeout(() => {
      rejectClose(new Error("Timed out waiting for Agent socket close."));
    }, 10_000);
    socket.once("close", (code) => {
      clearTimeout(timeout);
      resolveClose(code);
    });
    socket.once("error", () => {
      // A close event carries the authoritative WebSocket result.
    });
  });
}
