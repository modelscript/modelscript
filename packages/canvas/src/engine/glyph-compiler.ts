// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Unified Markup / Glyph Compiler.
 *
 * Compiles DOM-free SVG markup trees (`DiagramMarkup` / `X6Markup`) emitted by
 * all 40+ ModelScript polyglot diagram builders into cached draw lists with O(1)
 * selector-based attribute patching (`body/fill`, `indicator/fill`, `label/text`).
 *
 * Supports dual targets from one compiled representation:
 *  1. Live SVG DOM materialization & incremental selector patching (Desktop schematic mode)
 *  2. Direct Canvas2D painting (50,000+ node mode, LOD thumbnails, WebXR VR CanvasTexture)
 */

export interface DiagramMarkupNode {
  tagName: string;
  selector?: string | undefined;
  groupSelector?: string | undefined;
  attrs?: Record<string, string | number> | undefined;
  style?: Record<string, string | number> | undefined;
  className?: string | undefined;
  children?: DiagramMarkupNode[] | undefined;
  textContent?: string | undefined;
}

export interface CompiledPrimitive {
  tagName: string;
  selector?: string | undefined;
  groupSelector?: string | undefined;
  attrs: Record<string, string | number>;
  style: Record<string, string | number>;
  className?: string | undefined;
  textContent?: string | undefined;
  children: CompiledPrimitive[];
}

export interface CompiledGlyph {
  roots: CompiledPrimitive[];
  /** O(1) lookup by selector name (e.g. "body", "label", "indicator", "button"). */
  selectors: Map<string, CompiledPrimitive[]>;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const CAMEL_TO_KEBAB_EXCEPTIONS = new Set([
  "viewBox",
  "preserveAspectRatio",
  "gradientUnits",
  "gradientTransform",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "clipPathUnits",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "stdDeviation",
  "baseFrequency",
  "numOctaves",
  "tableValues",
  "spreadMethod",
]);

/** Converts X6-style camelCase SVG attribute names (`strokeWidth`) to standard SVG kebab-case (`stroke-width`). */
export function normalizeSvgAttrName(name: string): string {
  if (CAMEL_TO_KEBAB_EXCEPTIONS.has(name) || name.includes("-") || name.includes(":")) {
    return name;
  }
  return name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function clonePrimitive(raw: DiagramMarkupNode, selectors: Map<string, CompiledPrimitive[]>): CompiledPrimitive {
  const prim: CompiledPrimitive = {
    tagName: raw.tagName || "g",
    selector: raw.selector,
    groupSelector: raw.groupSelector,
    attrs: raw.attrs ? { ...raw.attrs } : {},
    style: raw.style ? { ...raw.style } : {},
    className: raw.className,
    textContent: raw.textContent,
    children: [],
  };

  if (prim.selector) {
    let list = selectors.get(prim.selector);
    if (!list) {
      list = [];
      selectors.set(prim.selector, list);
    }
    list.push(prim);
  }
  if (prim.groupSelector) {
    let list = selectors.get(prim.groupSelector);
    if (!list) {
      list = [];
      selectors.set(prim.groupSelector, list);
    }
    list.push(prim);
  }

  if (typeof raw.children === "string") {
    if (prim.textContent === undefined) prim.textContent = raw.children;
  } else if (Array.isArray(raw.children)) {
    for (const child of raw.children) {
      if (child && typeof child === "object") {
        prim.children.push(clonePrimitive(child, selectors));
      }
    }
  }
  return prim;
}

/** Compiles `DiagramMarkupNode | DiagramMarkupNode[]` (or default rect/label fallback) into a `CompiledGlyph`. */
export function compileGlyphMarkup(
  markup: DiagramMarkupNode | DiagramMarkupNode[] | undefined | null,
  attrs?: Record<string, Record<string, unknown> | undefined> | undefined,
  defaultWidth = 80,
  defaultHeight = 40,
): CompiledGlyph {
  const selectors = new Map<string, CompiledPrimitive[]>();
  const rawList: DiagramMarkupNode[] = Array.isArray(markup)
    ? markup
    : markup
      ? [markup]
      : [
          {
            tagName: "rect",
            selector: "body",
            attrs: {
              width: defaultWidth,
              height: defaultHeight,
              rx: 4,
              ry: 4,
              fill: "#1e293b",
              stroke: "#64748b",
              "stroke-width": 1.5,
            },
          },
          {
            tagName: "text",
            selector: "label",
            attrs: {
              x: defaultWidth / 2,
              y: defaultHeight / 2,
              "text-anchor": "middle",
              "dominant-baseline": "central",
              fill: "#e2e8f0",
              "font-size": 12,
            },
          },
        ];

  const roots: CompiledPrimitive[] = [];
  for (const item of rawList) {
    if (item && typeof item === "object") {
      roots.push(clonePrimitive(item, selectors));
    }
  }

  const glyph: CompiledGlyph = { roots, selectors };
  if (attrs) {
    applyAttrsToGlyph(glyph, attrs);
  }
  return glyph;
}

/** Applies a structured attrs dictionary (`{ body: { fill: '#f00' }, label: { text: 'R1' } }`) in O(1) per selector. */
export function applyAttrsToGlyph(
  glyph: CompiledGlyph,
  attrs: Record<string, Record<string, unknown> | undefined>,
): void {
  for (const [selector, spec] of Object.entries(attrs)) {
    if (!spec || typeof spec !== "object") continue;
    const targets = glyph.selectors.get(selector);
    if (!targets) continue;
    for (const prim of targets) {
      for (const [k, v] of Object.entries(spec)) {
        if (v === undefined) continue;
        if (k === "text" || k === "textContent") {
          prim.textContent = v === null ? "" : String(v);
        } else if (k === "style" && typeof v === "object" && v !== null) {
          for (const [sk, sv] of Object.entries(v as Record<string, string | number>)) {
            prim.style[sk] = sv;
          }
        } else if (k === "refWidth" || k === "refHeight" || k === "refX" || k === "refY") {
          prim.attrs[k] = typeof v === "number" || typeof v === "string" ? v : String(v);
        } else if (v === null) {
          Reflect.deleteProperty(prim.attrs, k);
          Reflect.deleteProperty(prim.attrs, normalizeSvgAttrName(k));
        } else if (typeof v === "string" || typeof v === "number") {
          prim.attrs[normalizeSvgAttrName(k)] = v;
        }
      }
    }
  }
}

const REF_ATTR_NAMES = new Set(["refWidth", "refHeight", "refX", "refY", "textVerticalAnchor"]);

/** Applies a single slash-delimited selector path (`"indicator/fill"`, `"label/text"`). */
export function patchGlyphAttrPath(glyph: CompiledGlyph, path: string, value: unknown): boolean {
  const slashIdx = path.indexOf("/");
  if (slashIdx <= 0) return false;
  const selector = path.slice(0, slashIdx);
  const prop = path.slice(slashIdx + 1);
  const targets = glyph.selectors.get(selector);
  if (!targets || targets.length === 0) return false;

  const targetKey = REF_ATTR_NAMES.has(prop) ? prop : normalizeSvgAttrName(prop);
  for (const prim of targets) {
    if (prop === "text" || prop === "textContent") {
      prim.textContent = value === null || value === undefined ? "" : String(value);
    } else if (value === null || value === undefined) {
      Reflect.deleteProperty(prim.attrs, prop);
      Reflect.deleteProperty(prim.attrs, targetKey);
    } else if (typeof value === "string" || typeof value === "number") {
      prim.attrs[targetKey] = value;
    }
  }
  return true;
}

/** Reads an attribute from a slash-delimited path (`"body/fill"`, `"label/text"`). */
export function readGlyphAttrPath(glyph: CompiledGlyph, path: string): unknown {
  const slashIdx = path.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const selector = path.slice(0, slashIdx);
  const prop = path.slice(slashIdx + 1);
  const prim = glyph.selectors.get(selector)?.[0];
  if (!prim) return undefined;
  if (prop === "text" || prop === "textContent") return prim.textContent;
  return prim.attrs[prop] ?? prim.attrs[normalizeSvgAttrName(prop)];
}

function resolveRefNumeric(
  raw: string | number | undefined,
  refSize: number,
  allowFraction = true,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return undefined;
    return allowFraction && raw > 0 && raw <= 1 ? raw * refSize : raw;
  }
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    const pct = parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? (pct / 100) * refSize : undefined;
  }
  const n = parseFloat(trimmed);
  if (!Number.isFinite(n)) return undefined;
  return allowFraction && n > 0 && n <= 1 ? n * refSize : n;
}

