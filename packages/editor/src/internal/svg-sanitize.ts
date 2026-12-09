// SPDX-License-Identifier: AGPL-3.0-or-later

import DOMPurify from "dompurify";
import { adaptSvgMarkupForTheme, resolveCurrentThemeIsDark } from "./svg-theme";

export { adaptSvgMarkupForTheme, resolveCurrentThemeIsDark };

export interface SanitizeSvgOptions {
  isFullScreen?: boolean | undefined;
  maxHeight?: string | undefined;
  isDark?: boolean | undefined;
}

const SANITIZE_SVG_CACHE_LIMIT = 256;
const sanitizedBaseSvgCache = new Map<string, string>();
const sanitizedThemedSvgCache = new Map<string, string>();

/** Fast deterministic 64-bit string fingerprint (two 32-bit FNV-1a lanes + length) to avoid storing multi-MB strings as Map keys. */
function hashCacheKey(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${str.length}:${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

const SHARED_SVG_DEF_IDS = [
  "shadow",
  "grad-cylinder-horizontal",
  "grad-cylinder-vertical",
  "grad-sphere",
  "marker-classic",
  "marker-hollow-triangle",
  "marker-diamond",
  "marker-hollow-diamond",
];

function scopeSvgDefIds(svg: string, scopeSuffix: string): string {
  const safeSuffix = scopeSuffix.replace(/[^A-Za-z0-9_-]/g, "");
  let out = svg;
  for (const defId of SHARED_SVG_DEF_IDS) {
    if (out.includes(`id="${defId}"`) || out.includes(`url(#${defId})`)) {
      const nextId = `${defId}-${safeSuffix}`.replace(/"/g, "");
      out = out.replaceAll(`id="${defId}"`, `id="${nextId}"`).replaceAll(`url(#${defId})`, `url(#${nextId})`);
    }
  }
  return out;
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, limit = SANITIZE_SVG_CACHE_LIMIT): void {
  if (map.size >= limit && !map.has(key)) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

/**
 * Sanitizes untrusted SVG markup via DOMPurify, scopes shared `<defs>` IDs,
 * normalizes root sizing, and adapts colors for light/dark themes.
 */
export function sanitizeSvgMarkup(rawSvg: string, options?: SanitizeSvgOptions): string {
  if (!rawSvg) return "";
  const isDark = resolveCurrentThemeIsDark(options?.isDark);
  const maxH = options?.maxHeight ?? (options?.isFullScreen ? "none" : "360px");
  const svgHash = hashCacheKey(rawSvg);
  const themedCacheKey = `${isDark ? "d" : "l"}|${maxH}|${svgHash}`;
  const cachedThemed = sanitizedThemedSvgCache.get(themedCacheKey);
  if (cachedThemed !== undefined) return cachedThemed;

  const baseCacheKey = `${maxH}|${svgHash}`;
  let baseSanitized = sanitizedBaseSvgCache.get(baseCacheKey);
  if (baseSanitized === undefined) {
    // Strip any @import rules from embedded SVG styles to prevent font-swapping and CSSOM reflows
    const noImportSvg = rawSvg.replace(/@import\s+(?:url\([^)]+\)|['"][^'"]+['"])\s*;?/gi, "");
    // Restrict <use> tags to local fragment identifiers (#id) only
    const safeUseSvg = noImportSvg.replace(/<(?:svg:)?use\b([^>]*?)>/gi, (match) => {
      return match.replace(/\b(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi, (attrMatch, hrefVal) => {
        return hrefVal.startsWith("#") ? attrMatch : "";
      });
    });
    const sanitized = DOMPurify.sanitize(safeUseSvg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ALLOW_DATA_ATTR: true,
      ADD_TAGS: ["use", "style"],
      ADD_ATTR: [
        "target",
        "href",
        "xlink:href",
        "viewBox",
        "preserveAspectRatio",
        "marker-end",
        "marker-start",
        "style",
        "data-fmu",
        "data-node",
        "data-id",
        "data-kind",
        "data-line-index",
        "data-reqif-id",
        "data-xmi-id",
        "data-magicdraw-diagram",
      ],
    });
    const scopedSanitized = scopeSvgDefIds(sanitized, svgHash.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24));
    baseSanitized = scopedSanitized.replace(/<svg\b([^>]*)>/i, (_match, attrs: string) => {
      const existingStyle = /\sstyle=["']([^"']*)["']/i.exec(attrs)?.[1] ?? "";
      const bgMatch = /\bbackground(?:-color)?\s*:\s*([^;]+)/i.exec(existingStyle);
      const preservedBg = bgMatch ? `background-color:${bgMatch[1]!.trim()};border-radius:6px;` : "";
      const cleanedAttrs = attrs.replace(/\sstyle=["'][^"']*["']/i, "");
      return `<svg${cleanedAttrs} style="${preservedBg}width:100%;max-width:100%;height:auto;max-height:${maxH};display:block;margin:0 auto;">`;
    });
    setBoundedMap(sanitizedBaseSvgCache, baseCacheKey, baseSanitized);
  }

  const out = adaptSvgMarkupForTheme(baseSanitized, isDark);
  setBoundedMap(sanitizedThemedSvgCache, themedCacheKey, out);
  return out;
}
