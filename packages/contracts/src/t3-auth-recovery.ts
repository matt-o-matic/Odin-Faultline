import { z } from "zod";

export const T3AuthRecoveryFailureCodeSchema = z.enum([
  "busy", "device_not_ready", "session_invalid", "session_expired", "cancelled",
  "encrypted_token_invalid", "token_invalid", "token_rejected", "credential_save_failed",
  "automatic_requires_local", "automatic_requires_base_dir", "automatic_unsupported",
  "issuance_failed", "verification_failed", "refresh_failed", "recovery_failed",
]);
export type T3AuthRecoveryFailureCode = z.infer<typeof T3AuthRecoveryFailureCodeSchema>;

export const T3_AUTH_RECOVERY_FAILURE_MESSAGES: Record<T3AuthRecoveryFailureCode, string> = {
  busy: "T3 recovery is already in progress. Wait for it to finish before trying again.",
  device_not_ready: "T3 recovery requires an enrolled Developer with valid local T3 settings.",
  session_invalid: "The token-entry session is invalid or expired. Start token entry again.",
  session_expired: "The token-entry session expired. Start token entry again.",
  cancelled: "T3 recovery was cancelled. Start again.",
  encrypted_token_invalid: "The encrypted token could not be accepted. Start token entry again.",
  token_invalid: "The access token is empty, too large, or invalid. Enter a token of at most 4096 bytes.",
  token_rejected: "T3 did not accept the access token at the configured endpoint. The saved credential was not changed. Check T3 and enter a fresh token.",
  credential_save_failed: "The verified T3 credential could not be saved to the configured file. Check that the Device account can write to its configured credential directory.",
  automatic_requires_local: "Automatic reconnection requires a local T3 endpoint. Enter an access token instead.",
  automatic_requires_base_dir: "Faultline could not identify this T3 environment's local data directory. Start T3 and retry, or configure authRecoveryBaseDir in this Device's T3 settings. You can also enter an access token.",
  automatic_unsupported: "Automatic reconnection is not available on Windows. Enter an access token instead.",
  issuance_failed: "T3 could not issue an access token. Check that npx and t3@0.0.38 are available locally, or enter an access token.",
  verification_failed: "T3 verification failed. Check this Device's current T3 connection details, then reconnect or enter a fresh token.",
  refresh_failed: "T3 connection status could not be refreshed and reported. Verify the connection again.",
  recovery_failed: "T3 recovery did not complete. Check that T3 is running, then try again.",
};

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);

export const T3AuthRecoverySessionSchema = z.object({
  sessionId: z.string().uuid(),
  expiresAt: z.string().datetime({ offset: true }),
  publicKeyJwk: z.object({
    kty: z.literal("RSA"),
    n: Base64UrlSchema.max(1024),
    e: Base64UrlSchema.max(16),
    alg: z.literal("RSA-OAEP-256").optional(),
    ext: z.literal(true).optional(),
    key_ops: z.tuple([z.literal("wrapKey")]).optional(),
  }).strict(),
}).strict();
export type T3AuthRecoverySession = z.infer<typeof T3AuthRecoverySessionSchema>;

export const T3AuthRecoverySubmissionSchema = z.object({
  sessionId: z.string().uuid(),
  wrappedKey: Base64UrlSchema.max(1024),
  iv: Base64UrlSchema.length(16),
  ciphertext: Base64UrlSchema.max(24_000),
}).strict();
export type T3AuthRecoverySubmission = z.infer<typeof T3AuthRecoverySubmissionSchema>;
