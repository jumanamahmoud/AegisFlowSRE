// The viewer's own display preferences, kept in this browser: colour theme,
// 12- or 24-hour clock, and the time zone times are shown in (detected from
// the computer unless chosen).

import { useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "system";
export type Clock = "24" | "12";

export interface Preferences {
  theme: Theme;
  clock: Clock;
  /** null: use the computer's time zone. */
  timeZone: string | null;
}

import { PREFERENCES_KEY } from "@/lib/theme-script";

export { PREFERENCES_KEY };
const DEFAULTS: Preferences = { theme: "light", clock: "24", timeZone: null };

let cache: Preferences | null = null;
const listeners = new Set<() => void>();

function read(): Preferences {
  if (typeof window === "undefined") return DEFAULTS;
  try {
    const saved = JSON.parse(window.localStorage.getItem(PREFERENCES_KEY) ?? "{}") as Partial<Preferences>;
    return {
      theme: saved.theme === "dark" || saved.theme === "system" ? saved.theme : "light",
      clock: saved.clock === "12" ? "12" : "24",
      timeZone: typeof saved.timeZone === "string" && saved.timeZone ? saved.timeZone : null,
    };
  } catch {
    return DEFAULTS;
  }
}

export function getPreferences(): Preferences {
  if (typeof window === "undefined") return DEFAULTS;
  if (!cache) cache = read();
  return cache;
}

export function setPreferences(changes: Partial<Preferences>): void {
  cache = { ...getPreferences(), ...changes };
  try {
    window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify(cache));
  } catch {
    // private browsing: still applies until the page is closed
  }
  applyTheme(cache.theme);
  listeners.forEach((l) => l());
}

/** Forget the cached copy (tests). */
export function resetPreferencesCache(): void {
  cache = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePreferences(): Preferences {
  return useSyncExternalStore(subscribe, getPreferences, () => DEFAULTS);
}

/** The computer's time zone, e.g. "America/Sao_Paulo". */
export function detectedTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** The time zone times are shown in: the one chosen in Settings, else the computer's. */
export function viewerTimeZone(): string | null {
  return getPreferences().timeZone ?? detectedTimeZone();
}

export function prefersDark(theme: Theme): boolean {
  if (theme === "dark") return true;
  if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function applyTheme(theme: Theme = getPreferences().theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", prefersDark(theme));
}
