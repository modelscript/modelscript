// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  adaptColorForDarkMode,
  adaptSvgColors,
  adaptX6Markup,
  invertColorHelmlab,
  invertSvgColors,
  type DarkModeColorOptions,
} from "@modelscript/diagram";

export {
  adaptColorForDarkMode,
  adaptSvgColors,
  adaptX6Markup,
  invertColorHelmlab,
  invertSvgColors,
  type DarkModeColorOptions,
};

/**
 * Pads the viewBox of an SVG icon by 2.5% if it has a non-padded coordinate system
 * (e.g. standard Modelica extents like [-100, -100, 100, 100]), ensuring that outer
 * boundary strokes and rounded rectangle corner arcs (like Modelica.Icons.Package rx=25)
 * are never clipped by the SVG viewport boundary.
 */
export function padIconViewBox(svg: string): string {
  if (!svg || !svg.includes("<svg") || svg.includes('data-viewbox-padded="true"')) return svg;
  const vbMatch = svg.match(/viewBox\s*=\s*(["'])([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\1/);
  if (!vbMatch) return svg;

  const quote = vbMatch[1];
  const vx = parseFloat(vbMatch[2]!);
  const vy = parseFloat(vbMatch[3]!);
  const vw = parseFloat(vbMatch[4]!);
  const vh = parseFloat(vbMatch[5]!);

  if (isNaN(vx) || isNaN(vy) || isNaN(vw) || isNaN(vh) || vw <= 0 || vh <= 0) return svg;
  if (vx >= 0 && vy >= 0) return svg;

  const padX = vw * 0.025;
  const padY = vh * 0.025;
  const newVx = +(vx - padX).toFixed(2);
  const newVy = +(vy - padY).toFixed(2);
  const newVw = +(vw + padX * 2).toFixed(2);
  const newVh = +(vh + padY * 2).toFixed(2);

  return svg.replace(
    vbMatch[0],
    `data-viewbox-padded="true" viewBox=${quote}${newVx} ${newVy} ${newVw} ${newVh}${quote}`,
  );
}

/** Fast deterministic FNV-1a hash for scoping SVG <defs> IDs per icon. */
function hashSvgForScope(svg: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < svg.length; i++) {
    h ^= svg.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * Scopes all `id="..."` definitions and `#id` references (`url(#...)`, `href="#..."`, `xlink:href="#..."`)
 * inside an SVG using a deterministic content hash so multiple inline SVGs in the DOM never collide
 * on shared generator IDs like `msx_def_1`.
 */
export function scopeSvgIconIds(svg: string): string {
  if (!svg || !svg.includes("id=")) return svg;
  const ids = new Set<string>();
  const idScanRe = /\bid\s*=\s*(["'])([^"']+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = idScanRe.exec(svg)) !== null) {
    if (m[2]) ids.add(m[2]);
  }
  if (ids.size === 0) return svg;

  const suffix = `msi_${hashSvgForScope(svg)}`;
  return svg
    .replace(/\bid\s*=\s*(["'])([^"']+)\1/g, (full, q: string, id: string) =>
      ids.has(id) ? `id=${q}${id}_${suffix}${q}` : full,
    )
    .replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g, (full, q: string, id: string) =>
      ids.has(id) ? `url(${q}#${id}_${suffix}${q})` : full,
    )
    .replace(/\b((?:xlink:)?href)\s*=\s*(["'])#([^"']+)\2/g, (full, attr: string, q: string, id: string) =>
      ids.has(id) ? `${attr}=${q}#${id}_${suffix}${q}` : full,
    );
}

/**
 * Normalizes an SVG string for rendering inside an icon container (e.g. ComponentList, Tree):
 * - Uses standard DOMParser / XMLSerializer when available (in all browsers)
 * - Directly sets width="100%", height="100%", and overflow/sizing styles on the SVGSVGElement DOM node
 * - Scopes `<defs>` IDs so inline icons never collide on shared IDs in the DOM
 * - Completely avoids regex replacements on SVG markup to eliminate accidental child-node mutations
 */
export function normalizeSvgForIcon(svgStr: string): string {
  if (!svgStr || !svgStr.includes("<svg")) return svgStr;
  svgStr = scopeSvgIconIds(padIconViewBox(svgStr));

  let DOMParserCtor: typeof DOMParser | undefined = typeof DOMParser !== "undefined" ? DOMParser : undefined;
  let XMLSerializerCtor: typeof XMLSerializer | undefined =
    typeof XMLSerializer !== "undefined" ? XMLSerializer : undefined;

  // Node.js test environment fallback: lazy load jsdom if DOMParser is not globally available
  if (!DOMParserCtor) {
    try {
      const g = globalThis as typeof globalThis & {
        jsdom?: { JSDOM: new (html: string) => { window: Window & typeof globalThis } };
        require?: (id: string) => { JSDOM: new (html: string) => { window: Window & typeof globalThis } };
      };
      const jsdom = g.jsdom || (typeof g.require !== "undefined" ? g.require("jsdom") : undefined);
      if (jsdom) {
        const dom = new jsdom.JSDOM("");
        DOMParserCtor = dom.window.DOMParser;
        XMLSerializerCtor = dom.window.XMLSerializer;
      }
    } catch {
      // skip
    }
  }

  if (DOMParserCtor && XMLSerializerCtor && !/<!(?:DOCTYPE|ENTITY)\b/i.test(svgStr)) {
    try {
      const parser = new DOMParserCtor();
      const doc = parser.parseFromString(svgStr, "image/svg+xml");
      const svg = doc.querySelector("svg");
      if (svg && !doc.querySelector("parsererror")) {
        for (const bad of Array.from(svg.querySelectorAll("script, foreignObject, iframe, object, embed"))) {
          bad.remove();
        }
        for (const el of [svg, ...Array.from(svg.querySelectorAll("*"))]) {
          for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (
              name.startsWith("on") ||
              ((name === "href" || name === "xlink:href" || name === "src") &&
                /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i.test(attr.value))
            ) {
              el.removeAttribute(attr.name);
            }
          }
        }
        svg.setAttribute("width", "100%");
        svg.setAttribute("height", "100%");
        const existingStyle = svg.getAttribute("style") || "";
        svg.setAttribute("style", `overflow: hidden; max-width: 100%; max-height: 100%; ${existingStyle}`.trim());
        return new XMLSerializerCtor().serializeToString(svg);
      }
    } catch {
      // Fall through if DOMParser threw
    }
  }

  // Pure structural fallback without inner regex: extract only the opening <svg ...> tag
  const match = svgStr.match(/^[\s\S]*?(<svg\b[^>]*>)/i);
  if (!match || !match[1]) return svgStr;
  const originalTag = match[1];

  // Parse attributes of the root tag only using an XML attribute parser
  const attrsStr = originalTag.slice("<svg".length, -1);
  const keptAttrs: string[] = [];
  let existingStyle = "";
  const attrRegex = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(["'])([\s\S]*?)\2)?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(attrsStr)) !== null) {
    const name = m[1]!.toLowerCase();
    if (name === "width" || name === "height") continue;
    if (name === "style") {
      existingStyle = m[3] ?? "";
      continue;
    }
    keptAttrs.push(m[0]!);
  }

  const mergedStyle = `overflow: hidden; max-width: 100%; max-height: 100%; ${existingStyle}`.trim();
  const newTag = `<svg width="100%" height="100%" style="${mergedStyle}" ${keptAttrs.join(" ")}>`;
  return svgStr.replace(originalTag, newTag);
}
