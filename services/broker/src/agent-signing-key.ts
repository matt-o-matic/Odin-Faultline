import { createPublicKey } from "node:crypto";

export function agentSigningAlgorithm(
  value: Record<string, unknown>,
): "ES256" | "EdDSA" {
  if (
    value.kty === "OKP"
    && value.crv === "Ed25519"
    && typeof value.x === "string"
  ) {
    return "EdDSA";
  }
  if (
    value.kty === "EC"
    && value.crv === "P-256"
    && typeof value.x === "string"
    && typeof value.y === "string"
  ) {
    return "ES256";
  }
  throw new Error(
    "Agent device key must be an Ed25519 or P-256 public JWK.",
  );
}

export function assertAgentSigningPublicKey(
  value: Record<string, unknown>,
): void {
  agentSigningAlgorithm(value);
  createPublicKey({ key: value as JsonWebKey, format: "jwk" });
}
