// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Configuration options for dark-mode perceptual color adaptation.
 */
export interface DarkModeColorOptions {
  /**
   * Whether dark mode adaptation is active.
   * If false, colors and SVGs are returned unchanged.
   * @default true
   */
  isDark?: boolean | undefined;

  /**
   * Target container or canvas surface background color in CSS hex or rgb format
   * (e.g. "#1e1e1e", "#131622", "#0f172a").
   * Used to guarantee APCA / WCAG minimum contrast ratios against the specific surface.
   * @default "#121212"
   */
  targetBg?: string | undefined;

  /**
   * Chroma threshold in Oklch space below which colors are treated as neutral/achromatic
   * (black, white, greys) and subjected to lightness inversion.
   * Colors with chroma above this threshold preserve their semantic hue and saturation.
   * @default 0.04
   */
  chromaThreshold?: number | undefined;

  /**
   * Minimum perceived lightness floor (in Oklch [0, 1]) for chromatic colors on dark surfaces.
   * Dark saturated colors like crimson red (#c8102e) or navy blue (#000080) are boosted
   * so they remain vivid and legible against dark themes without inverting their hue.
   * @default 0.65
   */
  minChromaticLightness?: number | undefined;

  /**
   * Whether full-bleed white background bounding-box rectangles (e.g., width="200" height="200"
   * or width="100%" height="100%") should be made transparent (fill="none") so icons blend
   * seamlessly into dark mode parent cards.
   * @default true
   */
  stripBackgroundRects?: boolean | undefined;

  /**
   * Rendering context hint:
   * - `"canvas"` (default): full-scale diagram canvas where standard contrast floors apply.
   * - `"icon"`: compact 16–24px sidebar/tree/palette icon where chromatic strokes and fills
   *   receive a higher perceptual lightness floor and thin schematic strokes are boosted to
   *   prevent sub-pixel anti-aliasing dimming.
   * @default "canvas"
   */
  context?: "canvas" | "icon" | undefined;

  /**
   * Target rendered icon size in CSS pixels when `context === "icon"`.
   * Used to compute the minimum stroke-width floor in SVG viewBox units.
   * @default 20
   */
  iconSizePx?: number | undefined;
}

/** Clamp and round to 0-255. */
function clamp255(v: number): number {
  return Math.round(Math.max(0, Math.min(255, v)));
}

/** Convert sRGB gamma-compressed channel [0, 1] to linear luminance. */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Convert linear luminance [0, 1] to sRGB gamma-compressed channel. */
function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
}

/** Convert sRGB [0, 1] to Oklab [L, a, b]. */
function srgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bVal = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  return [L, a, bVal];
}

/** Convert Oklab [L, a, b] to linear sRGB [r, g, b]. */
function oklabToLinearSrgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767439362 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  return [lr, lg, lb];
}

/** Convert sRGB [0, 1] to Oklch [L, C, h] (L in [0, 1], C >= 0, h in [0, 360)). */
function srgbToOklch(r: number, g: number, b: number): [number, number, number] {
  const [L, a, bVal] = srgbToOklab(r, g, b);
  const C = Math.sqrt(a * a + bVal * bVal);
  let h = (Math.atan2(bVal, a) * 180) / Math.PI;
  if (h < 0) h += 360;
  return [L, C, h];
}

/** Convert Oklch [L, C, h] back to sRGB [0-255] with gamut mapping preserving hue. */
function oklchToSrgb(L: number, C: number, h: number): [number, number, number] {
  const hRad = (h * Math.PI) / 180;
  let curC = C;
  let a = curC * Math.cos(hRad);
  let b = curC * Math.sin(hRad);
  let [lr, lg, lb] = oklabToLinearSrgb(L, a, b);

  // Gamut mapping: if color falls outside sRGB gamut, binary-search reduction of C
  // while strictly preserving Lightness (L) and Hue (h).
  const EPSILON = 1e-4;
  if (lr < -EPSILON || lr > 1 + EPSILON || lg < -EPSILON || lg > 1 + EPSILON || lb < -EPSILON || lb > 1 + EPSILON) {
    let low = 0;
    let high = curC;
    for (let i = 0; i < 12; i++) {
      const mid = (low + high) / 2;
      a = mid * Math.cos(hRad);
      b = mid * Math.sin(hRad);
      [lr, lg, lb] = oklabToLinearSrgb(L, a, b);
      if (lr >= 0 && lr <= 1 && lg >= 0 && lg <= 1 && lb >= 0 && lb <= 1) {
        low = mid;
      } else {
        high = mid;
      }
    }
    curC = low;
    a = curC * Math.cos(hRad);
    b = curC * Math.sin(hRad);
    [lr, lg, lb] = oklabToLinearSrgb(L, a, b);
  }

  return [clamp255(linearToSrgb(lr) * 255), clamp255(linearToSrgb(lg) * 255), clamp255(linearToSrgb(lb) * 255)];
}

