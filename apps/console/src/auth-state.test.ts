import { describe, expect, it } from "vitest";
import {
  authenticationUnavailable,
  loginAfterSessionEnd,
} from "./auth-state.js";
import type { AuthState } from "./api.js";

const oidcSession = {
  state: "authenticated",
  method: "oidc",
  user: {
    displayName: "Operator",
    organizationId: "org_test",
    roles: ["tenant-admin"],
  },
} satisfies AuthState;

describe("portal authentication state transitions", () => {
  it.each([
    ["an authenticated OIDC session returns 401", oidcSession, "oidc"],
    ["an OIDC logout", { state: "login", method: "oidc" }, "oidc"],
    ["a broker-reported local login", { state: "login", method: "local" }, "local"],
  ] as const)("keeps the broker-reported method after %s", (_case, current, method) => {
    expect(loginAfterSessionEnd(current)).toEqual({ state: "login", method });
  });

  it("does not infer local authentication from a transient status failure", () => {
    expect(authenticationUnavailable(oidcSession)).toEqual({
      state: "unavailable",
      method: "oidc",
    });
    expect(authenticationUnavailable({ state: "loading" })).toEqual({
      state: "unavailable",
    });
  });
});
