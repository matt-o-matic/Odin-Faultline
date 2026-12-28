import {
  T3AuthRecoveryFailureCodeSchema, T3AuthRecoverySessionSchema,
  T3_AUTH_RECOVERY_FAILURE_MESSAGES, type T3AuthRecoveryFailureCode,
  type T3AuthRecoverySession, type CommandRecord, type CommandPayload,
} from "@faultline/contracts";
import { request } from "./api.js";
import { withApiActivity, waitForApiPoll } from "./api-activity.js";

export type T3TokenSession = T3AuthRecoverySession;

export class T3RecoveryError extends Error {
  constructor(readonly reasonCode: T3AuthRecoveryFailureCode) {
    super(T3_AUTH_RECOVERY_FAILURE_MESSAGES[reasonCode]);
  }
}

export function tokenSession(result: CommandRecord["result"]): T3TokenSession {
  const parsed = T3AuthRecoverySessionSchema.safeParse(result);
  if (!parsed.success) throw new T3RecoveryError("session_invalid");
  if (!(Date.parse(parsed.data.expiresAt) > Date.now())) throw new T3RecoveryError("session_expired");
  return parsed.data;
}

export async function encryptT3Token(agentId: string, session: T3TokenSession, token: string) {
  tokenSession(session as unknown as CommandRecord["result"]);
  const publicKey = await crypto.subtle.importKey("jwk", session.publicKeyJwk,
    { name: "RSA-OAEP", hash: "SHA-256" }, false, ["wrapKey"]);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(token);
  try {
    if (plaintext.byteLength > 4096 || !token.trim()) throw new T3RecoveryError("token_invalid");
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv,
      additionalData: new TextEncoder().encode(`faultline:t3-auth:${agentId}:${session.sessionId}`),
    }, key, plaintext);
    const wrappedKey = await crypto.subtle.wrapKey("raw", key, publicKey, "RSA-OAEP");
    return { sessionId: session.sessionId, wrappedKey: base64url(wrappedKey), iv: base64url(iv), ciphertext: base64url(ciphertext) };
  } finally {
    plaintext.fill(0);
  }
}

function base64url(value: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function runT3Command(
  agentId: string,
  payload: CommandPayload,
  signal: AbortSignal,
  onState: (state: string) => void,
): Promise<CommandRecord> {
  return withApiActivity(async (signal) => {
    const timeout = AbortSignal.timeout(180_000);
    const bounded = AbortSignal.any([signal, timeout]);
    let command = await request<CommandRecord>("/api/commands", {
      method: "POST", signal: bounded,
      body: JSON.stringify({ target: { kind: "agent", agentId }, type: payload.type, payload }),
    });
    while (true) {
      bounded.throwIfAborted();
      if (command.state === "succeeded") return command;
      if (["failed", "cancelled", "rejected", "expired", "dead-letter"].includes(command.state)) {
        const code = T3AuthRecoveryFailureCodeSchema.safeParse(command.result?.reasonCode);
        throw new T3RecoveryError(code.success ? code.data : "recovery_failed");
      }
      onState(command.state === "running" ? "Checking T3 connection…" : "Queued. Waiting for the Device…");
      await waitForApiPoll(bounded);
      command = await request<CommandRecord>(`/api/commands/${encodeURIComponent(command.envelope.commandId)}`, { signal: bounded });
    }
  }, { signal });
}
