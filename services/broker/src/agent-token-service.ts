import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AgentInventory } from "@faultline/contracts";
import { replaceFileAtomically } from "./atomic-file.js";

interface TokenKey {
  kid: string;
  publicKey: JsonWebKey;
  privateKey?: JsonWebKey;
  createdAt: string;
  verifyUntil?: string;
}

interface KeyRing { schemaVersion: 1; activeKid: string; keys: TokenKey[] }
interface AgentTokenClaims {
  iss: "faultline-broker";
  aud: "faultline-agent";
  sub: string;
  organizationId: string;
  agentType: string;
  iat: number;
  exp: number;
  jti: string;
}

export class AgentTokenService {
  private constructor(private readonly ring: KeyRing, private readonly filePath?: string) {}

  static async create(filePath: string): Promise<AgentTokenService> {
    const configured = process.env.FAULTLINE_AGENT_TOKEN_KEY_RING?.trim();
    if (configured) return new AgentTokenService(validateRing(JSON.parse(configured) as KeyRing));
    try {
      return new AgentTokenService(validateRing(JSON.parse(await readFile(filePath, "utf8")) as KeyRing), filePath);
    } catch {
      const key = generateKey();
      const ring: KeyRing = { schemaVersion: 1, activeKid: key.kid, keys: [key] };
      await persist(filePath, ring);
      return new AgentTokenService(ring, filePath);
    }
  }

  mint(agent: AgentInventory, expiresAt: string): string {
    const active = this.ring.keys.find((key) => key.kid === this.ring.activeKid);
    if (!active?.privateKey) throw new Error("The active agent-token key has no signing material.");
    const now = Math.floor(Date.now() / 1_000);
    const claims: AgentTokenClaims = {
      iss: "faultline-broker",
      aud: "faultline-agent",
      sub: agent.id,
      organizationId: agent.organizationId,
      agentType: agent.type,
      iat: now,
      exp: Math.floor(new Date(expiresAt).getTime() / 1_000),
      jti: randomUUID(),
    };
    const header = encode({ alg: "EdDSA", typ: "JWT", kid: active.kid });
    const payload = encode(claims);
    const signature = sign(null, Buffer.from(`${header}.${payload}`), createPrivateKey({ key: active.privateKey, format: "jwk" })).toString("base64url");
    return `${header}.${payload}.${signature}`;
  }

  verify(token: string): AgentTokenClaims | undefined {
    try {
      const [headerValue, payloadValue, signatureValue, extra] = token.split(".");
      if (!headerValue || !payloadValue || !signatureValue || extra) return undefined;
      const header = JSON.parse(Buffer.from(headerValue, "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
      if (header.alg !== "EdDSA" || typeof header.kid !== "string") return undefined;
      const key = this.ring.keys.find((candidate) => candidate.kid === header.kid);
      if (!key || (key.verifyUntil && key.verifyUntil <= new Date().toISOString())) return undefined;
      if (!verify(null, Buffer.from(`${headerValue}.${payloadValue}`), createPublicKey({ key: key.publicKey, format: "jwk" }), Buffer.from(signatureValue, "base64url"))) return undefined;
      const claims = JSON.parse(Buffer.from(payloadValue, "base64url").toString("utf8")) as AgentTokenClaims;
      const now = Math.floor(Date.now() / 1_000);
      if (claims.iss !== "faultline-broker" || claims.aud !== "faultline-agent" || !claims.sub || !claims.organizationId || claims.exp <= now || claims.iat > now + 300) return undefined;
      return claims;
    } catch { return undefined; }
  }

  async rotate(overlapMinutes = 90): Promise<string> {
    if (!this.filePath) throw new Error("Environment-managed token keys rotate through the deployment secret, not the broker API.");
    const current = this.ring.keys.find((key) => key.kid === this.ring.activeKid);
    if (current) current.verifyUntil = new Date(Date.now() + Math.max(60, overlapMinutes) * 60_000).toISOString();
    const next = generateKey();
    this.ring.keys.push(next);
    this.ring.activeKid = next.kid;
    this.ring.keys = this.ring.keys.filter((key) => !key.verifyUntil || key.verifyUntil > new Date().toISOString());
    await persist(this.filePath, this.ring);
    return next.kid;
  }
}

function generateKey(): TokenKey {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    kid: `atk_${randomUUID()}`,
    privateKey: privateKey.export({ format: "jwk" }),
    publicKey: publicKey.export({ format: "jwk" }),
    createdAt: new Date().toISOString(),
  };
}

function validateRing(value: KeyRing): KeyRing {
  if (value.schemaVersion !== 1 || !value.activeKid || !Array.isArray(value.keys) || !value.keys.length) throw new Error("Invalid agent token key ring.");
  const active = value.keys.find((key) => key.kid === value.activeKid);
  if (!active?.privateKey) throw new Error("Agent token key ring has no active private key.");
  for (const key of value.keys) createPublicKey({ key: key.publicKey, format: "jwk" });
  return value;
}

async function persist(path: string, ring: KeyRing): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(ring, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await replaceFileAtomically(temporary, path);
}

function encode(value: unknown): string { return Buffer.from(JSON.stringify(value), "utf8").toString("base64url"); }