/**
 * Sets SVG `<text>` content, splitting multi-line strings on `\n` into `<tspan>` elements
 * aligned according to the element's `dominant-baseline` (`hanging` -> top-aligned,
 * `alphabetic` -> bottom-aligned, otherwise vertically centered).
 */
export function setSvgTextContent(el: Element, text: string, doc: Document): void {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) {
    el.textContent = normalized;
    return;
  }
  const lines = normalized.split("\n");
  const xAttr = el.getAttribute("x") ?? "0";
  const lineHeightEm = 1.25;
  const baseline = (el.getAttribute("dominant-baseline") ?? "").toLowerCase();
  const firstDy =
    baseline === "hanging" || baseline === "text-before-edge"
      ? "0"
      : baseline === "alphabetic" || baseline === "text-after-edge"
        ? `${-(lines.length - 1) * lineHeightEm}em`
        : `${-((lines.length - 1) * lineHeightEm) / 2}em`;
  el.textContent = "";
  for (let i = 0; i < lines.length; i++) {
    const tspan = doc.createElementNS(SVG_NS, "tspan");
    tspan.setAttribute("x", xAttr);
    tspan.setAttribute("dy", i === 0 ? firstDy : `${lineHeightEm}em`);
    tspan.textContent = lines[i]!.length > 0 ? lines[i]! : "\u00A0";
    el.appendChild(tspan);
  }
}

const SAFE_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "path",
  "text",
  "tspan",
  "image",
  "title",
  "desc",
  "clippath",
  "mask",
  "lineargradient",
  "radialgradient",
  "stop",
  "pattern",
  "marker",
  "symbol",
  "use",
  "filter",
  "fegaussianblur",
  "feoffset",
  "feblend",
  "fedropshadow",
  "fecolormatrix",
]);

function isUnsafeUrl(val: string): boolean {
  let cleaned = "";
  for (let i = 0; i < val.length; i++) {
    if (val.charCodeAt(i) > 0x20) {
      cleaned += val[i];
    }
  }
  cleaned = cleaned.toLowerCase();
  return (
    cleaned.startsWith("javascript:") ||
    cleaned.startsWith("vbscript:") ||
    (cleaned.startsWith("data:") && !/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,/i.test(cleaned))
  );
}

