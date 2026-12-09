// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared 1200x630 Open Graph SVG/PNG renderer for ModelScript documentation
// and blog social preview cards.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderOgMotif, selectOgMotif, type OgMotifId } from "./og-motifs.js";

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
  motif?: OgMotifId;
  motifSeed?: string;
  motifTelemetry?: string;
  motifWatermark?: string;
  languageGroup?: string;
  matchTags?: string[];
  backgroundImagePath?: string;
  theme?: "dark" | "light";
}

function resolveLightAccent(hex: string): string {
  const lower = hex.trim().toLowerCase();
  if (lower === "#38bdf8" || lower === "#22d3ee") return "#0284c7";
  if (lower === "#818cf8" || lower === "#a78bfa") return "#4f46e5";
  if (lower === "#34d399" || lower === "#10b981") return "#059669";
  if (lower === "#fbbf24" || lower === "#f59e0b") return "#d97706";
  if (lower === "#f472b6" || lower === "#fb7185") return "#e11d48";
  return "#0284c7";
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

function renderBrandMark(logoDataUri: string | null, isLight = false): string {
  const strokeColor = isLight ? "#94a3b8" : "#ffffff";
  const strokeOp = isLight ? "0.4" : "0.24";
  if (logoDataUri) {
    return `<g>
    <rect x="88" y="78" width="44" height="44" rx="10" fill="#e2e8f0" />
    <image href="${logoDataUri}" x="88" y="78" width="44" height="44" clip-path="url(#ms-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="88" y="78" width="44" height="44" rx="10" fill="none" stroke="${strokeColor}" stroke-opacity="${strokeOp}" stroke-width="1.2" />
  </g>`;
  }

  // Vector fallback matching the crisp ModelScript "MS" square badge
  return `<g>
    <rect x="88" y="78" width="44" height="44" rx="10" fill="#e2e8f0" stroke="${strokeColor}" stroke-opacity="${strokeOp}" stroke-width="1.2" />
    <text x="126" y="114" text-anchor="end" fill="#0f172a" font-family="'Inter', 'DejaVu Sans', sans-serif" font-size="21" font-weight="900" letter-spacing="-0.8">MS</text>
  </g>`;
}

function renderEyebrowPill(eyebrow: string, accent: string, isLight = false): string {
  const label = normalizeText(eyebrow).toUpperCase().slice(0, 34);
  const pillWidth = Math.max(132, Math.round(label.length * 10.6 + 58));
  const pillX = 1112 - pillWidth;
  const fg = isLight ? resolveLightAccent(accent) : accent;
  const fillOp = isLight ? "0.1" : "0.12";
  const strokeOp = isLight ? "0.32" : "0.38";
  return `<g>
    <rect x="${pillX}" y="82" width="${pillWidth}" height="36" rx="18" fill="${fg}" fill-opacity="${fillOp}" stroke="${fg}" stroke-opacity="${strokeOp}" stroke-width="1.2" />
    <circle cx="${pillX + 20}" cy="100" r="7" fill="${fg}" fill-opacity="0.22" />
    <circle cx="${pillX + 20}" cy="100" r="3.5" fill="${fg}" />
    <text x="${pillX + 35}" y="105" fill="${fg}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="13.5" font-weight="700" letter-spacing="1.4">${escapeXml(label)}</text>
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

function renderPhotoGlassCardSvg(opts: OgCardOptions, bgDataUri: string): string {
  const isLight = opts.theme === "light";
  const accent = opts.accent || "#38bdf8";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const pillAccent = isLight ? resolveLightAccent(accent) : accent;
  const logoDataUri = getLogoDataUri();

  const titleLines = wrapLines(opts.title, 38, 3);
  const titleFontSize = titleLines.length >= 3 ? 29 : titleLines.length === 2 ? 34 : 38;
  const titleLineHeight = Math.round(titleFontSize * 1.24);
  const titleStartY = titleLines.length >= 3 ? 222 : titleLines.length === 2 ? 240 : 262;

  const subLines = wrapLines(opts.subtitle, 62, 3);
  const subStartY = titleStartY + (titleLines.length - 1) * titleLineHeight + 30;

  const eyebrowLabel = normalizeText(opts.eyebrow).toUpperCase().slice(0, 34);
  const eyebrowW = Math.max(118, Math.round(eyebrowLabel.length * 8.6 + 44));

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
      return `<g transform="translate(${x}, 398)">
    <rect width="${w}" height="26" rx="13" fill="${pillBg}" fill-opacity="${pillBgOp}" stroke="${pillAccent}" stroke-opacity="0.38" stroke-width="1.2" />
    <text x="${w / 2}" y="17" text-anchor="middle" fill="${pillText}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="600">${escapeXml(label)}</text>
  </g>`;
    })
    .join("\n  ");

  const logoMark = logoDataUri
    ? `<g>
    <rect x="242" y="143" width="32" height="32" rx="8" fill="#e2e8f0" />
    <image href="${logoDataUri}" x="242" y="143" width="32" height="32" clip-path="url(#ms-glass-logo-clip)" preserveAspectRatio="xMidYMid slice" />
    <rect x="242" y="143" width="32" height="32" rx="8" fill="none" stroke="${isLight ? "#94a3b8" : "#ffffff"}" stroke-opacity="0.35" stroke-width="1" />
  </g>`
    : `<rect x="242" y="143" width="32" height="32" rx="8" fill="#e2e8f0" />`;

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
      <rect x="210" y="117" width="780" height="396" rx="24" />
    </clipPath>
    <clipPath id="ms-glass-logo-clip">
      <rect x="242" y="143" width="32" height="32" rx="8" />
    </clipPath>
  </defs>

  <!-- Full-bleed background photograph -->
  <image href="${bgDataUri}" x="0" y="0" width="1200" height="630" preserveAspectRatio="xMidYMid slice" />
  <rect width="1200" height="630" fill="url(#photo-vignette)" />

  <!-- Centered frosted glass card shadow & translucent surface -->
  <rect x="212" y="125" width="780" height="396" rx="24" fill="#000000" fill-opacity="${isLight ? "0.22" : "0.40"}" />
  <rect x="210" y="117" width="780" height="396" rx="24" fill="url(#glass-fill)" />
  <rect x="210" y="117" width="780" height="396" rx="24" fill="url(#glass-sheen)" />
  <g clip-path="url(#glass-clip)">
    <rect x="210" y="117" width="780" height="4" fill="url(#accent-bar)" />
    <rect x="210" y="121" width="780" height="1" fill="#ffffff" fill-opacity="${isLight ? "0.7" : "0.18"}" />
  </g>
  <rect x="210" y="117" width="780" height="396" rx="24" fill="none" stroke="${isLight ? "#ffffff" : "#ffffff"}" stroke-opacity="${isLight ? "0.78" : "0.28"}" stroke-width="1.5" />

  <!-- Glass card top bar -->
  ${logoMark}
  <text x="284" y="166" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="19" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  <g>
    <rect x="${958 - eyebrowW}" y="145" width="${eyebrowW}" height="28" rx="14" fill="${pillAccent}" fill-opacity="${isLight ? "0.11" : "0.15"}" stroke="${pillAccent}" stroke-opacity="${isLight ? "0.38" : "0.45"}" stroke-width="1.2" />
    <circle cx="${958 - eyebrowW + 16}" cy="159" r="3" fill="${pillAccent}" />
    <text x="${958 - eyebrowW + 27}" y="163" fill="${pillAccent}" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="11.5" font-weight="700" letter-spacing="1.2">${escapeXml(eyebrowLabel)}</text>
  </g>

  <!-- Centered headline, subtitle & metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Glass card footer -->
  <line x1="242" y1="446" x2="958" y2="446" stroke="${isLight ? "#94a3b8" : "#ffffff"}" stroke-opacity="${isLight ? "0.34" : "0.14"}" stroke-width="1" />
  <text x="600" y="480" text-anchor="middle" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="14">
    <tspan fill="${isLight ? "#0f172a" : "#f1f5f9"}" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="${isLight ? "#475569" : "#cbd5e1"}">${escapeXml(opts.footerMeta)}</tspan>
  </text>
</svg>
`;
}

export function renderOgCardSvg(opts: OgCardOptions): string {
  if (opts.backgroundImagePath) {
    const bgDataUri = getImageDataUri(opts.backgroundImagePath);
    if (bgDataUri) {
      return renderPhotoGlassCardSvg(opts, bgDataUri);
    }
  }
  const isLight = opts.theme === "light";
  const accent = opts.accent || "#22d3ee";
  const accentSecondary = opts.accentSecondary || "#818cf8";
  const displayAccent = isLight ? resolveLightAccent(accent) : accent;
  const logoDataUri = getLogoDataUri();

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
      <rect x="36" y="36" width="1128" height="558" rx="24" />
    </clipPath>
    <clipPath id="ms-logo-clip">
      <rect x="88" y="78" width="44" height="44" rx="10" />
    </clipPath>
  </defs>

  <!-- Canvas, subtle blueprint grid & ambient glows -->
  <rect width="1200" height="630" fill="url(#bg)" />
  <rect width="1200" height="630" fill="url(#cad-grid)" />
  <rect width="1200" height="630" fill="url(#glow-primary)" />
  <rect width="1200" height="630" fill="url(#glow-secondary)" />

  <!-- Frosted glass outer card & clipped top hairline -->
  <rect x="36" y="36" width="1128" height="558" rx="24" fill="${isLight ? "#ffffff" : "#0a1020"}" fill-opacity="${isLight ? "0.88" : "0.72"}" />
  <g clip-path="url(#card-clip)">
    <rect x="36" y="36" width="1128" height="4" fill="url(#accent-bar)" />
    <rect x="36" y="40" width="1128" height="1" fill="#ffffff" fill-opacity="${isLight ? "0.7" : "0.08"}" />
    ${motifSvg}
  </g>
  <rect x="36" y="36" width="1128" height="558" rx="24" fill="none" stroke="${isLight ? "#cbd5e1" : "#94a3b8"}" stroke-opacity="${isLight ? "0.9" : "0.18"}" stroke-width="1.2" />

  <!-- Top header: ModelScript logo + wordmark & eyebrow badge -->
  ${renderBrandMark(logoDataUri, isLight)}
  <text x="146" y="109" fill="${titleColor}" font-family="'Inter', 'DejaVu Sans', 'Liberation Sans', sans-serif" font-size="25" font-weight="700" letter-spacing="-0.4">ModelScript</text>
  ${renderEyebrowPill(opts.eyebrow, accent, isLight)}

  <!-- Primary title, subtitle & optional metadata pills -->
  ${titleSvg}
  ${subSvg}
  ${pillsSvg}

  <!-- Precision footer bar -->
  <line x1="88" y1="514" x2="1112" y2="514" stroke="${isLight ? "#cbd5e1" : "#94a3b8"}" stroke-opacity="${isLight ? "0.75" : "0.16"}" stroke-width="1" />
  <text x="88" y="550" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="16.5">
    <tspan fill="${isLight ? "#0f172a" : "#f1f5f9"}" font-weight="600">modelscript.org</tspan><tspan fill="#64748b">  ·  </tspan><tspan fill="${isLight ? "#475569" : "#94a3b8"}">${escapeXml(opts.footerMeta)}</tspan>
  </text>
  ${
    routeText
      ? `<text x="1112" y="550" text-anchor="end" fill="#64748b" font-family="'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="15.5">${escapeXml(routeText)}</text>`
      : ""
  }
</svg>
`;
}
