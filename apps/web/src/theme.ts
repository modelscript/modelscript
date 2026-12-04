// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { createContext, useContext, useEffect, useState } from "react";

export type Theme = "dark" | "light";

export interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  isOverridden: boolean;
  clearThemeOverride: () => void;
}

const STORAGE_KEY = "ms-theme";

export function getSystemPreferredTheme(): Theme {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function getStoredThemeOverride(): Theme | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark") {
      return stored;
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

/** Returns true when the current route is an embedded iframe surface where URL theme should not clobber stored prefs. */
export function isEmbedRoute(pathname?: string, search?: string): boolean {
  const path = pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const qs = search ?? (typeof window !== "undefined" ? window.location.search : "");
  return /^\/embed(\/|$)/.test(path) || /[?&]embed=(?:1|true)\b/i.test(qs);
}

/** Parses an explicit `?theme=light|dark` query parameter override (case-insensitive). */
export function getUrlThemeOverride(search?: string): Theme | null {
  try {
    const qs = search ?? (typeof window !== "undefined" ? window.location.search : "");
    if (!qs) return null;
    const queryOnly = qs.split("#")[0] ?? "";
    if (!queryOnly) return null;
    const raw = new URLSearchParams(queryOnly).get("theme");
    if (!raw) return null;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "light" || normalized === "dark") {
      return normalized;
    }
  } catch {
    // Ignore URL parse errors
  }
  return null;
}

/**
 * Resolves the initial theme override with precedence:
 * `?theme=light|dark` > `localStorage["ms-theme"]` > `null` (system preference).
 */
export function resolveInitialThemeOverride(): Theme | null {
  const urlTheme = getUrlThemeOverride();
  if (urlTheme) {
    if (!isEmbedRoute()) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(STORAGE_KEY, urlTheme);
        }
      } catch {
        // Ignore storage write errors
      }
    }
    return urlTheme;
  }
  return getStoredThemeOverride();
}

function stripThemeQueryParam(): void {
  try {
    if (typeof window === "undefined" || !window.location.search) return;
    const params = new URLSearchParams(window.location.search);
    if (!params.has("theme")) return;
    params.delete("theme");
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    window.history?.replaceState?.(window.history.state, "", nextUrl);
  } catch {
    // Ignore history API errors
  }
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "dark",
  toggleTheme: () => {},
  setTheme: () => {},
  isOverridden: false,
  clearThemeOverride: () => {},
});

export const useTheme = () => useContext(ThemeContext);

export function hydrateDisplayAccessibilityPreferences(targetRoot?: HTMLElement): void {
  try {
    if (typeof localStorage === "undefined") return;
    const root = targetRoot || (typeof document !== "undefined" ? document.documentElement : null);
    if (!root) return;
    const raw = localStorage.getItem("modelscript_display_accessibility");
    if (!raw) {
      root.style.fontSize = "";
      root.style.removeProperty("--ui-font-scale");
      root.removeAttribute("data-density");
      root.removeAttribute("data-reduced-motion");
      root.removeAttribute("data-high-contrast");
      return;
    }
    const parsed = JSON.parse(raw) as {
      fontScale?: number;
      compactDensity?: boolean;
      reducedMotion?: boolean;
      highContrast?: boolean;
    };
    if (parsed.fontScale === 90 || parsed.fontScale === 100 || parsed.fontScale === 110 || parsed.fontScale === 120) {
      root.style.fontSize = `${parsed.fontScale}%`;
      root.style.setProperty("--ui-font-scale", String(parsed.fontScale / 100));
    }
    if (parsed.compactDensity) {
      root.setAttribute("data-density", "compact");
    } else {
      root.removeAttribute("data-density");
    }
    if (parsed.reducedMotion) {
      root.setAttribute("data-reduced-motion", "true");
    } else {
      root.removeAttribute("data-reduced-motion");
    }
    if (parsed.highContrast) {
      root.setAttribute("data-high-contrast", "true");
    } else {
      root.removeAttribute("data-high-contrast");
    }
  } catch {
    // Ignore storage parse errors
  }
}