/** Common CSS/SVG named colors mapped to sRGB [r, g, b]. */
const NAMED_CSS_COLORS: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  blue: [0, 0, 255],
  green: [0, 128, 0],
  lime: [0, 255, 0],
  yellow: [255, 255, 0],
  cyan: [0, 255, 255],
  aqua: [0, 255, 255],
  magenta: [255, 0, 255],
  fuchsia: [255, 0, 255],
  navy: [0, 0, 128],
  darkblue: [0, 0, 139],
  mediumblue: [0, 0, 205],
  royalblue: [65, 105, 225],
  steelblue: [70, 130, 180],
  dodgerblue: [30, 144, 255],
  midnightblue: [25, 25, 112],
  teal: [0, 128, 128],
  darkgreen: [0, 100, 0],
  forestgreen: [34, 139, 34],
  seagreen: [46, 139, 87],
  olive: [128, 128, 0],
  orange: [255, 165, 0],
  darkorange: [255, 140, 0],
  gold: [255, 215, 0],
  crimson: [220, 20, 60],
  darkred: [139, 0, 0],
  maroon: [128, 0, 0],
  brown: [165, 42, 42],
  purple: [128, 0, 128],
  indigo: [75, 0, 130],
  violet: [238, 130, 238],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  darkgray: [169, 169, 169],
  darkgrey: [169, 169, 169],
  dimgray: [105, 105, 105],
  dimgrey: [105, 105, 105],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  silver: [192, 192, 192],
  gainsboro: [220, 220, 220],
  whitesmoke: [245, 245, 245],
  slategray: [112, 128, 144],
  slategrey: [112, 128, 144],
  darkslategray: [47, 79, 79],
  darkslategrey: [47, 79, 79],
  beige: [245, 245, 220],
  ivory: [255, 255, 240],
  linen: [250, 240, 230],
  cornsilk: [255, 248, 220],
  wheat: [245, 222, 179],
};

/**
 * Perceptual hue compensation when lifting deep royal/indigo blues (e.g. #0000ff, h ≈ 264°)
 * to higher lightness in dark mode. Shifting slightly toward cerulean/sky (~250°) avoids
 * sRGB gamut-wall desaturation and yields crisp, luminous electrical blues.
 */
function compensateBlueHue(origL: number, targetL: number, h: number): number {
  if (h >= 252 && h <= 282 && targetL > origL) {
    const lift = Math.min(1, (targetL - origL) / 0.28);
    const pull = 1 - Math.abs(h - 264) / 18;
    if (pull > 0) {
      return h - 12 * lift * pull;
    }
  }
  return h;
}

/** Parse CSS color string (hex, rgb/rgba, or named CSS color) to [r, g, b, alpha]. */
function parseCssColor(color: string): { r: number; g: number; b: number; alpha?: number | undefined } | null {
  const trimmed = color.trim();
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgbMatch) {
    const r = parseInt(rgbMatch[1] ?? "0", 10);
    const g = parseInt(rgbMatch[2] ?? "0", 10);
    const b = parseInt(rgbMatch[3] ?? "0", 10);
    const alpha = rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : undefined;
    return { r, g, b, alpha };
  }

  const hexMatch = trimmed.match(/^#([0-9a-fA-F]{3,8})$/);
  if (hexMatch) {
    let hex = hexMatch[1] ?? "";
    let alpha: number | undefined;

    if (hex.length === 3) {
      hex = hex[0]! + hex[0]! + hex[1] + hex[1] + hex[2] + hex[2];
    } else if (hex.length === 4) {
      alpha = parseInt(hex[3]! + hex[3]!, 16) / 255;
      hex = hex[0]! + hex[0]! + hex[1] + hex[1] + hex[2] + hex[2];
    } else if (hex.length === 8) {
      alpha = parseInt(hex.slice(6, 8), 16) / 255;
      hex = hex.slice(0, 6);
    }

    if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return { r, g, b, alpha };
    }
  }

  const named = NAMED_CSS_COLORS[trimmed.toLowerCase()];
  if (named) {
    return { r: named[0], g: named[1], b: named[2] };
  }

  return null;
}

