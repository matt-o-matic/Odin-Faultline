import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fetchAuthState, loginPortal, logoutPortal, setupPortal, type AuthState } from "./api.js";
import {
  authenticationUnavailable,
  loginAfterSessionEnd,
} from "./auth-state.js";

interface AuthContextValue {
  auth: AuthState;
  login(password: string): Promise<void>;
  setup(displayName: string, password: string): Promise<void>;
  logout(): Promise<void>;
  retry(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [auth, setAuth] = useState<AuthState>({ state: "loading" });
  const refreshInFlight = useRef<Promise<void> | undefined>(undefined);
  const refresh = useCallback(() => {
    if (refreshInFlight.current) return refreshInFlight.current;
    const pending = fetchAuthState()
      .then((state) => setAuth(state))
      .catch(() => setAuth(authenticationUnavailable))
      .finally(() => {
        if (refreshInFlight.current === pending) {
          refreshInFlight.current = undefined;
        }
      });
    refreshInFlight.current = pending;
    return pending;
  }, []);

  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    const unauthorized = () => void refresh();
    window.addEventListener("faultline:unauthorized", unauthorized);
    return () => window.removeEventListener("faultline:unauthorized", unauthorized);
  }, [refresh]);

  const value = useMemo<AuthContextValue>(() => ({
    auth,
    login: async (password) => setAuth(await loginPortal(password)),
    setup: async (displayName, password) => setAuth(await setupPortal(displayName, password)),
    logout: async () => {
      await logoutPortal();
      setAuth(loginAfterSessionEnd);
    },
    retry: refresh,
  }), [auth, refresh]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
