// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared 1200x630 Open Graph SVG/PNG renderer for ModelScript documentation
// and blog social preview cards.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.resolve(here, "../docs/public");
const logoPngPath = path.resolve(publicRoot, "ms-logo-light.png");

let cachedLogoDataUri: string | null | undefined;

function getLogoDataUri(): string | null {
  if (cachedLogoDataUri !== undefined) return cachedLogoDataUri;
  try {
    const buf = fs.readFileSync(logoPngPath);
    cachedLogoDataUri = `data:image/png;base64,${buf.toString("base64")}`;
  } catch {
    cachedLogoDataUri = null;
  }
  return cachedLogoDataUri;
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
}

export type ResvgConstructor = new (svg: string, opts?: Record<string, unknown>) => { render(): { asPng(): Buffer } };

export async function loadResvg(): Promise<ResvgConstructor | null> {
  try {
    const resvgPkg = "@resvg/resvg-js";
    const mod = (await import(resvgPkg)) as { Resvg?: ResvgConstructor };
    return mod.Resvg ?? null;
  } catch {
    return null;
  }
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

function renderBrandMark(logoDataUri: string | null): string {
  if (logoDataUri) {
    return `<g>
    <rect x="88" y="78" width="44" height="44" rx="10" fill="#e2e8f0" />
    <image href="${logoDataUri}" x="88" y="78" width="44" height="44" clip-path="url(#ms-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="88" y="78" width="44" height="44" rx="10" fill="none" stroke="#ffffff" stroke-opacity="0.24" stroke-width="1.2" />
  </g>`;
  }

  // Vector fallback matching the crisp ModelScript "MS" square badge
  return `<g>
    <rect x="88" y="78" width="44" height="44" rx="10" fill="#e2e8f0" stroke="#ffffff" stroke-opacity="0.24" stroke-width="1.2" />
    <text x="126" y="114" text-anchor="end" fill="#0f172a" font-family="'Inter', 'DejaVu Sans', sans-serif" font-size="21" font-weight="900" letter-spacing="-0.8">MS</text>
  </g>`;
}

function renderEyebrowPill(eyebrow: string, accent: string): string {
  const label = normalizeText(eyebrow).toUpperCase().slice(0, 34);
  const pillWidth = Math.max(132, Math.round(label.length * 10.6 + 58));
  const pillX = 1112 - pillWidth;
  return `<g>
    <rect x="${pillX}" y="82" width="${pillWidth}" height="36" rx="18" fill="${accent}" fill-opacity="0.12" stroke="${accent}" stroke-opacity="0.38" stroke-width="1.2" />
    <circle cx="${pillX + 20}" cy="100" r="7" fill="${accent}" fill-opacity="0.22" />
    <circle cx="${pillX + 20}" cy="100" r="3.5" fill="${accent}" />
    <text x="${pillX + 35}" y="105" fill="${accent}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5" font-weight="700" letter-spacing="1.4">${escapeXml(label)}</text>
  </g>`;
}

function renderGeometricMotif(accent: string, accentSecondary: string): string {
  return `<g opacity="0.9">
    <!-- Concentric engineering compass rings -->
    <circle cx="1010" cy="300" r="168" fill="none" stroke="#94a3b8" stroke-opacity="0.09" stroke-width="1" />
    <circle cx="1010" cy="300" r="126" fill="none" stroke="${accent}" stroke-opacity="0.18" stroke-width="1.2" stroke-dasharray="6 6" />
    <circle cx="1010" cy="300" r="82" fill="none" stroke="${accentSecondary}" stroke-opacity="0.22" stroke-width="1.2" />
    <circle cx="1010" cy="300" r="38" fill="${accent}" fill-opacity="0.06" stroke="${accent}" stroke-opacity="0.28" stroke-width="1.2" />

    <!-- Precision CAD crosshairs -->
    <line x1="830" y1="300" x2="1150" y2="300" stroke="#94a3b8" stroke-opacity="0.1" stroke-width="1" />
    <line x1="1010" y1="120" x2="1010" y2="480" stroke="#94a3b8" stroke-opacity="0.1" stroke-width="1" />
    <line x1="896" y1="186" x2="1124" y2="414" stroke="#94a3b8" stroke-opacity="0.07" stroke-width="1" />

    <!-- Computable Digital Thread node graph -->
    <path d="M 896 226 L 964 196 L 1058 232 L 1010 300 L 926 352 L 1034 396 L 1098 320 L 1058 232" fill="none" stroke="url(#motif-edge)" stroke-width="2" stroke-opacity="0.58" />
    <path d="M 964 196 L 1010 300 L 1098 320" fill="none" stroke="${accent}" stroke-width="1.4" stroke-opacity="0.35" stroke-dasharray="4 4" />

    <!-- Graph nodes with halos -->
    <circle cx="896" cy="226" r="10" fill="${accent}" fill-opacity="0.18" />
    <circle cx="896" cy="226" r="4.5" fill="${accent}" />

    <circle cx="964" cy="196" r="11" fill="${accentSecondary}" fill-opacity="0.2" />
    <circle cx="964" cy="196" r="5" fill="#f8fafc" stroke="${accentSecondary}" stroke-width="2" />

    <circle cx="1058" cy="232" r="10" fill="${accent}" fill-opacity="0.18" />
    <circle cx="1058" cy="232" r="4.5" fill="${accent}" />

    <circle cx="1010" cy="300" r="14" fill="${accent}" fill-opacity="0.22" />
    <circle cx="1010" cy="300" r="6.5" fill="#f8fafc" stroke="${accent}" stroke-width="2.5" />

    <circle cx="926" cy="352" r="9" fill="${accentSecondary}" fill-opacity="0.18" />
    <circle cx="926" cy="352" r="4" fill="${accentSecondary}" />

    <circle cx="1034" cy="396" r="11" fill="${accent}" fill-opacity="0.18" />
    <circle cx="1034" cy="396" r="5" fill="#f8fafc" stroke="${accent}" stroke-width="2" />

    <circle cx="1098" cy="320" r="9" fill="${accentSecondary}" fill-opacity="0.18" />
    <circle cx="1098" cy="320" r="4" fill="${accentSecondary}" />

    <!-- Corner registration ticks -->
    <path d="M 852 152 h 14 M 852 152 v 14" stroke="#94a3b8" stroke-opacity="0.25" stroke-width="1.4" fill="none" />
    <path d="M 1118 448 h -14 M 1118 448 v -14" stroke="#94a3b8" stroke-opacity="0.25" stroke-width="1.4" fill="none" />
  </g>`;
}

function renderTagPills(tags: string[], accent: string): string {
  if (tags.length === 0) return "";
  const maxRightX = 835;
  let currentX = 88;
  const parts: string[] = [];

  for (const rawTag of tags.slice(0, 5)) {
    const label = normalizeText(rawTag).slice(0, 22);
    if (!label) continue;
    const width = Math.max(76, Math.round(label.length * 8.6 + 30));
    if (currentX + width > maxRightX) break;
    parts.push(`<g transform="translate(${currentX}, 446)">
    <rect width="${width}" height="32" rx="16" fill="#0f172a" fill-opacity="0.88" stroke="${accent}" stroke-opacity="0.32" stroke-width="1.2" />
    <text x="${width / 2}" y="21" text-anchor="middle" fill="#e2e8f0" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5" font-weight="600">${escapeXml(label)}</text>
  </g>`);
    currentX += width + 10;
  }

  return parts.join("\n  ");
}

export function renderOgCardSvg(opts: OgCardOptions): string {
  const accent = opts.accent || "#22d3ee";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const logoDataUri = getLogoDataUri();

  const titleLayout = layoutTitle(opts.title);
  const subMaxLines = 2;
  const subtitleLines = wrapLines(opts.subtitle, 50, subMaxLines);
  const subStartY = titleLayout.startY + (titleLayout.lines.length - 1) * titleLayout.lineHeight + 48;

  const titleSvg = titleLayout.lines
    .map(
      (line, idx) =>
        `<text x="88" y="${titleLayout.startY + idx * titleLayout.lineHeight}" fill="#f8fafc" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="${titleLayout.fontSize}" font-weight="800" letter-spacing="-0.8">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const subSvg = subtitleLines
    .map(
      (line, idx) =>
        `<text x="88" y="${subStartY + idx * 35}" fill="#cbd5e1" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="24" font-weight="400">${escapeXml(line)}</text>`,
    )
    .join("\n  ");

  const pillsSvg = renderTagPills(opts.tags ?? [], accent);
  const routeText = opts.routeLabel ? normalizeText(opts.routeLabel).slice(0, 40) : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#050811" />
      <stop offset="55%" stop-color="#0a1020" />
      <stop offset="100%" stop-color="#0d152b" />
    </linearGradient>
    <radialGradient id="glow-primary" cx="84%" cy="16%" r="54%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.22" />
      <stop offset="60%" stop-color="${accent}" stop-opacity="0.06" />
      <stop offset="100%" stop-color="${accent}" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="glow-secondary" cx="12%" cy="92%" r="48%">
      <stop offset="0%" stop-color="${accentSecondary}" stop-opacity="0.16" />
      <stop offset="100%" stop-color="${accentSecondary}" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="accent-bar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#14b8a6" />
      <stop offset="45%" stop-color="${accent}" />
      <stop offset="100%" stop-color="${accentSecondary}" />
    </linearGradient>
    <linearGradient id="motif-edge" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${accent}" />
      <stop offset="100%" stop-color="${accentSecondary}" />
    </linearGradient>
    <pattern id="cad-grid" width="60" height="60" patternUnits="userSpaceOnUse">
      <path d="M 15 0 V 60 M 30 0 V 60 M 45 0 V 60 M 0 15 H 60 M 0 30 H 60 M 0 45 H 60" stroke="#94a3b8" stroke-opacity="0.024" stroke-width="1" fill="none" />
      <path d="M 60 0 L 0 0 0 60" stroke="#94a3b8" stroke-opacity="0.065" stroke-width="1" fill="none" />
    </pattern>
    <clipPath id="card-clip">
      <rect x="36" y="36" width="1128" height="558" rx="24" />
    </clipPath>
    <clipPath id="ms-logo-clip">
      <rect x="88" y="78" width="44" height="44" rx="10" />
    </clipPath>
  </defs>

  <!-- Obsidian canvas, subtle blueprint grid & ambient glows -->
  <rect width="1200" height="630" fill="url(#bg)" />
  <rect width="1200" height="630" fill="url(#cad-grid)" />
  <rect width="1200" height="630" fill="url(#glow-primary)" />
  <rect width="1200" height="630" fill="url(#glow-secondary)" />

  <!-- Frosted glass outer card & clipped top hairline -->
  <rect x="36" y="36" width="1128" height="558" rx="24" fill="#0a1020" fill-opacity="0.72" />
  <g clip-path="url(#card-clip)">
    <rect x="36" y="36" width="1128" height="4" fill="url(#accent-bar)" />
    <rect x="36" y="40" width="1128" height="1" fill="#ffffff" fill-opacity="0.08" />
    ${renderGeometricMotif(accent, accentSecondary)}
  </g>
  <rect x="36" y="36" width="1128" height="558" rx="24" fill="none" stroke="#94a3b8" stroke-opacity="0.18" stroke-width="1.2" />

  <!-- Top header: ModelScript logo + wordmark & eyebrow badge -->
  ${renderBrandMark(logoDataUri)}
  <text x="146" y="109" fill="#f8fafc" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="25" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  ${renderEyebrowPill(opts.eyebrow, accent)}

  <!-- Primary title, subtitle & optional metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Precision footer bar -->
  <line x1="88" y1="514" x2="1112" y2="514" stroke="#94a3b8" stroke-opacity="0.16" stroke-width="1" />
  <text x="88" y="550" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="16.5">
    <tspan fill="#f1f5f9" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="#94a3b8">${escapeXml(opts.footerMeta)}</tspan>
  </text>
  ${
    routeText
      ? `<text x="1112" y="550" text-anchor="end" fill="#64748b" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="15.5">${escapeXml(routeText)}</text>`
      : ""
  }
</svg>
`;
}
