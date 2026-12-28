import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
export const OAUTH_PENDING_SECRET = "__faultline_oauth_pending_v1__";

export interface EncryptedEmailCredential {
  version: 2;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface EmailCredentialAad {
  organizationId: string;
  credentialId: string;
  adapterId: string;
}

export function encryptEmailCredential(secret: string, keyMaterial: string, aad: EmailCredentialAad): string {
  if (!secret) throw new Error("Email credential cannot be empty.");
  const key = credentialKey(keyMaterial);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(credentialAad(aad));
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({ version: 2, iv: iv.toString("base64url"), tag: tag.toString("base64url"), ciphertext: ciphertext.toString("base64url") } satisfies EncryptedEmailCredential);
}

export function decryptEmailCredential(value: string, keyMaterial: string, aad: EmailCredentialAad): string {
  let encrypted: EncryptedEmailCredential;
  try {
    encrypted = JSON.parse(value) as EncryptedEmailCredential;
  } catch {
    throw new Error("Stored email credential is invalid.");
  }
  if (encrypted.version !== 2 || !encrypted.iv || !encrypted.tag || !encrypted.ciphertext) throw new Error("Stored email credential is invalid.");
  try {
    const decipher = createDecipheriv(ALGORITHM, credentialKey(keyMaterial), Buffer.from(encrypted.iv, "base64url"));
    decipher.setAAD(credentialAad(aad));
    decipher.setAuthTag(Buffer.from(encrypted.tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Stored email credential could not be decrypted.");
  }
}

export function emailCredentialKeyFromEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.FAULTLINE_EMAIL_CREDENTIAL_KEY?.trim();
  if (!value) throw new Error("FAULTLINE_EMAIL_CREDENTIAL_KEY is required for email mailbox credentials.");
  return value;
}

function credentialKey(material: string): Buffer {
  const raw = Buffer.from(material, /^[a-f0-9]{64}$/iu.test(material) ? "hex" : "base64");
  if (raw.length !== 32) throw new Error("Email credential encryption key must be 32 bytes.");
  return raw;
}

function credentialAad(aad: EmailCredentialAad): Buffer {
  const value = `${aad.organizationId}\0${aad.credentialId}\0${aad.adapterId}`;
  return Buffer.from(value, "utf8");
}
