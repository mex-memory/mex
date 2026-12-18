import { useEffect, useState } from "react";

/**
 * Start in dark mode. System follows the OS only when explicitly selected. The choice is a per-browser
 * convenience, so it lives in localStorage and the Hub works the same without it.
 */

export type ThemePreference = "system" | "light" | "dark";
const STORAGE_KEY = "mex-hub-theme";
const ORDER: readonly ThemePreference[] = ["dark", "light", "system"];

export function readThemePreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === "light" || stored === "system" ? stored : "dark";
  } catch {
    return "dark";
  }
}

function systemTheme(): "light" | "dark" {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** Set `data-theme` on <html>, so tokens and the `dark:` variant agree. */
export function applyTheme(preference: ThemePreference = readThemePreference()): "light" | "dark" {
  const resolved = preference === "system" ? systemTheme() : preference;
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

export function nextThemePreference(current: ThemePreference): ThemePreference {
  return ORDER[(ORDER.indexOf(current) + 1) % ORDER.length]!;
}

export function useThemePreference(): [ThemePreference, (next: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);

  useEffect(() => {
    applyTheme(preference);
    if (preference !== "system") return;
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    const follow = () => applyTheme("system");
    query?.addEventListener("change", follow);
    return () => query?.removeEventListener("change", follow);
  }, [preference]);

  const choose = (next: ThemePreference) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch { /* the choice still applies to this tab */ }
    setPreference(next);
  };
  return [preference, choose];
}
