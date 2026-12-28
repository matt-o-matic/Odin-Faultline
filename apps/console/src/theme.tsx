import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type ThemePreference = "system" | "light" | "dark";
type ResolvedTheme = "light" | "dark";

interface ThemeContextValue {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference(value: ThemePreference): void;
  toggle(): void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);
const storageKey = "faultline.theme";

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => {
    const stored = localStorage.getItem(storageKey);
    return stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
  });
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  const resolved = preference === "system" ? systemTheme : preference;

  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemTheme(media.matches ? "dark" : "light");
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
    document.querySelector('meta[name="theme-color"]')?.setAttribute(
      "content",
      resolved === "dark" ? "#08111f" : "#f4f7fb",
    );
  }, [resolved]);

  const value = useMemo<ThemeContextValue>(() => ({
    preference,
    resolved,
    setPreference: (next) => { localStorage.setItem(storageKey, next); setPreferenceState(next); },
    toggle: () => {
      const next = resolved === "dark" ? "light" : "dark";
      localStorage.setItem(storageKey, next);
      setPreferenceState(next);
    },
  }), [preference, resolved]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme must be used inside ThemeProvider");
  return value;
}