/**
 * Materializes a `CompiledGlyph` into live SVG DOM nodes with safe TextNode handling
 * and strict tag/attribute sanitization.
 */
export function materializeGlyphToSvg(
  glyph: CompiledGlyph,
  doc: Document,
  width: number,
  height: number,
  selectorElements?: Map<string, Element[]>,
): SVGGElement {
  const rootG = doc.createElementNS(SVG_NS, "g");

  const buildEl = (prim: CompiledPrimitive): Element | null => {
    const tagLower = prim.tagName.toLowerCase();
    if (!SAFE_SVG_TAGS.has(tagLower)) {
      return null;
    }
    const el = doc.createElementNS(SVG_NS, prim.tagName);
    if (prim.selector) {
      if (prim.selector === "portBody") {
        el.setAttribute("magnet", "true");
      }
      el.setAttribute("data-selector", prim.selector);
      if (selectorElements) {
        let list = selectorElements.get(prim.selector);
        if (!list) {
          list = [];
          selectorElements.set(prim.selector, list);
        }
        list.push(el);
      }
    }
    if (prim.className) {
      el.setAttribute("class", prim.className);
    }

    let deferredTextAttr: string | undefined;
    for (const [k, v] of Object.entries(prim.attrs)) {
      const kLower = k.toLowerCase();
      if (kLower.startsWith("on")) continue; // Block inline event handlers
      if (k === "refWidth") {
        const val = resolveRefNumeric(v, width, true);
        if (val !== undefined) {
          const resolved = val < 0 ? Math.max(0, width + val) : val;
          el.setAttribute("width", String(resolved));
        }
      } else if (k === "refHeight") {
        const val = resolveRefNumeric(v, height, true);
        if (val !== undefined) {
          const resolved = val < 0 ? Math.max(0, height + val) : val;
          el.setAttribute("height", String(resolved));
        }
      } else if (k === "refX") {
        const val = resolveRefNumeric(v, width, true);
        if (val !== undefined) el.setAttribute("x", String(val));
      } else if (k === "refY") {
        const val = resolveRefNumeric(v, height, true);
        if (val !== undefined) el.setAttribute("y", String(val));
      } else if (k === "textVerticalAnchor" || k === "text-vertical-anchor") {
        const sv = String(v);
        const baseline = sv === "top" ? "hanging" : sv === "middle" ? "central" : "alphabetic";
        el.setAttribute("dominant-baseline", baseline);
      } else if (k === "text" && prim.tagName === "text") {
        if (prim.textContent === undefined) {
          deferredTextAttr = String(v);
        }
      } else if (k === "xlink:href" || k === "href") {
        const sv = String(v);
        if (isUnsafeUrl(sv)) continue;
        if (k === "xlink:href") {
          el.setAttributeNS(XLINK_NS, "xlink:href", sv);
        } else {
          el.setAttribute("href", sv);
        }
      } else {
        const normName = normalizeSvgAttrName(k);
        if (normName.toLowerCase().startsWith("on")) continue;
        if (prim.tagName === "rect" && (normName === "width" || normName === "height")) {
          const num = typeof v === "number" ? v : parseFloat(String(v));
          if (Number.isFinite(num) && num < 0) {
            el.setAttribute(normName, "0");
            continue;
          }
        }
        el.setAttribute(normName, String(v));
      }
    }
    if (deferredTextAttr !== undefined) {
      setSvgTextContent(el, deferredTextAttr, doc);
    }

    if (prim.tagName === "rect") {
      if (prim.attrs["width"] === undefined && prim.attrs["refWidth"] === undefined) {
        el.setAttribute("width", String(Math.max(0, width)));
      }
      if (prim.attrs["height"] === undefined && prim.attrs["refHeight"] === undefined) {
        el.setAttribute("height", String(Math.max(0, height)));
      }
    } else if (prim.tagName === "circle") {
      if (prim.attrs["cx"] === undefined) el.setAttribute("cx", String(width / 2));
      if (prim.attrs["cy"] === undefined) el.setAttribute("cy", String(height / 2));
      if (prim.attrs["r"] === undefined) el.setAttribute("r", String(Math.min(width, height) / 2));
    }

    if (prim.style && Object.keys(prim.style).length > 0) {
      const css = Object.entries(prim.style)
        .filter(([, sv]) => !isUnsafeUrl(String(sv)))
        .map(([sk, sv]) => `${normalizeSvgAttrName(sk)}:${sv}`)
        .join(";");
      if (css) el.setAttribute("style", css);
    }

    if (prim.textContent !== undefined) {
      if (prim.tagName === "text") {
        setSvgTextContent(el, prim.textContent, doc);
      } else {
        el.textContent = prim.textContent;
      }
    }

    for (const child of prim.children) {
      const childEl = buildEl(child);
      if (childEl) el.appendChild(childEl);
    }
    return el;
  };

  for (const root of glyph.roots) {
    const rootEl = buildEl(root);
    if (rootEl) rootG.appendChild(rootEl);
  }
  return rootG;
}

