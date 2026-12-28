import type { AuthState } from "./api.js";

export function loginAfterSessionEnd(current: AuthState): AuthState {
  const method = authenticationMethod(current);
  return method
    ? { state: "login", method }
    : { state: "unavailable" };
}

export function authenticationUnavailable(current: AuthState): AuthState {
  const method = authenticationMethod(current);
  return method
    ? { state: "unavailable", method }
    : { state: "unavailable" };
}

function authenticationMethod(
  state: AuthState,
): "local" | "oidc" | undefined {
  if (state.state === "setup") return "local";
  if ("method" in state) return state.method;
  return undefined;
}