const colorCache = new Map<string, string>();
const MAX_CACHE_SIZE = 2000;

/**
 * Adapt a single CSS color for dark mode using split-path Oklch perceptual adaptation.
 * - Achromatic neutrals (black, white, greys) undergo smooth lightness inversion (black -> off-white, white -> dark).
 * - Pastels and light canvas backgrounds (cream, beige, peach) invert to dark tinted tones.
 * - Chromatic colors (red, blue, green, yellow, etc.) strictly preserve their hue and chroma,
 *   with an adaptive lightness floor ensuring vibrant contrast against dark surfaces.
 */
export function adaptColorForDarkMode(
  color: string,
  options?: DarkModeColorOptions,
  role?: "stroke" | "text" | "fill" | "general",
): string {
  if (options?.isDark === false) return color;

  const roleKey = role ?? "general";
  const contextKey = options?.context ?? "canvas";
  const cacheKey = `${color}::${options?.targetBg ?? ""}::${options?.minChromaticLightness ?? ""}::${roleKey}::${contextKey}`;
  const cached = colorCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const parsed = parseCssColor(color);
  if (!parsed) {
    colorCache.set(cacheKey, color);
    return color;
  }

  const { r, g, b, alpha } = parsed;
  const [L, C, h] = srgbToOklch(r / 255, g / 255, b / 255);

  const chromaThreshold = options?.chromaThreshold ?? 0.04;
  const isNeutral = C < chromaThreshold;
  const isPastel = C < 0.12 && L >= 0.65;

  let targetBgL = 0.12;
  if (options?.targetBg) {
    const parsedBg = parseCssColor(options.targetBg);
    if (parsedBg) {
      const [bgL] = srgbToOklch(parsedBg.r / 255, parsedBg.g / 255, parsedBg.b / 255);
      targetBgL = bgL;
    }
  }

  let outR: number;
  let outG: number;
  let outB: number;

  const isIconContext = options?.context === "icon";
  const iconLightnessBoost = isIconContext ? 0.08 : 0;

  if (role === "text") {
    // Text in dark mode must ALWAYS be clearly legible against dark surfaces
    if (isNeutral || isPastel) {
      // Both black text (L=0) and white text (L=1) map to crisp off-white in dark mode
      const textL = 0.93;
      [outR, outG, outB] = oklchToSrgb(textL, 0, 0);
    } else {
      // Chromatic text: ensure minimum lightness 0.75 (0.80 in compact icons)
      const textL = Math.min(0.9, Math.max(0.75 + (isIconContext ? 0.05 : 0), L));
      const textH = compensateBlueHue(L, textL, h);
      [outR, outG, outB] = oklchToSrgb(textL, Math.min(C, 0.28), textH);
    }
  } else if (role === "stroke") {
    // Strokes/lines/wires/axes must NEVER be crushed to invisible dark grey in dark mode
    if (isNeutral) {
      // S-curve inversion preserving high contrast for foreground lines
      // Dark grey lines like #5f5f5f (L=0.48) map to L >= 0.78, #c0c0c0 (L=0.81) maps to L >= 0.68
      const t = Math.max(0, Math.min(1, L));
      const strokeL = Math.max(
        isIconContext ? 0.74 : 0.68,
        Math.min(0.93, 0.93 - 0.25 * Math.pow(t, 1.2) - 0.45 * Math.pow(t, 3.5)),
      );
      [outR, outG, outB] = oklchToSrgb(strokeL, 0, 0);
    } else {
      // Chromatic stroke: respect targetBg, minChromaticLightness, and compact-icon boost
      const strokeFloor = Math.max(options?.minChromaticLightness ?? 0.65, targetBgL + 0.48) + iconLightnessBoost;
      const strokeL = Math.min(0.86, Math.max(strokeFloor, L));
      const strokeH = compensateBlueHue(L, strokeL, h);
      [outR, outG, outB] = oklchToSrgb(strokeL, Math.min(C, 0.28), strokeH);
    }
  } else if (role === "fill" && isNeutral && L >= 0.85) {
    // Component bodies with white/neutral fills in dark mode (e.g. Resistor box, SineVoltage circle):
    // Invert to an elevated dark surface tone (L ≈ 0.20-0.24) so they are subtly distinct from the dark canvas
    // while preventing the "white glare" artifact.
    const invertedL = Math.max(0.18, Math.min(0.24, targetBgL + 0.1));
    [outR, outG, outB] = oklchToSrgb(invertedL, 0, 0);
  } else if (isNeutral) {
    // Non-linear inversion: black (L=0) maps to 0.93 (#ececec), white (L=1) maps to 0.13 (#1a1a1a).
    const invertedL = Math.max(0.12, Math.min(0.93, 0.93 - L * 0.8));
    [outR, outG, outB] = oklchToSrgb(invertedL, 0, 0);
  } else if (isPastel) {
    // Pastel fills (like beige #dfd3a9, peach #ffd5aa, or cream #ffd788):
    // Invert lightness to dark tinted surface tone (0.15 - 0.28) while preserving warm hue and muted chroma!
    const invertedL = Math.max(0.15, Math.min(0.28, 0.93 - L * 0.75));
    [outR, outG, outB] = oklchToSrgb(invertedL, C * 0.7, h);
  } else {
    // Chromatic: PRESERVE HUE AND CHROMA.
    // Ensure sufficient lightness floor relative to dark container background.
    const minL = Math.max(options?.minChromaticLightness ?? 0.65, targetBgL + 0.45) + iconLightnessBoost * 0.75;
    let adaptedL = L;
    if (adaptedL < minL) {
      adaptedL = Math.min(0.86, minL + L * 0.12);
    }
    const adaptedH = compensateBlueHue(L, adaptedL, h);
    // Damp extreme chroma slightly to prevent ocular glare on OLED dark canvases
    const adaptedC = Math.min(C, 0.28);
    [outR, outG, outB] = oklchToSrgb(adaptedL, adaptedC, adaptedH);
  }

  let result: string;
  if (alpha !== undefined) {
    result = `rgba(${outR}, ${outG}, ${outB}, ${Number(alpha.toFixed(3))})`;
  } else {
    result = `rgb(${outR}, ${outG}, ${outB})`;
  }

  if (colorCache.size >= MAX_CACHE_SIZE) colorCache.clear();
  colorCache.set(cacheKey, result);
  return result;
}

