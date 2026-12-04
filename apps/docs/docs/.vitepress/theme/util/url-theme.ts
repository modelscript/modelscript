// SPDX-License-Identifier: AGPL-3.0-or-later

export type ThemeMode = "dark" | "light";

/**
 * Appends or updates the `theme=light|dark` query parameter on a URL while
 * preserving existing query parameters and hash fragments.
 */
export function withThemeParam(url: string, theme: ThemeMode): string {
  const hashIdx = url.indexOf("#");
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";

  const qIdx = withoutHash.indexOf("?");
  const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const existingQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";

  const params = new URLSearchParams(existingQuery);
  params.set("theme", theme);
  const qs = params.toString();

  return `${base}?${qs}${hash}`;
}

/**
 * Returns true if `href` targets a ModelScript platform surface (`modelscript.net`,
 * local workbench/platform origin, or `/vscode/workbench`) that should inherit
 * the active landing-page theme via `?theme=light|dark`.
 */
export function isModelScriptPlatformUrl(href: string, localNetworkOrigin?: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  if (/^(?:mailto|tel|javascript|data|blob):/i.test(trimmed)) return false;

  if (/^\/vscode\/workbench(?:[/?#]|$)/.test(trimmed)) {
    return true;
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname || "/";
    if (pathname.startsWith("/api/") || pathname.startsWith("/static/") || pathname.startsWith("/vscode-static/")) {
      return false;
    }

    const host = parsed.hostname.toLowerCase();
    if (host === "modelscript.net" || host.endsWith(".modelscript.net")) {
      return true;
    }

    if (localNetworkOrigin) {
      const localParsed = new URL(localNetworkOrigin);
      if (parsed.origin === localParsed.origin) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}
