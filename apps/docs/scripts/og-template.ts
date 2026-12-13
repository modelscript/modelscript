// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared 1200x630 Open Graph SVG/PNG renderer for ModelScript documentation
// and blog social preview cards.

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderOgMotif, selectOgMotif, type OgMotifId } from "./og-motifs.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.resolve(here, "../docs/public");
// `ms-logo.png` is the dark badge (white MS) for light surfaces.
// `ms-logo-on-dark.png` is the light badge (black MS) for dark surfaces.
const logoOnLightPngPath = path.resolve(publicRoot, "ms-logo.png");
const logoOnDarkPngPath = path.resolve(publicRoot, "ms-logo-on-dark.png");

const cachedLogoDataUris: Partial<Record<"light" | "dark", string | null>> = {};

function getLogoDataUri(theme: "light" | "dark"): string | null {
  if (theme in cachedLogoDataUris) return cachedLogoDataUris[theme] ?? null;
  const imgPath = theme === "light" ? logoOnLightPngPath : logoOnDarkPngPath;
  try {
    const buf = fs.readFileSync(imgPath);
    cachedLogoDataUris[theme] = `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    cachedLogoDataUris[theme] = null;
  }
  return cachedLogoDataUris[theme] ?? null;
}

export interface OgCardOptions {
  title: string;
  subtitle: string;
  eyebrow: string;
  footerMeta: string;
  routeLabel?: string;
  accent?: string;
  accentSecondary?: string;
  tags?: string[];
  motif?: OgMotifId;
  motifSeed?: string;
  motifTelemetry?: string;
  motifWatermark?: string;
  languageGroup?: string;
  matchTags?: string[];
  backgroundImagePath?: string;
  backgroundLayout?: "center" | "left";
  theme?: "dark" | "light";
}

type Rgb = [number, number, number];

function parseHexColor(hex: string): Rgb | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  if (clean.length !== 6) return null;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
}

function toHexColor([r, g, b]: Rgb): string {
  const clamp = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function relativeLuminance([r, g, b]: Rgb): number {
  const linearize = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) {
    const v = l * 255;
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255];
}

/**
 * Adjusts any hex accent color's lightness (preserving hue and saturation)
 * until it meets `minContrast` against `bgRgb`, guaranteeing readable text and
 * badges for arbitrary future post accents.
 */
function resolveAccessibleAccent(hex: string, bgRgb: Rgb, minContrast: number, mode: "darken" | "lighten"): string {
  const rgb = parseHexColor(hex) ?? ([2, 132, 199] as Rgb);
  if (contrastRatio(rgb, bgRgb) >= minContrast) return toHexColor(rgb);

  const [h, s, l] = rgbToHsl(rgb);
  let lo = mode === "darken" ? 0 : l;
  let hi = mode === "darken" ? l : 1;
  let best = hslToRgb(h, s, mode === "darken" ? 0.12 : 0.92);

  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    const candidate = hslToRgb(h, s, mid);
    if (contrastRatio(candidate, bgRgb) >= minContrast) {
      best = candidate;
      if (mode === "darken") lo = mid;
      else hi = mid;
    } else {
      if (mode === "darken") hi = mid;
      else lo = mid;
    }
  }
  return toHexColor(best);
}

function resolveLightAccent(hex: string): string {
  return resolveAccessibleAccent(hex, [255, 255, 255], 4.8, "darken");
}

interface EyebrowPillColors {
  bg: string;
  bgOpacity: string;
  fg: string;
  dot: string;
  stroke: string;
  strokeOpacity: string;
}

function resolveEyebrowPillColors(accent: string, isLight: boolean, overPhoto: boolean): EyebrowPillColors {
  const accentRgb = parseHexColor(accent) ?? ([56, 189, 248] as Rgb);
  if (isLight) {
    // High-opacity light tinted pill surface so busy photos never bleed through small text.
    const bgRgb = mixRgb(accentRgb, [255, 255, 255], 0.9);
    const fg = resolveAccessibleAccent(accent, bgRgb, 6.8, "darken");
    const dot = resolveAccessibleAccent(accent, bgRgb, 4.6, "darken");
    return {
      bg: toHexColor(bgRgb),
      bgOpacity: overPhoto ? "0.92" : "0.96",
      fg,
      dot,
      stroke: fg,
      strokeOpacity: overPhoto ? "0.38" : "0.32",
    };
  }
  const bgRgb = mixRgb([15, 23, 42], accentRgb, 0.14);
  const fg = resolveAccessibleAccent(accent, bgRgb, 6.8, "lighten");
  return {
    bg: toHexColor(bgRgb),
    bgOpacity: overPhoto ? "0.82" : "0.88",
    fg,
    dot: fg,
    stroke: fg,
    strokeOpacity: overPhoto ? "0.48" : "0.40",
  };
}

function getImageDataUri(imgPath: string): string | null {
  try {
    const buf = fs.readFileSync(imgPath);
    const ext = path.extname(imgPath).toLowerCase();
    const mime =
      ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".svg" ? "image/svg+xml" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

export type ResvgConstructor = new (svg: string, opts?: Record<string, unknown>) => { render(): { asPng(): Buffer } };

export async function loadResvg(): Promise<ResvgConstructor | null> {
  const resvgPkg = "@resvg/resvg-js";
  try {
    const mod = (await import(resvgPkg)) as { Resvg?: ResvgConstructor };
    if (mod.Resvg) return mod.Resvg;
  } catch {
    // Fall back to resolving from sibling @modelscript/api workspace package under strict pnpm isolation.
  }
  try {
    const apiPkgPath = path.resolve(here, "../../api/package.json");
    if (fs.existsSync(apiPkgPath)) {
      const apiRequire = createRequire(apiPkgPath);
      const resolved = apiRequire.resolve(resvgPkg);
      const mod = (await import(pathToFileURL(resolved).href)) as { Resvg?: ResvgConstructor };
      return mod.Resvg ?? null;
    }
  } catch {
    // Ignore and return null below.
  }
  return null;
}

export function renderSvgToPng(ResvgCtor: ResvgConstructor, svg: string): Buffer {
  const resvg = new ResvgCtor(svg, {
    fitTo: { mode: "width", value: 1200 },
    font: { loadSystemFonts: true, defaultFontFamily: "Inter" },
  });
  return resvg.render().asPng();
}

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Wraps prose into at most `maxLines` lines using ASCII "..." for truncation
 * so resvg never triggers a font-fallback spacing glitch on U+2026.
 */
export function wrapLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const clean = normalizeText(text);
  if (!clean) return [""];
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  let truncated = false;

  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }

    if (lines.length + 1 >= maxLines) {
      const base = current || word.slice(0, Math.max(1, maxCharsPerLine - 3));
      const trimmed = base.replace(/[.,;:\-—]+$/, "");
      const clipped =
        trimmed.length + 3 <= maxCharsPerLine ? trimmed : trimmed.slice(0, Math.max(1, maxCharsPerLine - 3)).trimEnd();
      lines.push(`${clipped}...`);
      truncated = true;
      break;
    }

    if (current) {
      lines.push(current);
      current = word;
    } else {
      lines.push(word.slice(0, maxCharsPerLine));
      current = word.slice(maxCharsPerLine);
    }
  }

  if (!truncated && current) {
    if (current.length > maxCharsPerLine) {
      lines.push(`${current.slice(0, Math.max(1, maxCharsPerLine - 3)).trimEnd()}...`);
    } else {
      lines.push(current);
    }
  }

  return lines.slice(0, maxLines);
}

function layoutTitle(rawTitle: string): {
  lines: string[];
  fontSize: number;
  lineHeight: number;
  startY: number;
} {
  const clean = normalizeText(rawTitle);
  const oneLine = wrapLines(clean, 21, 2);
  if (oneLine.length === 1 && !oneLine[0]!.endsWith("...")) {
    return { lines: oneLine, fontSize: 60, lineHeight: 70, startY: 232 };
  }

  const twoLines = wrapLines(clean, 25, 2);
  if (twoLines.length <= 2 && !twoLines[twoLines.length - 1]!.endsWith("...")) {
    return { lines: twoLines, fontSize: 50, lineHeight: 60, startY: 214 };
  }

  const threeLines = wrapLines(clean, 29, 3);
  return {
    lines: threeLines,
    fontSize: 42,
    lineHeight: 52,
    startY: threeLines.length >= 3 ? 196 : 214,
  };
}

function renderBrandMark(logoDataUri: string | null, isLight = false): string {
  const backingFill = isLight ? "#18181b" : "#e2e8f0";
  const textFill = isLight ? "#ffffff" : "#0f172a";
  const strokeColor = isLight ? "#0f172a" : "#ffffff";
  const strokeOp = isLight ? "0.18" : "0.24";
  if (logoDataUri) {
    return `<g>
    <rect x="88" y="88" width="44" height="44" rx="10" fill="${backingFill}" />
    <image href="${logoDataUri}" x="88" y="88" width="44" height="44" clip-path="url(#ms-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="88" y="88" width="44" height="44" rx="10" fill="none" stroke="${strokeColor}" stroke-opacity="${strokeOp}" stroke-width="1.2" />
  </g>`;
  }

  // Vector fallback matching the crisp ModelScript "MS" square badge
  return `<g>
    <rect x="88" y="88" width="44" height="44" rx="10" fill="${backingFill}" stroke="${strokeColor}" stroke-opacity="${strokeOp}" stroke-width="1.2" />
    <text x="126" y="124" text-anchor="end" fill="${textFill}" font-family="'Inter', 'DejaVu Sans', sans-serif" font-size="21" font-weight="900" letter-spacing="-0.8">MS</text>
  </g>`;
}

function renderEyebrowPill(eyebrow: string, accent: string, isLight = false): string {
  const label = normalizeText(eyebrow).toUpperCase().slice(0, 34);
  const pillWidth = Math.max(120, Math.round(label.length * 9.3 + 51));
  const pillX = 1112 - pillWidth;
  const pill = resolveEyebrowPillColors(accent, isLight, false);
  return `<g>
    <rect x="${pillX}" y="92" width="${pillWidth}" height="36" rx="18" fill="${pill.bg}" fill-opacity="${pill.bgOpacity}" stroke="${pill.stroke}" stroke-opacity="${pill.strokeOpacity}" stroke-width="1.2" />
    <circle cx="${pillX + 20}" cy="110" r="7" fill="${pill.dot}" fill-opacity="0.22" />
    <circle cx="${pillX + 20}" cy="110" r="3.5" fill="${pill.dot}" />
    <text x="${pillX + 35}" y="115" fill="${pill.fg}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5" font-weight="700" letter-spacing="1.4">${escapeXml(label)}</text>
  </g>`;
}

function renderTagPills(tags: string[], accent: string, isLight = false): string {
  if (tags.length === 0) return "";
  const maxRightX = 835;
  let currentX = 88;
  const parts: string[] = [];
  const fg = isLight ? resolveLightAccent(accent) : accent;
  const pillBg = isLight ? "#f1f5f9" : "#0f172a";
  const pillBgOp = isLight ? "0.95" : "0.88";
  const textCol = isLight ? "#1e293b" : "#e2e8f0";

  for (const rawTag of tags.slice(0, 5)) {
    const label = normalizeText(rawTag).slice(0, 22);
    if (!label) continue;
    const width = Math.max(76, Math.round(label.length * 8.6 + 30));
    if (currentX + width > maxRightX) break;
    parts.push(`<g transform="translate(${currentX}, 446)">
    <rect width="${width}" height="32" rx="16" fill="${pillBg}" fill-opacity="${pillBgOp}" stroke="${fg}" stroke-opacity="0.32" stroke-width="1.2" />
    <text x="${width / 2}" y="21" text-anchor="middle" fill="${textCol}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5" font-weight="600">${escapeXml(label)}</text>
  </g>`);
    currentX += width + 10;
  }

  return parts.join("\n  ");
}

export function renderPhotoGlassCardSvg(opts: OgCardOptions, bgDataUri: string): string {
  const isLight = opts.theme === "light";
  const accent = opts.accent || "#38bdf8";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const pillAccent = isLight ? resolveLightAccent(accent) : accent;
  const eyebrowPill = resolveEyebrowPillColors(accent, isLight, true);
  const logoDataUri = getLogoDataUri(isLight ? "light" : "dark");

  const titleLines = wrapLines(opts.title, 52, 3);
  const titleFontSize = titleLines.length >= 3 ? 34 : titleLines.length === 2 ? 38 : 44;
  const titleLineHeight = Math.round(titleFontSize * 1.24);
  const titleStartY = titleLines.length >= 3 ? 202 : titleLines.length === 2 ? 224 : 252;

  const subLines = wrapLines(opts.subtitle, 84, 3);
  const subStartY = titleStartY + (titleLines.length - 1) * titleLineHeight + 38;

  const eyebrowLabel = normalizeText(opts.eyebrow).toUpperCase().slice(0, 34);
  const eyebrowW = Math.max(110, Math.round(eyebrowLabel.length * 8.2 + 42));

  const titleColor = isLight ? "#0f172a" : "#f8fafc";
  const subColor = isLight ? "#334155" : "#cbd5e1";
  const pillBg = isLight ? "#f1f5f9" : "#0f172a";
  const pillBgOp = isLight ? "0.78" : "0.68";
  const pillText = isLight ? "#0f172a" : "#e2e8f0";

  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="600" y="${titleStartY + idx * titleLineHeight}" text-anchor="middle" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="${titleFontSize}" font-weight="800" letter-spacing="-0.8">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const subSvg = subLines
    .map(
      (line, idx) =>
        `<text x="600" y="${subStartY + idx * 23}" text-anchor="middle" fill="${subColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="16.5" font-weight="400">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const tags = (opts.tags ?? [])
    .slice(0, 4)
    .map((t) => normalizeText(t).slice(0, 20))
    .filter(Boolean);
  const pillWidths = tags.map((t) => Math.max(70, Math.round(t.length * 7.6 + 24)));
  const totalPillsW = pillWidths.reduce((a, b) => a + b, 0) + Math.max(0, pillWidths.length - 1) * 8;
  let pillX = Math.round(600 - totalPillsW / 2);
  const pillsSvg = tags
    .map((label, idx) => {
      const w = pillWidths[idx]!;
      const x = pillX;
      pillX += w + 8;
      return `<g transform="translate(${x}, 444)">
    <rect width="${w}" height="26" rx="13" fill="${pillBg}" fill-opacity="${pillBgOp}" stroke="${pillAccent}" stroke-opacity="0.38" stroke-width="1.2" />
    <text x="${w / 2}" y="17" text-anchor="middle" fill="${pillText}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="600">${escapeXml(label)}</text>
  </g>`;
    })
    .join("\n  ");

  const logoBackingFill = isLight ? "#18181b" : "#e2e8f0";
  const logoFallbackText = isLight ? "#ffffff" : "#0f172a";
  const logoStrokeColor = isLight ? "#0f172a" : "#ffffff";
  const logoStrokeOp = isLight ? "0.2" : "0.35";
  const logoMark = logoDataUri
    ? `<g>
    <rect x="88" y="98" width="44" height="44" rx="10" fill="${logoBackingFill}" />
    <image href="${logoDataUri}" x="88" y="98" width="44" height="44" clip-path="url(#ms-glass-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="88" y="98" width="44" height="44" rx="10" fill="none" stroke="${logoStrokeColor}" stroke-opacity="${logoStrokeOp}" stroke-width="1.2" />
  </g>`
    : `<g>
    <rect x="88" y="98" width="44" height="44" rx="10" fill="${logoBackingFill}" stroke="${logoStrokeColor}" stroke-opacity="${logoStrokeOp}" stroke-width="1.2" />
    <text x="126" y="134" text-anchor="end" fill="${logoFallbackText}" font-family="'Inter', 'DejaVu Sans', sans-serif" font-size="20" font-weight="900" letter-spacing="-0.8">MS</text>
  </g>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="photo-vignette" cx="50%" cy="50%" r="72%">
      <stop offset="0%" stop-color="${isLight ? "#0f172a" : "#040711"}" stop-opacity="${isLight ? "0.04" : "0.18"}" />
      <stop offset="70%" stop-color="${isLight ? "#0f172a" : "#040711"}" stop-opacity="${isLight ? "0.14" : "0.38"}" />
      <stop offset="100%" stop-color="${isLight ? "#0f172a" : "#040711"}" stop-opacity="${isLight ? "0.30" : "0.62"}" />
    </radialGradient>
    <linearGradient id="glass-fill" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${isLight ? "#ffffff" : "#0b1222"}" stop-opacity="${isLight ? "0.62" : "0.56"}" />
      <stop offset="100%" stop-color="${isLight ? "#f8fafc" : "#070b16"}" stop-opacity="${isLight ? "0.70" : "0.66"}" />
    </linearGradient>
    <linearGradient id="glass-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="${isLight ? "0.26" : "0.12"}" />
      <stop offset="42%" stop-color="#ffffff" stop-opacity="${isLight ? "0.06" : "0.03"}" />
      <stop offset="100%" stop-color="${accent}" stop-opacity="${isLight ? "0.05" : "0.05"}" />
    </linearGradient>
    <linearGradient id="accent-bar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#14b8a6" />
      <stop offset="50%" stop-color="${accent}" />
      <stop offset="100%" stop-color="${accentSecondary}" />
    </linearGradient>
    <clipPath id="glass-clip">
      <rect x="36" y="68" width="1128" height="494" rx="24" />
    </clipPath>
    <clipPath id="ms-glass-logo-clip">
      <rect x="88" y="98" width="44" height="44" rx="10" />
    </clipPath>
  </defs>

  <!-- Full-bleed background photograph -->
  <image href="${bgDataUri}" x="0" y="0" width="1200" height="630" preserveAspectRatio="xMidYMid slice" />
  <rect width="1200" height="630" fill="url(#photo-vignette)" />

  <!-- Centered frosted glass card shadow & translucent surface -->
  <rect x="38" y="76" width="1128" height="494" rx="24" fill="#000000" fill-opacity="${isLight ? "0.22" : "0.40"}" />
  <rect x="36" y="68" width="1128" height="494" rx="24" fill="url(#glass-fill)" />
  <rect x="36" y="68" width="1128" height="494" rx="24" fill="url(#glass-sheen)" />
  <g clip-path="url(#glass-clip)">
    <rect x="36" y="68" width="1128" height="4" fill="url(#accent-bar)" />
    <rect x="36" y="72" width="1128" height="1" fill="#ffffff" fill-opacity="${isLight ? "0.7" : "0.18"}" />
  </g>
  <rect x="36" y="68" width="1128" height="494" rx="24" fill="none" stroke="${isLight ? "#ffffff" : "#ffffff"}" stroke-opacity="${isLight ? "0.78" : "0.28"}" stroke-width="1.5" />

  <!-- Glass card top bar -->
  ${logoMark}
  <text x="148" y="128" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="22" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  <g>
    <rect x="${1112 - eyebrowW}" y="104" width="${eyebrowW}" height="32" rx="16" fill="${eyebrowPill.bg}" fill-opacity="${eyebrowPill.bgOpacity}" stroke="${eyebrowPill.stroke}" stroke-opacity="${eyebrowPill.strokeOpacity}" stroke-width="1.2" />
    <circle cx="${1112 - eyebrowW + 18}" cy="120" r="3.5" fill="${eyebrowPill.dot}" />
    <text x="${1112 - eyebrowW + 30}" y="124" fill="${eyebrowPill.fg}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="12" font-weight="700" letter-spacing="1.2">${escapeXml(eyebrowLabel)}</text>
  </g>

  <!-- Centered headline, subtitle & metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Glass card footer -->
  <line x1="88" y1="494" x2="1112" y2="494" stroke="${isLight ? "#94a3b8" : "#ffffff"}" stroke-opacity="${isLight ? "0.34" : "0.14"}" stroke-width="1" />
  <text x="600" y="528" text-anchor="middle" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="14">
    <tspan fill="${isLight ? "#0f172a" : "#f1f5f9"}" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="${isLight ? "#475569" : "#cbd5e1"}">${escapeXml(opts.footerMeta)}</tspan>
  </text>
</svg>
`;
}

function renderLeftPhotoGlassCardSvg(opts: OgCardOptions, bgDataUri: string): string {
  const isLight = opts.theme === "light";
  const accent = opts.accent || "#38bdf8";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const pillAccent = isLight ? resolveLightAccent(accent) : accent;
  const eyebrowPill = resolveEyebrowPillColors(accent, isLight, true);
  const logoDataUri = getLogoDataUri(isLight ? "light" : "dark");

  const cardX = 34;
  const cardY = 96;
  const cardW = 604;
  const cardH = 458;
  const innerX = cardX + 28;
  const innerRight = cardX + cardW - 28;

  const titleLines = wrapLines(opts.title, 37, 4);
  const titleFontSize = titleLines.length >= 4 ? 26.5 : titleLines.length === 3 ? 29.5 : 33;
  const titleLineHeight = Math.round(titleFontSize * 1.25);
  const titleStartY = titleLines.length >= 4 ? 202 : titleLines.length === 3 ? 216 : 236;

  const subLines = wrapLines(opts.subtitle, 66, 3);
  const subStartY = titleStartY + (titleLines.length - 1) * titleLineHeight + 28;

  const eyebrowLabel = normalizeText(opts.eyebrow).toUpperCase().slice(0, 30);
  const eyebrowW = Math.max(106, Math.round(eyebrowLabel.length * 7.9 + 40));

  const titleColor = isLight ? "#0f172a" : "#f8fafc";
  const subColor = isLight ? "#334155" : "#cbd5e1";
  const pillBg = isLight ? "#f1f5f9" : "#0f172a";
  const pillBgOp = isLight ? "0.84" : "0.72";
  const pillText = isLight ? "#0f172a" : "#e2e8f0";

  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="${innerX}" y="${titleStartY + idx * titleLineHeight}" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="${titleFontSize}" font-weight="800" letter-spacing="-0.6">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const subSvg = subLines
    .map(
      (line, idx) =>
        `<text x="${innerX}" y="${subStartY + idx * 22}" fill="${subColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="15" font-weight="400">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const tags = (opts.tags ?? [])
    .slice(0, 4)
    .map((t) => normalizeText(t).slice(0, 22))
    .filter(Boolean);
  let pillX = innerX;
  const pillY = Math.min(440, subStartY + subLines.length * 22 + 18);
  const pillParts: string[] = [];
  for (const label of tags) {
    const w = Math.max(68, Math.round(label.length * 7.6 + 24));
    if (pillX + w > innerRight) break;
    pillParts.push(`<g transform="translate(${pillX}, ${pillY})">
    <rect width="${w}" height="26" rx="13" fill="${pillBg}" fill-opacity="${pillBgOp}" stroke="${pillAccent}" stroke-opacity="0.40" stroke-width="1.2" />
    <text x="${w / 2}" y="17" text-anchor="middle" fill="${pillText}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="600">${escapeXml(label)}</text>
  </g>`);
    pillX += w + 8;
  }
  const pillsSvg = pillParts.join("\n  ");

  const logoBackingFill = isLight ? "#18181b" : "#e2e8f0";
  const logoFallbackText = isLight ? "#ffffff" : "#0f172a";
  const logoStrokeColor = isLight ? "#0f172a" : "#ffffff";
  const logoStrokeOp = isLight ? "0.2" : "0.35";
  const logoMark = logoDataUri
    ? `<g>
    <rect x="${innerX}" y="122" width="32" height="32" rx="8" fill="${logoBackingFill}" />
    <image href="${logoDataUri}" x="${innerX}" y="122" width="32" height="32" clip-path="url(#ms-left-glass-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="${innerX}" y="122" width="32" height="32" rx="8" fill="none" stroke="${logoStrokeColor}" stroke-opacity="${logoStrokeOp}" stroke-width="1" />
  </g>`
    : `<g>
    <rect x="${innerX}" y="122" width="32" height="32" rx="8" fill="${logoBackingFill}" stroke="${logoStrokeColor}" stroke-opacity="${logoStrokeOp}" stroke-width="1" />
    <text x="${innerX + 28}" y="148" text-anchor="end" fill="${logoFallbackText}" font-family="'Inter', 'DejaVu Sans', sans-serif" font-size="15" font-weight="900" letter-spacing="-0.6">MS</text>
  </g>`;

  const rawTel = normalizeText(opts.motifTelemetry || "SYSML2 · EXACT SMT");
  const telemetryText = rawTel.length <= 28 ? rawTel : "SYSML2 · EXACT SMT";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <!-- Seamless vertical sky-to-earth extension behind the left edge so 16:9 photo sits unclipped at 1120x630 -->
    <linearGradient id="left-edge-backdrop" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#08244b" />
      <stop offset="32%" stop-color="#133d6b" />
      <stop offset="56%" stop-color="#2c4e6b" />
      <stop offset="65%" stop-color="#2b2718" />
      <stop offset="100%" stop-color="#14150d" />
    </linearGradient>
    <!-- Feather the left 90px of the 1120x630 photo cleanly into the backdrop -->
    <linearGradient id="photo-left-feather-grad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="8%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="18%" stop-color="#ffffff" stop-opacity="1" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="1" />
    </linearGradient>
    <mask id="photo-left-feather">
      <rect x="0" y="0" width="1200" height="630" fill="url(#photo-left-feather-grad)" />
    </mask>
    <linearGradient id="scrim-vert-fade" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="11%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="20%" stop-color="#ffffff" stop-opacity="1" />
      <stop offset="84%" stop-color="#ffffff" stop-opacity="1" />
      <stop offset="93%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
    <mask id="scrim-vert-mask">
      <rect x="0" y="0" width="1200" height="630" fill="url(#scrim-vert-fade)" />
    </mask>
    <!-- Directional left scrim fading completely away before the rocket plume and tombstone -->
    <linearGradient id="left-scrim" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${isLight ? "#0f172a" : "#030712"}" stop-opacity="${isLight ? "0.26" : "0.52"}" />
      <stop offset="48%" stop-color="${isLight ? "#0f172a" : "#030712"}" stop-opacity="${isLight ? "0.14" : "0.34"}" />
      <stop offset="66%" stop-color="${isLight ? "#0f172a" : "#030712"}" stop-opacity="0" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0" />
    </linearGradient>
    <!-- Left-aligned frosted glass fill with subtle right-edge fade -->
    <linearGradient id="left-glass-fill" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${isLight ? "#ffffff" : "#0a1122"}" stop-opacity="${isLight ? "0.78" : "0.78"}" />
      <stop offset="68%" stop-color="${isLight ? "#f8fafc" : "#09101f"}" stop-opacity="${isLight ? "0.70" : "0.70"}" />
      <stop offset="100%" stop-color="${isLight ? "#f1f5f9" : "#070d1a"}" stop-opacity="${isLight ? "0.56" : "0.54"}" />
    </linearGradient>
    <linearGradient id="left-glass-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="${isLight ? "0.28" : "0.12"}" />
      <stop offset="48%" stop-color="#ffffff" stop-opacity="${isLight ? "0.06" : "0.03"}" />
      <stop offset="100%" stop-color="${accent}" stop-opacity="0.06" />
    </linearGradient>
    <linearGradient id="left-glass-border" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="${isLight ? "0.85" : "0.34"}" />
      <stop offset="72%" stop-color="#ffffff" stop-opacity="${isLight ? "0.62" : "0.22"}" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="${isLight ? "0.38" : "0.12"}" />
    </linearGradient>
    <linearGradient id="left-accent-bar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#14b8a6" />
      <stop offset="55%" stop-color="${accent}" />
      <stop offset="100%" stop-color="${accentSecondary}" stop-opacity="0.45" />
    </linearGradient>
    <clipPath id="left-glass-clip">
      <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" />
    </clipPath>
    <clipPath id="ms-left-glass-logo-clip">
      <rect x="${innerX}" y="122" width="32" height="32" rx="8" />
    </clipPath>
  </defs>

  <!-- Full-canvas backdrop + uncropped 16:9 photo aligned cleanly to the right so rocket & tombstone shine -->
  <rect width="1200" height="630" fill="url(#left-edge-backdrop)" />
  <image href="${bgDataUri}" x="80" y="0" width="1120" height="630" preserveAspectRatio="xMidYMid meet" mask="url(#photo-left-feather)" />
  <rect x="0" y="0" width="1200" height="630" fill="url(#left-scrim)" mask="url(#scrim-vert-mask)" />

  <!-- Left-aligned frosted glass card strictly below top ayah and above bottom quote -->
  <rect x="${cardX + 3}" y="${cardY + 8}" width="${cardW}" height="${cardH}" rx="22" fill="#000000" fill-opacity="${isLight ? "0.20" : "0.42"}" />
  <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" fill="url(#left-glass-fill)" />
  <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" fill="url(#left-glass-sheen)" />
  <g clip-path="url(#left-glass-clip)">
    <rect x="${cardX}" y="${cardY}" width="${cardW}" height="4" fill="url(#left-accent-bar)" />
    <rect x="${cardX}" y="${cardY + 4}" width="${cardW}" height="1" fill="#ffffff" fill-opacity="${isLight ? "0.75" : "0.18"}" />
  </g>
  <rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" fill="none" stroke="url(#left-glass-border)" stroke-width="1.4" />

  <!-- Card top bar -->
  ${logoMark}
  <text x="${innerX + 42}" y="145" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="18.5" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  <g>
    <rect x="${innerRight - eyebrowW}" y="124" width="${eyebrowW}" height="28" rx="14" fill="${eyebrowPill.bg}" fill-opacity="${eyebrowPill.bgOpacity}" stroke="${eyebrowPill.stroke}" stroke-opacity="${eyebrowPill.strokeOpacity}" stroke-width="1.2" />
    <circle cx="${innerRight - eyebrowW + 16}" cy="138" r="3" fill="${eyebrowPill.dot}" />
    <text x="${innerRight - eyebrowW + 27}" y="142" fill="${eyebrowPill.fg}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="700" letter-spacing="1.1">${escapeXml(eyebrowLabel)}</text>
  </g>

  <!-- Left-aligned headline, subtitle & metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Card footer -->
  <line x1="${innerX}" y1="496" x2="${innerRight}" y2="496" stroke="${isLight ? "#94a3b8" : "#ffffff"}" stroke-opacity="${isLight ? "0.38" : "0.16"}" stroke-width="1" />
  <text x="${innerX}" y="527" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5">
    <tspan fill="${isLight ? "#0f172a" : "#f1f5f9"}" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="${isLight ? "#475569" : "#cbd5e1"}">${escapeXml(opts.footerMeta)}</tspan>
  </text>
  <text x="${innerRight}" y="527" text-anchor="end" fill="${pillAccent}" fill-opacity="0.88" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="600">${escapeXml(telemetryText)}</text>
</svg>
`;
}

export function renderOgCardSvg(opts: OgCardOptions): string {
  const bgDataUri = opts.backgroundImagePath ? getImageDataUri(opts.backgroundImagePath) : null;
  if (bgDataUri && opts.backgroundLayout === "left") {
    return renderLeftPhotoGlassCardSvg(opts, bgDataUri);
  }
  const isLight = opts.theme === "light";
  const accent = opts.accent || "#22d3ee";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const displayAccent = isLight ? resolveLightAccent(accent) : accent;
  const logoDataUri = getLogoDataUri(isLight ? "light" : "dark");

  const titleLayout = layoutTitle(opts.title);
  const subMaxLines = 2;
  const subtitleLines = wrapLines(opts.subtitle, 50, subMaxLines);
  const subStartY = titleLayout.startY + (titleLayout.lines.length - 1) * titleLayout.lineHeight + 48;

  const titleColor = isLight ? "#0f172a" : "#f8fafc";
  const subColor = isLight ? "#475569" : "#cbd5e1";

  const titleSvg = titleLayout.lines
    .map(
      (line, idx) =>
        `<text x="88" y="${titleLayout.startY + idx * titleLayout.lineHeight}" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="${titleLayout.fontSize}" font-weight="800" letter-spacing="-0.8">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const subSvg = subtitleLines
    .map(
      (line, idx) =>
        `<text x="88" y="${subStartY + idx * 35}" fill="${subColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="24" font-weight="400">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const pillsSvg = renderTagPills(opts.tags ?? [], accent, isLight);
  const routeText = opts.routeLabel ? normalizeText(opts.routeLabel).slice(0, 40) : "";
  const motif = selectOgMotif({
    motif: opts.motif,
    tags: opts.matchTags ?? opts.tags,
    eyebrow: opts.eyebrow,
    routeLabel: opts.routeLabel,
    title: opts.title,
    languageGroup: opts.languageGroup,
  });
  const motifSvg = renderOgMotif({
    motif,
    seed: opts.motifSeed || opts.routeLabel || opts.title,
    accent: displayAccent,
    accentSecondary: isLight ? resolveLightAccent(accentSecondary) : accentSecondary,
    telemetryLabel: opts.motifTelemetry,
    watermarkText: opts.motifWatermark,
    theme: isLight ? "light" : "dark",
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${isLight ? "#f8fafc" : "#050811"}" />
      <stop offset="55%" stop-color="${isLight ? "#f1f5f9" : "#0a1020"}" />
      <stop offset="100%" stop-color="${isLight ? "#e2e8f0" : "#0d152b"}" />
    </linearGradient>
    <radialGradient id="glow-primary" cx="84%" cy="16%" r="54%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="${isLight ? "0.14" : "0.22"}" />
      <stop offset="60%" stop-color="${accent}" stop-opacity="${isLight ? "0.04" : "0.06"}" />
      <stop offset="100%" stop-color="${accent}" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="glow-secondary" cx="12%" cy="92%" r="48%">
      <stop offset="0%" stop-color="${accentSecondary}" stop-opacity="${isLight ? "0.11" : "0.16"}" />
      <stop offset="100%" stop-color="${accentSecondary}" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="accent-bar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#14b8a6" />
      <stop offset="45%" stop-color="${displayAccent}" />
      <stop offset="100%" stop-color="${accentSecondary}" />
    </linearGradient>
    <linearGradient id="motif-edge" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${displayAccent}" />
      <stop offset="100%" stop-color="${accentSecondary}" />
    </linearGradient>
    <pattern id="cad-grid" width="60" height="60" patternUnits="userSpaceOnUse">
      <path d="M 15 0 V 60 M 30 0 V 60 M 45 0 V 60 M 0 15 H 60 M 0 30 H 60 M 0 45 H 60" stroke="${isLight ? "#64748b" : "#94a3b8"}" stroke-opacity="${isLight ? "0.045" : "0.024"}" stroke-width="1" fill="none" />
      <path d="M 60 0 L 0 0 0 60" stroke="${isLight ? "#64748b" : "#94a3b8"}" stroke-opacity="${isLight ? "0.10" : "0.065"}" stroke-width="1" fill="none" />
    </pattern>
    <clipPath id="card-clip">
      <rect x="36" y="68" width="1128" height="494" rx="24" />
    </clipPath>
    <clipPath id="ms-logo-clip">
      <rect x="88" y="88" width="44" height="44" rx="10" />
    </clipPath>
  </defs>

  <!-- Canvas, subtle blueprint grid & ambient glows (or full-bleed background photograph) -->
  ${
    bgDataUri
      ? `<image href="${bgDataUri}" x="0" y="0" width="1200" height="630" preserveAspectRatio="xMidYMid slice" />
  <rect width="1200" height="630" fill="${isLight ? "#ffffff" : "#040711"}" fill-opacity="${isLight ? "0.24" : "0.42"}" />`
      : `<rect width="1200" height="630" fill="url(#bg)" />
  <rect width="1200" height="630" fill="url(#cad-grid)" />
  <rect width="1200" height="630" fill="url(#glow-primary)" />
  <rect width="1200" height="630" fill="url(#glow-secondary)" />`
  }

  <!-- Frosted glass outer card & clipped top hairline -->
  <rect x="36" y="68" width="1128" height="494" rx="24" fill="${isLight ? "#ffffff" : "#0a1020"}" fill-opacity="${bgDataUri ? (isLight ? "0.72" : "0.62") : isLight ? "0.88" : "0.72"}" />
  <g clip-path="url(#card-clip)">
    <rect x="36" y="68" width="1128" height="4" fill="url(#accent-bar)" />
    <rect x="36" y="72" width="1128" height="1" fill="#ffffff" fill-opacity="${isLight ? "0.7" : "0.08"}" />
    ${motifSvg}
  </g>
  <rect x="36" y="68" width="1128" height="494" rx="24" fill="none" stroke="${isLight ? "#cbd5e1" : "#94a3b8"}" stroke-opacity="${isLight ? "0.9" : "0.18"}" stroke-width="1.2" />

  <!-- Top header: ModelScript logo + wordmark & eyebrow badge -->
  ${renderBrandMark(logoDataUri, isLight)}
  <text x="146" y="119" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="25" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  ${renderEyebrowPill(opts.eyebrow, accent, isLight)}

  <!-- Primary title, subtitle & optional metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Precision footer bar -->
  <line x1="88" y1="494" x2="1112" y2="494" stroke="${isLight ? "#cbd5e1" : "#94a3b8"}" stroke-opacity="${isLight ? "0.75" : "0.16"}" stroke-width="1" />
  <text x="88" y="528" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="16.5">
    <tspan fill="${isLight ? "#0f172a" : "#f1f5f9"}" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="${isLight ? "#475569" : "#94a3b8"}">${escapeXml(opts.footerMeta)}</tspan>
  </text>
  ${
    routeText
      ? `<text x="1112" y="528" text-anchor="end" fill="#64748b" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="15.5">${escapeXml(routeText)}</text>`
      : ""
  }
</svg>
`;
}