/**
 * Backwards-compatible alias for `adaptColorForDarkMode`.
 */
export function invertColorHelmlab(
  color: string,
  options?: DarkModeColorOptions,
  role?: "stroke" | "text" | "fill" | "general",
): string {
  return adaptColorForDarkMode(color, options, role);
}

/**
 * Determines whether a color is a light paper or canvas background tone
 * (white, off-white, beige, cream, pastel yellow/peach, or light grey with L >= 0.68).
 */
export function isLightPaperColor(color: string): boolean {
  const parsed = parseCssColor(color);
  if (!parsed) {
    const c = color.trim().toLowerCase();
    return c === "white" || c === "#fff" || c === "#ffffff" || c === "rgb(255,255,255)" || c === "rgb(255, 255, 255)";
  }
  const [L] = srgbToOklch(parsed.r / 255, parsed.g / 255, parsed.b / 255);
  return L >= 0.68;
}

/** Extract SVG viewBox width and height (defaults to 200x200 if absent). */
function parseSvgViewBoxDimensions(svg: string): { vw: number; vh: number; hasViewBox: boolean } {
  const vbMatch = svg.match(/<svg\b[^>]*\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  if (vbMatch) {
    const vw = parseFloat(vbMatch[1] ?? "200");
    const vh = parseFloat(vbMatch[2] ?? "200");
    if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) {
      return { vw, vh, hasViewBox: true };
    }
  }
  return { vw: 200, vh: 200, hasViewBox: false };
}

/** Check whether a CSS color string is neutral/achromatic (black, white, grey). */
function isNeutralColor(color: string, chromaThreshold = 0.04): boolean {
  const parsed = parseCssColor(color);
  if (!parsed) return false;
  const [, C] = srgbToOklch(parsed.r / 255, parsed.g / 255, parsed.b / 255);
  return C < chromaThreshold;
}

/** Parse a rect dimension attribute (absolute units or percentage) against a viewBox axis. */
function isSpanningAxis(dimStr: string | undefined, viewBoxSpan: number, thresholdRatio = 0.75): boolean {
  if (!dimStr) return false;
  const trimmed = dimStr.trim();
  if (trimmed.endsWith("%")) {
    const pct = parseFloat(trimmed);
    return Number.isFinite(pct) && pct >= thresholdRatio * 100;
  }
  const val = parseFloat(trimmed);
  return Number.isFinite(val) && val >= viewBoxSpan * thresholdRatio;
}