export function applyThemeToDom(nextTheme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.getAttribute("data-theme") !== nextTheme) {
    root.setAttribute("data-theme", nextTheme);
  }
  if (root.getAttribute("data-color-mode") !== nextTheme) {
    root.setAttribute("data-color-mode", nextTheme);
  }
  if (root.style.colorScheme !== nextTheme) {
    root.style.colorScheme = nextTheme;
  }
  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    const targetColor = nextTheme === "dark" ? "#18181b" : "#ffffff";
    if (metaThemeColor.getAttribute("content") !== targetColor) {
      metaThemeColor.setAttribute("content", targetColor);
    }
  }
}

export function ThemeContextProvider({ children }: { children: React.ReactNode }) {
  const [themeOverride, setThemeOverride] = useState<Theme | null>(() => resolveInitialThemeOverride());
  const [systemTheme, setSystemTheme] = useState<Theme>(() => getSystemPreferredTheme());

  const theme: Theme = themeOverride ?? systemTheme;

  useEffect(() => {
    applyThemeToDom(theme);
  }, [theme]);

  useEffect(() => {
    hydrateDisplayAccessibilityPreferences();
  }, []);

  // Listen to OS / user agent prefers-color-scheme changes
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = (e: MediaQueryListEvent | MediaQueryList) => {
      setSystemTheme(e.matches ? "dark" : "light");
    };
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleChange);
      return () => media.removeEventListener("change", handleChange);
    }
    const legacyMedia = media as unknown as {
      addListener?: (h: (e: MediaQueryListEvent | MediaQueryList) => void) => void;
      removeListener?: (h: (e: MediaQueryListEvent | MediaQueryList) => void) => void;
    };
    if (typeof legacyMedia.addListener === "function") {
      legacyMedia.addListener(handleChange);
      return () => legacyMedia.removeListener?.(handleChange);
    }
    return undefined;
  }, []);

  // Listen to multi-tab storage synchronization
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        if (e.newValue === "light" || e.newValue === "dark") {
          setThemeOverride(e.newValue);
        } else if (!e.newValue) {
          setThemeOverride(null);
        }
      } else if (e.key === "modelscript_display_accessibility") {
        hydrateDisplayAccessibilityPreferences();
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const changeThemeWithTransition = React.useCallback((newTheme: Theme) => {
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      root.classList.add("theme-transitioning");
      applyThemeToDom(newTheme);
      const cleanup = () => {
        root.classList.remove("theme-transitioning");
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(cleanup);
        });
      } else if (typeof window !== "undefined") {
        window.setTimeout(cleanup, 32);
      }
    }
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(STORAGE_KEY, newTheme);
      }
    } catch {
      // Ignore storage write errors
    }
    stripThemeQueryParam();
    setThemeOverride(newTheme);
  }, []);

  const clearThemeOverride = React.useCallback(() => {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage write errors
    }
    stripThemeQueryParam();
    const targetTheme = getSystemPreferredTheme();
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      root.classList.add("theme-transitioning");
      applyThemeToDom(targetTheme);
      const cleanup = () => {
        root.classList.remove("theme-transitioning");
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(cleanup);
        });
      } else if (typeof window !== "undefined") {
        window.setTimeout(cleanup, 32);
      }
    }
    setThemeOverride(null);
  }, []);

  const toggleTheme = React.useCallback(() => {
    const currentAttr = typeof document !== "undefined" ? document.documentElement.getAttribute("data-theme") : null;
    const currentTheme: Theme = currentAttr === "light" || currentAttr === "dark" ? currentAttr : theme;
    changeThemeWithTransition(currentTheme === "dark" ? "light" : "dark");
  }, [theme, changeThemeWithTransition]);

  const contextValue = React.useMemo(
    () => ({
      theme,
      toggleTheme,
      setTheme: changeThemeWithTransition,
      isOverridden: themeOverride !== null,
      clearThemeOverride,
    }),
    [theme, toggleTheme, changeThemeWithTransition, themeOverride, clearThemeOverride],
  );

  return React.createElement(ThemeContext.Provider, { value: contextValue }, children);
}
