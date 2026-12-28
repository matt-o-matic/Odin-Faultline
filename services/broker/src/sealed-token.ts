import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const algorithm = "aes-256-gcm";

export function sealToken(value: unknown, secret: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(algorithm, key(secret), nonce);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return [nonce, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

export function openToken<T>(token: string, secret: string): T | undefined {
  try {
    const [nonceValue, tagValue, ciphertextValue, extra] = token.split(".");
    if (!nonceValue || !tagValue || !ciphertextValue || extra) return undefined;
    const nonce = Buffer.from(nonceValue, "base64url");
    const tag = Buffer.from(tagValue, "base64url");
    if (nonce.length !== 12 || tag.length !== 16) return undefined;
    const decipher = createDecipheriv(algorithm, key(secret), nonce);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertextValue, "base64url")), decipher.final()]).toString("utf8")) as T;
  } catch { return undefined; }
}

function key(secret: string): Buffer {
  if (secret.length < 32) throw new Error("FAULTLINE_SESSION_SECRET must contain at least 32 characters.");
  return createHash("sha256").update(secret, "utf8").digest();
}