/**
 * Adapt all color values in an SVG string for dark mode.
 * - Inverts neutrals (black strokes become crisp off-white).
 * - Preserves semantic chromatic colors (Modelica red dot, pins, fluid lines).
 * - Makes full-bleed white or light paper background bounding-box rectangles transparent (fill="none")
 *   and strips ugly outer package/card borders using viewBox-relative coverage detection.
 * - Boosts contrast on strokes and text so waveforms, axes, and labels remain crisp and readable.
 * - In `context: "icon"` mode, enforces a minimum visual stroke-width floor to prevent sub-pixel
 *   anti-aliasing dimming on compact 16–24px sidebar/tree icons.
 * - Preserves white foreground glyphs without strokes (e.g. Information 'i').
 */
export function adaptSvgColors(str: string, options?: boolean | DarkModeColorOptions): string {
  const opts: DarkModeColorOptions = typeof options === "boolean" ? { isDark: options } : (options ?? { isDark: true });

  if (opts.isDark === false) return str;

  let out = str;
  const { vw, vh, hasViewBox } = parseSvgViewBoxDimensions(out);

  // 1. Strip or make transparent full-canvas bounding-box / package-card frame rectangles
  // Uses viewBox-relative coverage (>= 75% of viewBox width and height) so it works for
  // Modelica 200x200 icons (e.g. 160x160, 180x180, 200x200) as well as any other language's viewBox.
  if (opts.stripBackgroundRects !== false) {
    const RECT_TAG_RE = /<rect\b([^>]*?)>/gi;
    out = out.replace(RECT_TAG_RE, (match, attrs: string) => {
      const wM = attrs.match(/\bwidth=["']([^"']+)["']/i);
      const hM = attrs.match(/\bheight=["']([^"']+)["']/i);
      const wStr = wM ? wM[1] : undefined;
      const hStr = hM ? hM[1] : undefined;

      const isFullCanvas = isSpanningAxis(wStr, vw, 0.75) && isSpanningAxis(hStr, vh, 0.75);
      if (!isFullCanvas) return match;

      let updated = match;
      const fillM = attrs.match(/\bfill=["']([^"']+)["']/i);
      const fillVal = fillM ? fillM[1]?.trim() : undefined;
      const styleFillM = attrs.match(/\bstyle=["'][^"']*\bfill:\s*([^;]+)[^"']*["']/i);
      const styleFillVal = styleFillM ? styleFillM[1]?.trim() : undefined;
      const effectiveFill = fillVal ?? styleFillVal;

      const hasLightPaperFill =
        effectiveFill !== undefined && !effectiveFill.startsWith("url(") && isLightPaperColor(effectiveFill);
      const hasNoFill = !effectiveFill || effectiveFill === "none" || effectiveFill === "transparent";

      if (fillVal && !fillVal.startsWith("url(") && isLightPaperColor(fillVal)) {
        updated = updated.replace(/\bfill=["'][^"']+["']/i, 'fill="none"');
      }
      if (styleFillVal && !styleFillVal.startsWith("url(") && isLightPaperColor(styleFillVal)) {
        updated = updated.replace(/(\bstyle=["'][^"']*\bfill:\s*)[^;]+(;?[^"']*["'])/i, "$1none$2");
      }

      const strokeM = attrs.match(/\bstroke=["']([^"']+)["']/i);
      const styleStrokeM = attrs.match(/\bstyle=["'][^"']*\bstroke:\s*([^;]+)[^"']*["']/i);
      const effectiveStroke = (strokeM?.[1] ?? styleStrokeM?.[1])?.trim();
      const isOuterCardFrame =
        hasLightPaperFill ||
        (hasNoFill && effectiveStroke !== undefined && isNeutralColor(effectiveStroke, opts.chromaThreshold)) ||
        (isSpanningAxis(wStr, vw, 0.85) && isSpanningAxis(hStr, vh, 0.85));

      if (isOuterCardFrame) {
        updated = updated.replace(/\bstroke=["'][^"']+["']/i, 'stroke="none"');
        updated = updated.replace(/(\bstyle=["'][^"']*\bstroke:\s*)[^;]+(;?[^"']*["'])/i, "$1none$2");
      }
      return updated;
    });
  }

  // 2. Preserve white on foreground icon glyphs with no stroke (e.g. 'i' in Information)
  out = out.replace(/<(path|polygon|circle|ellipse)\b([^>]*?)>/gi, (match, tag, attrs: string) => {
    const strokeM = attrs.match(/\bstroke=["']([^"']+)["']/i);
    const hasStroke = strokeM && strokeM[1] !== "none";
    if (!hasStroke) {
      const fillM = attrs.match(/\bfill=["']([^"']+)["']/i);
      const fillVal = fillM ? fillM[1]?.toLowerCase() : undefined;
      if (fillVal && (fillVal === "#ffffff" || fillVal === "#fff" || fillVal === "white")) {
        return `<${tag}${attrs.replace(/\bfill=["'][^"']+["']/i, 'fill="rgb(245, 245, 245)"')}>`;
      }
    }
    return match;
  });

  // 3. Process tags by category:
  // (a) <text ...> elements
  out = out.replace(/<text\b([^>]*?)>/gi, (_match, attrs: string) => {
    const adaptedAttrs = attrs.replace(/\bfill=["']([^"']+)["']/gi, (fMatch, val: string) => {
      if (val === "none" || val.startsWith("url(")) return fMatch;
      return `fill="${adaptColorForDarkMode(val, opts, "text")}"`;
    });
    return `<text${adaptedAttrs}>`;
  });

  // (b) Non-text element tags
  out = out.replace(/<(?!(?:text|\/text)\b)([a-zA-Z0-9_-]+)\b([^>]*?)>/gi, (_match, tag: string, attrs: string) => {
    const adaptedAttrs = attrs.replace(/\bfill=["']([^"']+)["']/gi, (fMatch, val: string) => {
      if (val === "none" || val.startsWith("url(") || val.startsWith("rgb(245, 245, 245)")) return fMatch;
      return `fill="${adaptColorForDarkMode(val, opts, "fill")}"`;
    });
    return `<${tag}${adaptedAttrs}>`;
  });

  // 4. Adapt stroke attributes across all elements with high contrast floor
  out = out.replace(/\bstroke=["']([^"']+)["']/gi, (match, val: string) => {
    if (val === "none" || val.startsWith("url(")) return match;
    return `stroke="${adaptColorForDarkMode(val, opts, "stroke")}"`;
  });

  // 5. Adapt stop-colors in gradients (preserving metallic silver-bevel dark card look on vertical package gradients)
  const adaptGradientBody = (body: string): string =>
    body.replace(/\bstop-color=["']([^"']+)["']/gi, (_m, val: string) => {
      return `stop-color="${adaptColorForDarkMode(val, opts, "general")}"`;
    });

  const parseGradCoord = (attrs: string, name: string, fallback: number): number => {
    const m = attrs.match(new RegExp(`\\b${name}=["']([^"']+)["']`, "i"));
    if (!m?.[1]) return fallback;
    const v = parseFloat(m[1]);
    return Number.isFinite(v) ? v : fallback;
  };

  out = out.replace(
    /<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
    (_match, tag: string, attrs: string, body: string) => {
      if (tag.toLowerCase() === "lineargradient") {
        // SVG defaults: x1=0, y1=0, x2=100%, y2=0 (horizontal unless y1 !== y2 and x1 === x2)
        const x1 = parseGradCoord(attrs, "x1", 0);
        const y1 = parseGradCoord(attrs, "y1", 0);
        const x2 = parseGradCoord(attrs, "x2", 1);
        const y2 = parseGradCoord(attrs, "y2", 0);
        const isVertical = Math.abs(x2 - x1) < 1e-6 && Math.abs(y2 - y1) > 1e-6;

        if (isVertical) {
          const stopMatches = Array.from(body.matchAll(/<stop\b([^>]*)>/gi));
          if (stopMatches.length === 3) {
            const chromaThresh = opts.chromaThreshold ?? 0.04;
            const stopLightness: number[] = [];
            let allLightNeutral = true;
            for (const sm of stopMatches) {
              const stopAttrs = sm[1] ?? "";
              const scMatch = stopAttrs.match(/\bstop-color=["']([^"']+)["']/i);
              const parsed = scMatch?.[1] ? parseCssColor(scMatch[1]) : null;
              if (!parsed) {
                allLightNeutral = false;
                break;
              }
              const [L, C] = srgbToOklch(parsed.r / 255, parsed.g / 255, parsed.b / 255);
              if (C >= chromaThresh || L < 0.78) {
                allLightNeutral = false;
                break;
              }
              stopLightness.push(L);
            }

            if (
              allLightNeutral &&
              stopLightness.length === 3 &&
              stopLightness[1]! > stopLightness[0]! &&
              stopLightness[1]! > stopLightness[2]!
            ) {
              let stopIdx = 0;
              const bevelBody = body.replace(/<stop\b([^>]*)>/gi, (_stopTag, stopAttrs: string) => {
                const targetColor = stopIdx === 1 ? "rgb(42, 42, 42)" : "rgb(139, 139, 139)";
                stopIdx++;
                return `<stop${stopAttrs.replace(/\bstop-color=["'][^"']+["']/i, `stop-color="${targetColor}"`)}>`;
              });
              return `<${tag}${attrs}>${bevelBody}</${tag}>`;
            }
          }
        }
      }

      return `<${tag}${attrs}>${adaptGradientBody(body)}</${tag}>`;
    },
  );

  // 6. Adapt style attributes
  out = out.replace(/\bstyle=["']([^"']+)["']/gi, (_match, styleBody: string) => {
    const adaptedStyle = adaptCssStyleProperty(styleBody, opts, "general");
    return `style="${adaptedStyle}"`;
  });

  // 7. Compact icon stroke-width floor: prevent sub-pixel anti-aliasing dimming when large
  // viewBox schematics (e.g. 200x200 Modelica/SPICE icons) are rendered at 16-24px.
  if (opts.context === "icon" && hasViewBox) {
    const maxDim = Math.max(vw, vh);
    const targetPx = Math.max(12, opts.iconSizePx ?? 20);
    if (maxDim > targetPx * 2) {
      const minStrokeUnits = Number(Math.min(maxDim * 0.042, (0.95 * maxDim) / targetPx).toFixed(2));
      out = out.replace(
        /<(path|line|polyline|polygon|rect|circle|ellipse)\b([^>]*?)(\/?)>/gi,
        (match, tag: string, attrs: string, selfClose: string) => {
          // non-scaling-stroke is already evaluated in CSS screen pixels rather than viewBox units;
          // inflating it to viewBox-scaled minStrokeUnits turns 1px lines into ~8px blobs.
          if (
            /\bvector-effect\s*=\s*["']non-scaling-stroke["']/i.test(attrs) ||
            /\bvector-effect\s*:\s*non-scaling-stroke\b/i.test(attrs)
          ) {
            return match;
          }
          const strokeM = attrs.match(/\bstroke=["']([^"']+)["']/i);
          const styleStrokeM = attrs.match(/\bstyle=["'][^"']*\bstroke:\s*([^;]+)[^"']*["']/i);
          const strokeVal = (strokeM?.[1] ?? styleStrokeM?.[1])?.trim().toLowerCase();
          if (!strokeVal || strokeVal === "none" || strokeVal === "transparent") return match;

          const swM = attrs.match(/\bstroke-width=["']([^"']+)["']/i);
          if (swM) {
            const cur = parseFloat(swM[1] ?? "0");
            if (Number.isFinite(cur) && cur > 0 && cur < minStrokeUnits) {
              return `<${tag}${attrs.replace(/\bstroke-width=["'][^"']+["']/i, `stroke-width="${minStrokeUnits}"`)}${selfClose}>`;
            }
            return match;
          }
          // No explicit stroke-width defaults to 1 viewBox unit, which is sub-pixel at 20px
          return `<${tag}${attrs} stroke-width="${minStrokeUnits}"${selfClose}>`;
        },
      );
    }
  }

  return out;
}

/**
 * Backwards-compatible alias for `adaptSvgColors`.
 */
export function invertSvgColors(str: string, isDarkOrOptions?: boolean | DarkModeColorOptions): string {
  return adaptSvgColors(str, isDarkOrOptions);
}

/**
 * Adapt a style property string for dark mode.
 */
export function adaptCssStyleProperty(
  styleStr: string,
  options?: DarkModeColorOptions,
  role: "text" | "stroke" | "fill" | "general" = "general",
): string {
  let res = styleStr;
  // Replace fill: <color>
  res = res.replace(/(\bfill:\s*)([^;!]+)(!?)/gi, (_match, prefix, colorVal, excl) => {
    const trimmed = colorVal.trim();
    if (trimmed === "none" || trimmed === "transparent" || trimmed.startsWith("url(")) return _match;
    const adapted = adaptColorForDarkMode(trimmed, options, role === "text" ? "text" : "fill");
    return `${prefix}${adapted}${excl ? " " + excl : ""}`;
  });

  // Replace stroke: <color>
  res = res.replace(/(\bstroke:\s*)([^;!]+)(!?)/gi, (_match, prefix, colorVal, excl) => {
    const trimmed = colorVal.trim();
    if (trimmed === "none" || trimmed === "transparent" || trimmed.startsWith("url(")) return _match;
    const adapted = adaptColorForDarkMode(trimmed, options, "stroke");
    return `${prefix}${adapted}${excl ? " " + excl : ""}`;
  });

  // Replace stop-color: <color>
  res = res.replace(/(\bstop-color:\s*)([^;!]+)(!?)/gi, (_match, prefix, colorVal, excl) => {
    const trimmed = colorVal.trim();
    const adapted = adaptColorForDarkMode(trimmed, options, "general");
    return `${prefix}${adapted}${excl ? " " + excl : ""}`;
  });

  return res;
}

/**
 * Recursively adapts an X6Markup tree (single node, array, or nested children) for dark mode.
 * - Inverts black/dark text to crisp off-white with an automatic contrast halo (`paint-order`).
 * - Shifts saturated dark lines/wires (e.g. Modelica blue #0000ff) to luminous cerulean tones.
 * - Inverts solid white component fill boxes (#ffffff) to dark elevated surface tones.
 * - Strips/renders full-bleed icon bounding rects transparent.
 */
export function adaptX6Markup(markup: unknown, options?: boolean | DarkModeColorOptions): unknown {
  const opts: DarkModeColorOptions = typeof options === "boolean" ? { isDark: options } : (options ?? { isDark: true });
  if (opts.isDark === false || !markup) return markup;

  if (Array.isArray(markup)) {
    return markup.map((item) => adaptX6Markup(item, opts));
  }

  if (typeof markup !== "object") return markup;

  const node = markup as Record<string, unknown>;
  const tagName = typeof node["tagName"] === "string" ? node["tagName"].toLowerCase() : "";
  const isText = tagName === "text";
  const isRect = tagName === "rect";

  const result: Record<string, unknown> = { ...node };

  // 1. Process attrs
  if (node["attrs"] && typeof node["attrs"] === "object") {
    const attrs = { ...(node["attrs"] as Record<string, unknown>) };

    // Style string inside attrs
    if (typeof attrs["style"] === "string") {
      attrs["style"] = adaptCssStyleProperty(attrs["style"], opts, isText ? "text" : "general");
    }

    const wStr = String(attrs["width"] ?? "");
    const hStr = String(attrs["height"] ?? "");
    const isFullCanvas = isRect && isSpanningAxis(wStr, 200, 0.75) && isSpanningAxis(hStr, 200, 0.75);

    // Fill attribute
    if (typeof attrs["fill"] === "string") {
      const f = attrs["fill"].trim();
      if (f !== "none" && f !== "transparent" && !f.startsWith("url(")) {
        if (isFullCanvas && isLightPaperColor(f)) {
          attrs["fill"] = "none";
        } else {
          attrs["fill"] = adaptColorForDarkMode(f, opts, isText ? "text" : "fill");
        }
      }
    }

    // Stroke attribute
    if (typeof attrs["stroke"] === "string") {
      const s = attrs["stroke"].trim();
      if (s !== "none" && s !== "transparent" && !s.startsWith("url(")) {
        if (isFullCanvas) {
          attrs["stroke"] = "none";
        } else {
          attrs["stroke"] = adaptColorForDarkMode(s, opts, "stroke");
        }
      }
    }

    // Text halo: add paint-order so text is cleanly outlined over wires and grid
    if (isText) {
      const targetBg = opts.targetBg ?? "#121212";
      const existingStyle = typeof attrs["style"] === "string" ? attrs["style"] : "";
      if (!existingStyle.includes("paint-order")) {
        attrs["style"] =
          `${existingStyle ? existingStyle.trim().replace(/;?$/, "; ") : ""}paint-order: stroke fill; stroke: ${targetBg}; stroke-width: 3px; stroke-linejoin: round; stroke-linecap: round;`;
      }
    }

    result["attrs"] = attrs;
  }

  // 2. Process style property if directly on node
  if (node["style"] && typeof node["style"] === "object") {
    const styleObj = { ...(node["style"] as Record<string, unknown>) };
    if (typeof styleObj["fill"] === "string" && styleObj["fill"] !== "none" && styleObj["fill"] !== "transparent") {
      styleObj["fill"] = adaptColorForDarkMode(styleObj["fill"], opts, isText ? "text" : "fill");
    }
    if (
      typeof styleObj["stroke"] === "string" &&
      styleObj["stroke"] !== "none" &&
      styleObj["stroke"] !== "transparent"
    ) {
      styleObj["stroke"] = adaptColorForDarkMode(styleObj["stroke"], opts, "stroke");
    }
    result["style"] = styleObj;
  } else if (typeof node["style"] === "string") {
    result["style"] = adaptCssStyleProperty(node["style"], opts, isText ? "text" : "general");
  }

  // 3. Process children recursively
  if (Array.isArray(node["children"])) {
    result["children"] = node["children"].map((child) => adaptX6Markup(child, opts));
  }

  return result;
}