/** Minimal 2D canvas drawing context interface (works with browser CanvasRenderingContext2D & OffscreenCanvas). */
export interface Canvas2DContextLike {
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angleRad: number): void;
  scale(x: number, y: number): void;
  transform?(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect?(x: number, y: number, w: number, h: number, r: number | number[]): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rot: number, start: number, end: number): void;
  fill(path?: unknown): void;
  stroke(path?: unknown): void;
  fillText(text: string, x: number, y: number): void;
  measureText?(text: string): { width: number };
  setLineDash?(segments: number[]): void;
  createLinearGradient?(x0: number, y0: number, x1: number, y1: number): unknown;
  createRadialGradient?(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): unknown;
  createPattern?(image: unknown, repetition: string): unknown;
  drawImage?(...args: unknown[]): void;
  fillStyle: string | unknown;
  strokeStyle: string | unknown;
  lineWidth: number;
  lineCap?: string;
  lineJoin?: string;
  globalAlpha: number;
  font: string;
  textAlign: string;
  textBaseline: string;
}

interface CanvasGradientLike {
  addColorStop(offset: number, color: string): void;
}

interface GradientBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function extractUrlRefId(val: string): string | null {
  const m = /^url\(\s*['"]?#([^)'"\s]+)['"]?\s*\)$/i.exec(val.trim());
  return m ? m[1]! : null;
}

