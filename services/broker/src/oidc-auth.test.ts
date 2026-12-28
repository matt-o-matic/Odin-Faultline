import { describe, expect, it } from "vitest";
import {
  normalizeOrganizationId,
} from "./oidc-auth.js";
import { validateIntrospectionClaims } from "./oidc-bearer.js";

describe("OIDC opaque-token introspection", () => {
  const valid = { active: true, iss: "https://identity.example", aud: ["faultline-mobile"], sub: "user-1", exp: 2_000 };

  it("requires active issuer-bound, audience-bound, expiring subject claims", () => {
    expect(() => validateIntrospectionClaims(valid, "https://identity.example", "faultline-mobile", 1_000)).not.toThrow();
    expect(() => validateIntrospectionClaims({ ...valid, iss: "https://evil.example" }, "https://identity.example", "faultline-mobile", 1_000)).toThrow(/issuer/i);
    expect(() => validateIntrospectionClaims({ ...valid, aud: undefined }, "https://identity.example", "faultline-mobile", 1_000)).toThrow(/audience/i);
    expect(() => validateIntrospectionClaims({ ...valid, exp: 999 }, "https://identity.example", "faultline-mobile", 1_000)).toThrow(/expired/i);
    expect(() => validateIntrospectionClaims({ ...valid, sub: undefined }, "https://identity.example", "faultline-mobile", 1_000)).toThrow(/subject/i);
  });
});

describe("OIDC tenant claim normalization", () => {
  it("preserves safe identifiers and rejects lossy aliases", () => {
    expect(normalizeOrganizationId("acme-prod")).toBe("org_acme-prod");
    expect(normalizeOrganizationId("org_acme")).toBe("org_acme");
    expect(() => normalizeOrganizationId("acme/prod")).toThrow(/unsupported characters/i);
    expect(() => normalizeOrganizationId("org_faultline_authentication"))
      .toThrow(/reserved/i);
  });
});