function parseStopOffset(raw: string | number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : fallback;
  }
  const s = raw.trim();
  if (s.endsWith("%")) {
    const pct = parseFloat(s.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : fallback;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fallback;
}

function applyColorOpacity(color: string, opacity: number): string {
  if (!Number.isFinite(opacity) || opacity >= 1) return color;
  const a = Math.max(0, Math.min(1, opacity));
  const c = color.trim();
  if (c.startsWith("#")) {
    const hex = c.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${a})`;
      }
    } else if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${a})`;
      }
    }
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(c);
  if (rgbMatch) {
    const baseA = rgbMatch[4] !== undefined ? parseFloat(rgbMatch[4]) : 1;
    const effA = Number.isFinite(baseA) ? baseA * a : a;
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${effA})`;
  }
  return color;
}

function parseGradientCoord(
  raw: string | number | undefined,
  origin: number,
  extent: number,
  defaultFraction: number,
  isUserSpace: boolean,
): number {
  if (raw === undefined) return origin + defaultFraction * extent;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return origin + defaultFraction * extent;
    return isUserSpace ? raw : origin + raw * extent;
  }
  const s = raw.trim();
  if (s.endsWith("%")) {
    const pct = parseFloat(s.slice(0, -1));
    return Number.isFinite(pct) ? origin + (pct / 100) * extent : origin + defaultFraction * extent;
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return origin + defaultFraction * extent;
  return isUserSpace ? n : origin + n * extent;
}

function resolveGradientPaint(
  ctx: Canvas2DContextLike,
  gradPrim: CompiledPrimitive,
  gradientDefs: ReadonlyMap<string, CompiledPrimitive>,
  bbox: GradientBBox,
  refW: number,
  refH: number,
): string | unknown | undefined {
  // Follow SVG href/xlink:href stop inheritance if this gradient has no own <stop> children
  let stopSource: CompiledPrimitive | undefined = gradPrim;
  const visited = new Set<CompiledPrimitive>();
  while (stopSource && !visited.has(stopSource)) {
    visited.add(stopSource);
    const ownStops = stopSource.children.filter((c) => c.tagName.toLowerCase() === "stop");
    if (ownStops.length > 0) break;
    const href = stopSource.attrs["href"] ?? stopSource.attrs["xlink:href"];
    if (typeof href === "string" && href.startsWith("#")) {
      stopSource = gradientDefs.get(href.slice(1));
    } else {
      stopSource = undefined;
    }
  }
  const stopPrims = stopSource?.children.filter((c) => c.tagName.toLowerCase() === "stop") ?? [];
  if (stopPrims.length === 0) return undefined;

  const stops = stopPrims.map((stop, idx) => {
    const rawOffset = stop.attrs["offset"] ?? stop.style["offset"];
    const offset = parseStopOffset(rawOffset, stopPrims.length > 1 ? idx / (stopPrims.length - 1) : 0);
    const rawColor = String(
      stop.attrs["stop-color"] ??
        stop.attrs["stopColor"] ??
        stop.style["stop-color"] ??
        stop.style["stopColor"] ??
        "#000000",
    );
    const rawOpacity =
      stop.attrs["stop-opacity"] ??
      stop.attrs["stopOpacity"] ??
      stop.style["stop-opacity"] ??
      stop.style["stopOpacity"];
    const stopOpacity = rawOpacity !== undefined ? safeNum(rawOpacity, 1) : 1;
    return { offset, color: applyColorOpacity(rawColor, stopOpacity) };
  });

  const tag = gradPrim.tagName.toLowerCase();
  const isUserSpace = String(gradPrim.attrs["gradientUnits"] ?? "").toLowerCase() === "userspaceonuse";
  const bx = isUserSpace ? 0 : bbox.x;
  const by = isUserSpace ? 0 : bbox.y;
  const bw = isUserSpace ? refW : bbox.width;
  const bh = isUserSpace ? refH : bbox.height;

  if (tag === "lineargradient" && typeof ctx.createLinearGradient === "function") {
    const x1 = parseGradientCoord(gradPrim.attrs["x1"], bx, bw, 0, isUserSpace);
    const y1 = parseGradientCoord(gradPrim.attrs["y1"], by, bh, 0, isUserSpace);
    const x2 = parseGradientCoord(gradPrim.attrs["x2"], bx, bw, 1, isUserSpace);
    const y2 = parseGradientCoord(gradPrim.attrs["y2"], by, bh, 0, isUserSpace);
    const grad = ctx.createLinearGradient(x1, y1, x2, y2);
    if (grad && typeof (grad as CanvasGradientLike).addColorStop === "function") {
      for (const s of stops) {
        (grad as CanvasGradientLike).addColorStop(s.offset, s.color);
      }
      return grad;
    }
  } else if (tag === "radialgradient" && typeof ctx.createRadialGradient === "function") {
    const cx = parseGradientCoord(gradPrim.attrs["cx"], bx, bw, 0.5, isUserSpace);
    const cy = parseGradientCoord(gradPrim.attrs["cy"], by, bh, 0.5, isUserSpace);
    const fx =
      gradPrim.attrs["fx"] !== undefined ? parseGradientCoord(gradPrim.attrs["fx"], bx, bw, 0.5, isUserSpace) : cx;
    const fy =
      gradPrim.attrs["fy"] !== undefined ? parseGradientCoord(gradPrim.attrs["fy"], by, bh, 0.5, isUserSpace) : cy;
    const r = parseGradientCoord(gradPrim.attrs["r"], 0, Math.max(bw, bh), 0.5, isUserSpace);
    const grad = ctx.createRadialGradient(fx, fy, 0, cx, cy, Math.max(0, r));
    if (grad && typeof (grad as CanvasGradientLike).addColorStop === "function") {
      for (const s of stops) {
        (grad as CanvasGradientLike).addColorStop(s.offset, s.color);
      }
      return grad;
    }
  }

  return stops[0]?.color;
}

const path2DCache = new WeakMap<CompiledPrimitive, { d: string; path: Path2D }>();
const imageElementCache = new Map<string, HTMLImageElement>();

function isValidPaintColor(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "none" && trimmed !== "transparent" && !trimmed.startsWith("url(");
}

function findPatternFallbackColor(prim: CompiledPrimitive): string | undefined {
  for (const child of prim.children) {
    const fill = child.attrs["fill"] ?? child.style["fill"];
    if (isValidPaintColor(fill)) return fill;
    const stroke = child.attrs["stroke"] ?? child.style["stroke"];
    if (isValidPaintColor(stroke)) return stroke;
    const nested = findPatternFallbackColor(child);
    if (nested) return nested;
  }
  return undefined;
}

function resolvePatternPaint(
  ctx: Canvas2DContextLike,
  patternPrim: CompiledPrimitive,
  patternDefs: ReadonlyMap<string, CompiledPrimitive>,
): string | unknown | undefined {
  let contentSource: CompiledPrimitive | undefined = patternPrim;
  const visited = new Set<CompiledPrimitive>();
  while (contentSource && !visited.has(contentSource)) {
    visited.add(contentSource);
    if (contentSource.children.length > 0) break;
    const href = contentSource.attrs["href"] ?? contentSource.attrs["xlink:href"];
    if (typeof href === "string" && href.startsWith("#")) {
      contentSource = patternDefs.get(href.slice(1));
    } else {
      contentSource = undefined;
    }
  }
  if (!contentSource || contentSource.children.length === 0) return undefined;

  if (typeof document !== "undefined" && typeof ctx.createPattern === "function") {
    const pw = Math.max(1, Math.ceil(safeNum(patternPrim.attrs["width"] ?? contentSource.attrs["width"], 16)));
    const ph = Math.max(1, Math.ceil(safeNum(patternPrim.attrs["height"] ?? contentSource.attrs["height"], 16)));
    const tile = document.createElement("canvas");
    tile.width = pw;
    tile.height = ph;
    const tileCtx = typeof tile.getContext === "function" ? tile.getContext("2d") : null;
    if (tileCtx) {
      const tileGlyph: CompiledGlyph = { roots: contentSource.children, selectors: new Map() };
      paintGlyphToCanvas2D(tileCtx as unknown as Canvas2DContextLike, tileGlyph, pw, ph);
      const pattern = ctx.createPattern(tile, "repeat");
      if (pattern) return pattern;
    }
  }

  return findPatternFallbackColor(contentSource);
}

function safeNum(raw: unknown, fallback = 0): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : fallback;
  if (typeof raw === "string") {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function parseTransformAttr(ctx: Canvas2DContextLike, transform: string): void {
  const re = /(translate|scale|rotate|skewX|skewY|matrix)\s*\(([^)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(transform)) !== null) {
    const fn = match[1]!.toLowerCase();
    const nums = match[2]!
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;
    if (fn === "translate") {
      ctx.translate(nums[0] ?? 0, nums[1] ?? 0);
    } else if (fn === "scale") {
      const sx = nums[0] ?? 1;
      const sy = nums[1] ?? sx;
      ctx.scale(sx, sy);
    } else if (fn === "rotate") {
      const deg = nums[0] ?? 0;
      const cx = nums[1] ?? 0;
      const cy = nums[2] ?? 0;
      if (cx !== 0 || cy !== 0) ctx.translate(cx, cy);
      ctx.rotate((deg * Math.PI) / 180);
      if (cx !== 0 || cy !== 0) ctx.translate(-cx, -cy);
    } else if (fn === "skewx" && typeof ctx.transform === "function") {
      const deg = nums[0] ?? 0;
      ctx.transform(1, 0, Math.tan((deg * Math.PI) / 180), 1, 0, 0);
    } else if (fn === "skewy" && typeof ctx.transform === "function") {
      const deg = nums[0] ?? 0;
      ctx.transform(1, Math.tan((deg * Math.PI) / 180), 0, 1, 0, 0);
    } else if (fn === "matrix" && nums.length >= 6 && typeof ctx.transform === "function") {
      ctx.transform(nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!);
    }
  }
}

/**
 * Paints a `CompiledGlyph` directly onto any Canvas2D context (browser, OffscreenCanvas,
 * or WebXR VR `THREE.CanvasTexture` backing canvas).
 */
export function paintGlyphToCanvas2D(
  ctx: Canvas2DContextLike,
  glyph: CompiledGlyph,
  width: number,
  height: number,
  options: { lodMinimal?: boolean | undefined; scale?: number | undefined } = {},
): void {
  const gradientDefs = new Map<string, CompiledPrimitive>();
  const patternDefs = new Map<string, CompiledPrimitive>();
  const collectDefs = (prim: CompiledPrimitive): void => {
    const tag = prim.tagName.toLowerCase();
    if (tag === "lineargradient" || tag === "radialgradient") {
      const id = prim.attrs["id"];
      if (typeof id === "string" && id.length > 0) {
        gradientDefs.set(id, prim);
      }
    } else if (tag === "pattern") {
      const id = prim.attrs["id"];
      if (typeof id === "string" && id.length > 0) {
        patternDefs.set(id, prim);
      }
    }
    for (const child of prim.children) {
      collectDefs(child);
    }
  };
  for (const root of glyph.roots) {
    collectDefs(root);
  }

  const resolveDim = (
    plain: string | number | undefined,
    ref: string | number | undefined,
    refSize: number,
  ): number | undefined => {
    if (plain !== undefined) return resolveRefNumeric(plain, refSize, false);
    if (ref !== undefined) return resolveRefNumeric(ref, refSize, true);
    return undefined;
  };

  const resolvePaintValue = (
    rawPaint: string | undefined,
    bbox: GradientBBox,
    refW: number,
    refH: number,
  ): { active: boolean; style: string | unknown } => {
    if (rawPaint === undefined || rawPaint === "none" || rawPaint === "transparent") {
      return { active: false, style: "" };
    }
    if (rawPaint.startsWith("url(")) {
      const refId = extractUrlRefId(rawPaint);
      if (!refId) return { active: false, style: "" };
      const gradPrim = gradientDefs.get(refId);
      if (gradPrim) {
        const resolved = resolveGradientPaint(ctx, gradPrim, gradientDefs, bbox, refW, refH);
        return resolved !== undefined ? { active: true, style: resolved } : { active: false, style: "" };
      }
      const patPrim = patternDefs.get(refId);
      if (patPrim) {
        const resolved = resolvePatternPaint(ctx, patPrim, patternDefs);
        return resolved !== undefined ? { active: true, style: resolved } : { active: false, style: "" };
      }
      return { active: false, style: "" };
    }
    return { active: true, style: rawPaint };
  };

  const drawPrimitive = (
    prim: CompiledPrimitive,
    refW: number,
    refH: number,
    inheritedFill?: string,
    inheritedStroke?: string,
  ): void => {
    const tag = prim.tagName.toLowerCase();
    if (
      tag === "defs" ||
      tag === "lineargradient" ||
      tag === "radialgradient" ||
      tag === "pattern" ||
      tag === "stop" ||
      tag === "title" ||
      tag === "desc" ||
      tag === "metadata"
    ) {
      return;
    }
    const hasAlwaysVisibleClass =
      prim.className?.includes("ms-lod-always-visible") ||
      String(prim.attrs["class"] ?? "").includes("ms-lod-always-visible");
    if (options.lodMinimal && (tag === "text" || tag === "tspan") && !hasAlwaysVisibleClass) {
      return;
    }

    ctx.save();
    const attrs = prim.attrs;

    const prevAlpha = ctx.globalAlpha;
    const opacity = attrs["opacity"] !== undefined ? safeNum(attrs["opacity"], 1) : 1;
    if (opacity < 1) {
      ctx.globalAlpha = prevAlpha * Math.max(0, opacity);
    }
    const baseAlpha = ctx.globalAlpha;

    if (typeof attrs["transform"] === "string" && attrs["transform"].length > 0) {
      parseTransformAttr(ctx, attrs["transform"]);
    }

    const ownFill = attrs["fill"] !== undefined ? String(attrs["fill"]) : undefined;
    const ownStroke = attrs["stroke"] !== undefined ? String(attrs["stroke"]) : undefined;
    const effFill = ownFill ?? inheritedFill;
    const effStroke = ownStroke ?? inheritedStroke;

    // Handle nested <svg viewBox="..."> coordinate mapping (Modelica icons!)
    let childW = refW;
    let childH = refH;
    if (tag === "svg") {
      const sx = resolveDim(attrs["x"], attrs["refX"], refW) ?? 0;
      const sy = resolveDim(attrs["y"], attrs["refY"], refH) ?? 0;
      const sw = resolveDim(attrs["width"], attrs["refWidth"], refW) ?? refW;
      const sh = resolveDim(attrs["height"], attrs["refHeight"], refH) ?? refH;
      if (sx !== 0 || sy !== 0) ctx.translate(sx, sy);
      if (typeof attrs["viewBox"] === "string") {
        const vb = attrs["viewBox"]
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (vb.length === 4 && Number.isFinite(vb[2]) && Number.isFinite(vb[3]) && vb[2]! > 0 && vb[3]! > 0) {
          ctx.scale(sw / vb[2]!, sh / vb[3]!);
          ctx.translate(-vb[0]!, -vb[1]!);
          childW = vb[2]!;
          childH = vb[3]!;
        }
      }
      for (const child of prim.children) drawPrimitive(child, childW, childH, effFill, effStroke);
      ctx.globalAlpha = prevAlpha;
      ctx.restore();
      return;
    }

    if (tag === "g") {
      for (const child of prim.children) drawPrimitive(child, childW, childH, effFill, effStroke);
      ctx.globalAlpha = prevAlpha;
      ctx.restore();
      return;
    }

    const fill = effFill;
    const stroke = effStroke;
    const strokeWidth = safeNum(attrs["stroke-width"] ?? attrs["strokeWidth"], 1);
    const fillOpacity = Math.max(
      0,
      Math.min(
        1,
        safeNum(
          attrs["fill-opacity"] ?? attrs["fillOpacity"] ?? prim.style["fill-opacity"] ?? prim.style["fillOpacity"],
          1,
        ),
      ),
    );
    const strokeOpacity = Math.max(
      0,
      Math.min(
        1,
        safeNum(
          attrs["stroke-opacity"] ??
            attrs["strokeOpacity"] ??
            prim.style["stroke-opacity"] ??
            prim.style["strokeOpacity"],
          1,
        ),
      ),
    );

    const rawLineCap =
      attrs["stroke-linecap"] ?? attrs["strokeLinecap"] ?? prim.style["stroke-linecap"] ?? prim.style["strokeLinecap"];
    if (
      typeof rawLineCap === "string" &&
      (rawLineCap === "butt" || rawLineCap === "round" || rawLineCap === "square")
    ) {
      ctx.lineCap = rawLineCap;
    }
    const rawLineJoin =
      attrs["stroke-linejoin"] ??
      attrs["strokeLinejoin"] ??
      prim.style["stroke-linejoin"] ??
      prim.style["strokeLinejoin"];
    if (
      typeof rawLineJoin === "string" &&
      (rawLineJoin === "miter" || rawLineJoin === "round" || rawLineJoin === "bevel")
    ) {
      ctx.lineJoin = rawLineJoin;
    }

    const paintShape = (bbox: GradientBBox, allowFill: boolean, pathArg?: unknown): void => {
      const fillPaint = allowFill ? resolvePaintValue(fill, bbox, refW, refH) : { active: false, style: "" };
      const strokePaint = strokeWidth > 0 ? resolvePaintValue(stroke, bbox, refW, refH) : { active: false, style: "" };

      if (fillPaint.active) {
        ctx.fillStyle = fillPaint.style;
        if (fillOpacity < 1) ctx.globalAlpha = baseAlpha * fillOpacity;
        if (pathArg !== undefined) ctx.fill(pathArg);
        else ctx.fill();
        ctx.globalAlpha = baseAlpha;
      }

      if (strokePaint.active) {
        ctx.strokeStyle = strokePaint.style;
        ctx.lineWidth =
          attrs["vector-effect"] === "non-scaling-stroke" && options.scale && options.scale > 0
            ? strokeWidth / options.scale
            : strokeWidth;
        if (typeof attrs["stroke-dasharray"] === "string" && ctx.setLineDash) {
          const segs = attrs["stroke-dasharray"]
            .split(/[\s,]+/)
            .map(Number)
            .filter((n) => Number.isFinite(n) && n >= 0);
          if (segs.length > 0) ctx.setLineDash(segs);
        }
        if (strokeOpacity < 1) ctx.globalAlpha = baseAlpha * strokeOpacity;
        if (pathArg !== undefined) ctx.stroke(pathArg);
        else ctx.stroke();
        ctx.globalAlpha = baseAlpha;
      }
    };

    if (tag === "rect") {
      const rx = resolveDim(attrs["x"], attrs["refX"], refW) ?? 0;
      const ry = resolveDim(attrs["y"], attrs["refY"], refH) ?? 0;
      const rw = resolveDim(attrs["width"], attrs["refWidth"], refW) ?? refW;
      const rh = resolveDim(attrs["height"], attrs["refHeight"], refH) ?? refH;
      const corner = safeNum(attrs["rx"] ?? attrs["ry"], 0);
      ctx.beginPath();
      if (corner > 0 && typeof ctx.roundRect === "function") {
        ctx.roundRect(rx, ry, rw, rh, corner);
      } else {
        ctx.rect(rx, ry, rw, rh);
      }
      paintShape({ x: rx, y: ry, width: rw, height: rh }, true);
    } else if (tag === "circle") {
      const cx = safeNum(attrs["cx"], 0);
      const cy = safeNum(attrs["cy"], 0);
      const r = safeNum(attrs["r"], 0);
      if (r > 0) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        paintShape({ x: cx - r, y: cy - r, width: r * 2, height: r * 2 }, true);
      }
    } else if (tag === "ellipse") {
      const cx = safeNum(attrs["cx"], 0);
      const cy = safeNum(attrs["cy"], 0);
      const rx = safeNum(attrs["rx"], 0);
      const ry = safeNum(attrs["ry"], 0);
      if (rx > 0 && ry > 0) {
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        paintShape({ x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2 }, true);
      }
    } else if (tag === "line") {
      const x1 = safeNum(attrs["x1"], 0);
      const y1 = safeNum(attrs["y1"], 0);
      const x2 = safeNum(attrs["x2"], 0);
      const y2 = safeNum(attrs["y2"], 0);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      const minX = Math.min(x1, x2);
      const minY = Math.min(y1, y2);
      paintShape({ x: minX, y: minY, width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) }, false);
    } else if (tag === "polyline" || tag === "polygon") {
      const rawPts = String(attrs["points"] ?? "").trim();
      if (rawPts.length > 0) {
        const nums = rawPts
          .split(/[\s,]+/)
          .filter(Boolean)
          .map(Number);
        if (nums.length >= 4 && !nums.some((n) => !Number.isFinite(n))) {
          ctx.beginPath();
          let minX = nums[0]!;
          let maxX = nums[0]!;
          let minY = nums[1]!;
          let maxY = nums[1]!;
          ctx.moveTo(nums[0]!, nums[1]!);
          for (let i = 2; i + 1 < nums.length; i += 2) {
            const px = nums[i]!;
            const py = nums[i + 1]!;
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
            ctx.lineTo(px, py);
          }
          if (tag === "polygon") ctx.closePath();
          paintShape({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, tag === "polygon");
        }
      }
    } else if (tag === "path") {
      const d = typeof attrs["d"] === "string" ? attrs["d"] : "";
      if (d.length > 0 && typeof Path2D !== "undefined") {
        let cached = path2DCache.get(prim);
        if (!cached || cached.d !== d) {
          cached = { d, path: new Path2D(d) };
          path2DCache.set(prim, cached);
        }
        paintShape({ x: 0, y: 0, width: refW, height: refH }, true, cached.path);
      }
    } else if (tag === "text") {
      const text = (prim.textContent ?? prim.children.map((c) => c.textContent ?? "").join("")).replace(/\r\n?/g, "\n");
      if (text.length > 0) {
        const tx = resolveDim(attrs["x"], attrs["refX"], refW) ?? 0;
        const ty = resolveDim(attrs["y"], attrs["refY"], refH) ?? 0;
        const fontSize = safeNum(attrs["font-size"] ?? attrs["fontSize"], 12);
        const fontStyle = String(attrs["font-style"] ?? attrs["fontStyle"] ?? "normal");
        const fontWeight = String(attrs["font-weight"] ?? attrs["fontWeight"] ?? "normal");
        const fontFamily = String(attrs["font-family"] ?? attrs["fontFamily"] ?? "sans-serif");
        ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;
        const anchor = String(attrs["text-anchor"] ?? "start");
        ctx.textAlign = anchor === "middle" ? "center" : anchor === "end" ? "right" : "left";
        const vAnchor = String(
          attrs["textVerticalAnchor"] ?? attrs["text-vertical-anchor"] ?? attrs["dominant-baseline"] ?? "middle",
        ).toLowerCase();
        ctx.textBaseline =
          vAnchor === "top" || vAnchor === "hanging" || vAnchor === "text-before-edge"
            ? "top"
            : vAnchor === "bottom" || vAnchor === "alphabetic" || vAnchor === "text-after-edge"
              ? "bottom"
              : "middle";
        const fillPaint = resolvePaintValue(fill, { x: 0, y: 0, width: refW, height: refH }, refW, refH);
        ctx.fillStyle = fillPaint.active ? fillPaint.style : "#e2e8f0";
        if (fillOpacity < 1) ctx.globalAlpha = baseAlpha * fillOpacity;
        if (!text.includes("\n")) {
          ctx.fillText(text, tx, ty);
        } else {
          const lines = text.split("\n");
          const lineHeight = fontSize * 1.25;
          const startY =
            ctx.textBaseline === "top"
              ? ty
              : ctx.textBaseline === "bottom"
                ? ty - (lines.length - 1) * lineHeight
                : ty - ((lines.length - 1) * lineHeight) / 2;
          for (let i = 0; i < lines.length; i++) {
            ctx.fillText(lines[i]!, tx, startY + i * lineHeight);
          }
        }
        ctx.globalAlpha = baseAlpha;
      }
    } else if (tag === "image") {
      const href = attrs["href"] ?? attrs["xlink:href"];
      if (
        typeof href === "string" &&
        href.length > 0 &&
        !isUnsafeUrl(href) &&
        typeof ctx.drawImage === "function" &&
        typeof Image !== "undefined"
      ) {
        let img = imageElementCache.get(href);
        if (!img) {
          img = new Image();
          img.src = href;
          imageElementCache.set(href, img);
        }
        if (img.complete && (img.naturalWidth === undefined || img.naturalWidth > 0)) {
          const ix = resolveDim(attrs["x"], attrs["refX"], refW) ?? 0;
          const iy = resolveDim(attrs["y"], attrs["refY"], refH) ?? 0;
          const iw = resolveDim(attrs["width"], attrs["refWidth"], refW) ?? refW;
          const ih = resolveDim(attrs["height"], attrs["refHeight"], refH) ?? refH;
          if (iw > 0 && ih > 0) {
            ctx.drawImage(img, ix, iy, iw, ih);
          }
        }
      }
    }

    ctx.globalAlpha = prevAlpha;
    ctx.restore();
  };

  for (const root of glyph.roots) {
    drawPrimitive(root, width, height);
  }
}
