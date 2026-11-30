// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";

export type OmcAnnotationKind = "icon" | "diagram";

// ── Zero-Regex Balanced Tuple / Call Tokenizer ───────────────────────────────

type OmcAstNode =
  | { kind: "tuple"; items: OmcAstNode[] }
  | { kind: "call"; name: string; args: OmcAstNode[] }
  | { kind: "string"; value: string }
  | { kind: "atom"; value: string };

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function skipWs(src: string, pos: number): number {
  while (pos < src.length && isWhitespaceChar(src[pos]!)) {
    pos++;
  }
  return pos;
}

function parseQuotedString(src: string, startPos: number): { node: OmcAstNode; nextPos: number } {
  let pos = startPos + 1; // skip opening '"'
  let out = "";
  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === "\\" && pos + 1 < src.length) {
      const next = src[pos + 1]!;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      pos += 2;
      continue;
    }
    if (ch === '"') {
      pos++;
      break;
    }
    out += ch;
    pos++;
  }
  return { node: { kind: "string", value: out }, nextPos: pos };
}

function parseDelimitedList(
  src: string,
  startPos: number,
  closeChar: string,
): { items: OmcAstNode[]; nextPos: number } {
  let pos = startPos + 1; // skip openChar
  const items: OmcAstNode[] = [];
  pos = skipWs(src, pos);

  if (pos < src.length && src[pos] === closeChar) {
    return { items, nextPos: pos + 1 };
  }

  while (pos < src.length) {
    pos = skipWs(src, pos);
    if (pos >= src.length) break;

    const ch = src[pos]!;
    if (ch === closeChar) {
      items.push({ kind: "atom", value: "" });
      pos++;
      break;
    }
    if (ch === ",") {
      items.push({ kind: "atom", value: "" });
      pos++;
      continue;
    }

    const parsed = parseOmcValue(src, pos);
    items.push(parsed.node);
    pos = skipWs(src, parsed.nextPos);

    if (pos < src.length && src[pos] === ",") {
      pos++;
      continue;
    }
    if (pos < src.length && src[pos] === closeChar) {
      pos++;
      break;
    }
    // Defensive advance on unexpected token so parser always terminates
    pos++;
  }

  return { items, nextPos: pos };
}

function parseOmcValue(src: string, startPos: number): { node: OmcAstNode; nextPos: number } {
  let pos = skipWs(src, startPos);
  if (pos >= src.length) {
    return { node: { kind: "atom", value: "" }, nextPos: pos };
  }

  const ch = src[pos]!;
  if (ch === "{") {
    const res = parseDelimitedList(src, pos, "}");
    return { node: { kind: "tuple", items: res.items }, nextPos: res.nextPos };
  }
  if (ch === "[") {
    const res = parseDelimitedList(src, pos, "]");
    return { node: { kind: "tuple", items: res.items }, nextPos: res.nextPos };
  }
  if (ch === '"') {
    return parseQuotedString(src, pos);
  }
  if (ch === "(") {
    const res = parseDelimitedList(src, pos, ")");
    return { node: { kind: "tuple", items: res.items }, nextPos: res.nextPos };
  }

  const tokenStart = pos;
  while (pos < src.length) {
    const c = src[pos]!;
    if (c === "," || c === "}" || c === ")" || c === "]" || c === "(" || c === "{" || c === "[") {
      break;
    }
    pos++;
  }

  const rawToken = src.slice(tokenStart, pos).trim();
  const afterWs = skipWs(src, pos);
  if (afterWs < src.length && src[afterWs] === "(") {
    const callArgs = parseDelimitedList(src, afterWs, ")");
    return {
      node: { kind: "call", name: rawToken, args: callArgs.items },
      nextPos: callArgs.nextPos,
    };
  }

  return { node: { kind: "atom", value: rawToken }, nextPos: pos };
}

function findFirstTopLevelBrace(src: string): number {
  let inString = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < src.length) {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      return i;
    }
  }
  return -1;
}

// ── AST Extraction Helpers ───────────────────────────────────────────────────

function unwrapDynamicSelect(node: OmcAstNode | undefined): OmcAstNode | undefined {
  if (!node) return undefined;
  if (node.kind === "call" && node.name === "DynamicSelect" && node.args.length > 0) {
    return unwrapDynamicSelect(node.args[0]);
  }
  return node;
}

function asAtom(node: OmcAstNode | undefined): string {
  const n = unwrapDynamicSelect(node);
  if (!n) return "";
  if (n.kind === "atom") return n.value;
  if (n.kind === "string") return n.value;
  return "";
}

function asString(node: OmcAstNode | undefined): string {
  const n = unwrapDynamicSelect(node);
  if (!n) return "";
  if (n.kind === "string") return n.value;
  if (n.kind === "atom") return n.value;
  return "";
}

function parseFiniteNumber(raw: string): number | undefined {
  const s = raw.trim();
  if (s.length === 0 || s === "-") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

function asNumber(node: OmcAstNode | undefined): number | undefined {
  const atom = asAtom(node);
  return parseFiniteNumber(atom);
}

function asBoolean(node: OmcAstNode | undefined, defaultValue = true): boolean {
  const atom = asAtom(node).toLowerCase();
  if (atom === "false") return false;
  if (atom === "true") return true;
  return defaultValue;
}

function asPoint(node: OmcAstNode | undefined, defaultPt: [number, number] = [0, 0]): [number, number] {
  const n = unwrapDynamicSelect(node);
  if (!n || n.kind !== "tuple" || n.items.length < 2) return defaultPt;
  const x = asNumber(n.items[0]);
  const y = asNumber(n.items[1]);
  if (x === undefined || y === undefined) return defaultPt;
  return [x, y];
}

function asExtent(node: OmcAstNode | undefined): [[number, number], [number, number]] | undefined {
  const n = unwrapDynamicSelect(node);
  if (!n || n.kind !== "tuple" || n.items.length < 2) return undefined;
  const p1 = asPoint(n.items[0]);
  const p2 = asPoint(n.items[1]);
  return [p1, p2];
}

function asPoints(node: OmcAstNode | undefined): [number, number][] {
  const n = unwrapDynamicSelect(node);
  if (!n || n.kind !== "tuple") return [];
  const pts: [number, number][] = [];
  for (const item of n.items) {
    if (item.kind === "tuple" && item.items.length >= 2) {
      const x = asNumber(item.items[0]);
      const y = asNumber(item.items[1]);
      if (x !== undefined && y !== undefined) {
        pts.push([x, y]);
      }
    }
  }
  return pts;
}

function asRgbColor(node: OmcAstNode | undefined): [number, number, number] | undefined {
  const n = unwrapDynamicSelect(node);
  if (!n || n.kind !== "tuple" || n.items.length < 3) return undefined;
  const r = asNumber(n.items[0]);
  const g = asNumber(n.items[1]);
  const b = asNumber(n.items[2]);
  if (r === undefined || g === undefined || b === undefined) return undefined;
  if (r < 0 || g < 0 || b < 0) return undefined;
  const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return [clampByte(r), clampByte(g), clampByte(b)];
}

function formatRgb(rgb: [number, number, number] | undefined, fallback = "rgb(0,0,0)"): string {
  if (!rgb) return fallback;
  return `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
}

function escapeSvgXml(str: string): string {
  return str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// ── SVG Rendering Context & Helpers ──────────────────────────────────────────

interface OmcSvgCtx {
  defs: string[];
  defByKey: Map<string, string>;
  nextId: number;
}

function createOmcSvgCtx(): OmcSvgCtx {
  return { defs: [], defByKey: new Map(), nextId: 1 };
}

function allocDefId(ctx: OmcSvgCtx, key: string, buildDef: (id: string) => string): string {
  const existing = ctx.defByKey.get(key);
  if (existing) return existing;
  const id = `omc_def_${ctx.nextId++}`;
  ctx.defByKey.set(key, id);
  ctx.defs.push(buildDef(id));
  return id;
}

function formatOriginRotationTransform(origin: [number, number], rotationDeg: number): string {
  const ox = origin[0];
  const oy = -origin[1];
  const rot = rotationDeg !== 0 ? -rotationDeg : 0;
  const parts: string[] = [];
  if (ox !== 0 || oy !== 0) parts.push(`translate(${ox}, ${oy})`);
  if (rot !== 0) parts.push(`rotate(${rot})`);
  return parts.length > 0 ? ` transform="${parts.join(" ")}"` : "";
}

function computeStrokeWidth(thickness: number | undefined, isLine: boolean): number {
  if (thickness !== undefined && thickness > 0) {
    if (thickness <= 0.25) return isLine ? 1.0 : 0.85;
    return Math.min(3.5, Math.round((0.85 + (thickness - 0.25) * 0.35) * 100) / 100);
  }
  return isLine ? 1.25 : 0.85;
}

function buildStrokeAttrs(
  color: [number, number, number] | undefined,
  pattern: string,
  thickness: number | undefined,
  isLine: boolean,
): string {
  const sw = computeStrokeWidth(thickness, isLine);
  if (pattern === "LinePattern.None") {
    return ` stroke="none" stroke-width="${sw}" vector-effect="non-scaling-stroke"`;
  }
  const strokeColor = formatRgb(color, "rgb(0,0,0)");
  let dashAttr = "";
  if (pattern === "LinePattern.Dash") dashAttr = ' stroke-dasharray="4, 2"';
  else if (pattern === "LinePattern.DashDot") dashAttr = ' stroke-dasharray="4, 2, 1, 2"';
  else if (pattern === "LinePattern.DashDotDot") dashAttr = ' stroke-dasharray="4, 2, 1, 2, 1, 2"';
  else if (pattern === "LinePattern.Dot") dashAttr = ' stroke-dasharray="1, 2"';
  return ` stroke="${strokeColor}"${dashAttr} stroke-width="${sw}" vector-effect="non-scaling-stroke"`;
}

function buildFillAttr(
  ctx: OmcSvgCtx,
  fillPattern: string,
  lineColor: [number, number, number] | undefined,
  fillColor: [number, number, number] | undefined,
): string {
  const lc = formatRgb(lineColor, "rgb(0,0,0)");
  const fc = formatRgb(fillColor, "rgb(0,0,0)");
  const fcGrad = formatRgb(fillColor, "rgb(255,255,255)");

  switch (fillPattern) {
    case "FillPattern.Solid":
      return ` fill="${fc}"`;
    case "FillPattern.Horizontal":
    case "FillPattern.Vertical":
    case "FillPattern.Forward":
    case "FillPattern.Backward": {
      const rot =
        fillPattern === "FillPattern.Vertical"
          ? 90
          : fillPattern === "FillPattern.Forward"
            ? -45
            : fillPattern === "FillPattern.Backward"
              ? 45
              : 0;
      const key = `linepat:${rot}:${lc}:${fillColor ? fc : "none"}`;
      const id = allocDefId(ctx, key, (defId) => {
        const bg = fillColor ? `<rect width="4" height="4" fill="${fc}"/>` : "";
        const rotAttr = rot !== 0 ? ` patternTransform="rotate(${rot})"` : "";
        return `<pattern id="${defId}" x="0" y="0" width="4" height="4" patternUnits="userSpaceOnUse"${rotAttr}>${bg}<line x1="0" y1="2" x2="4" y2="2" stroke="${lc}" stroke-width="0.5"/></pattern>`;
      });
      return ` fill="url(#${id})"`;
    }
    case "FillPattern.Cross":
    case "FillPattern.CrossDiag": {
      const rot = fillPattern === "FillPattern.CrossDiag" ? 45 : 0;
      const key = `crosspat:${rot}:${lc}:${fillColor ? fc : "none"}`;
      const id = allocDefId(ctx, key, (defId) => {
        const bg = fillColor ? `<rect width="4" height="4" fill="${fc}"/>` : "";
        const rotAttr = rot !== 0 ? ` patternTransform="rotate(${rot})"` : "";
        return `<pattern id="${defId}" x="0" y="0" width="4" height="4" patternUnits="userSpaceOnUse"${rotAttr}>${bg}<line x1="0" y1="2" x2="4" y2="2" stroke="${lc}" stroke-width="0.5"/><line x1="2" y1="0" x2="2" y2="4" stroke="${lc}" stroke-width="0.5"/></pattern>`;
      });
      return ` fill="url(#${id})"`;
    }
    case "FillPattern.HorizontalCylinder": {
      const key = `hcyl:${lc}:${fcGrad}`;
      const id = allocDefId(
        ctx,
        key,
        (defId) =>
          `<linearGradient id="${defId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${lc}"/><stop offset="0.5" stop-color="${fcGrad}"/><stop offset="1" stop-color="${lc}"/></linearGradient>`,
      );
      return ` fill="url(#${id})"`;
    }
    case "FillPattern.VerticalCylinder": {
      const key = `vcyl:${lc}:${fcGrad}`;
      const id = allocDefId(
        ctx,
        key,
        (defId) =>
          `<linearGradient id="${defId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${lc}"/><stop offset="0.5" stop-color="${fcGrad}"/><stop offset="1" stop-color="${lc}"/></linearGradient>`,
      );
      return ` fill="url(#${id})"`;
    }
    case "FillPattern.Sphere": {
      const key = `sphere:${lc}:${fcGrad}`;
      const id = allocDefId(
        ctx,
        key,
        (defId) =>
          `<radialGradient id="${defId}" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="${fcGrad}"/><stop offset="1" stop-color="${lc}"/></radialGradient>`,
      );
      return ` fill="url(#${id})"`;
    }
    default:
      return ' fill="none"';
  }
}

function buildSmoothBezierPath(points: readonly [number, number][], closed: boolean): string {
  if (points.length === 0) return "";
  const toSvg = (p: readonly [number, number]): [number, number] => [p[0], -p[1]];
  const parts: string[] = [];
  const p0 = toSvg(points[0]!);
  parts.push(`M ${p0[0]} ${p0[1]}`);
  if (points.length === 1) {
    return parts.join(" ");
  }
  if (points.length === 2) {
    const p1 = toSvg(points[1]!);
    parts.push(`L ${p1[0]} ${p1[1]}`);
    if (closed) parts.push("z");
    return parts.join(" ");
  }
  const firstSvg = toSvg(points[0]!);
  const secondSvg = toSvg(points[1]!);
  parts.push(`L ${(firstSvg[0] + secondSvg[0]) / 2} ${(firstSvg[1] + secondSvg[1]) / 2}`);
  for (let i = 1; i < points.length - 1; i++) {
    const cp = toSvg(points[i]!);
    const next = toSvg(points[i + 1]!);
    parts.push(`Q ${cp[0]} ${cp[1]} ${(cp[0] + next[0]) / 2} ${(cp[1] + next[1]) / 2}`);
  }
  const last = toSvg(points[points.length - 1]!);
  parts.push(`L ${last[0]} ${last[1]}`);
  if (closed) parts.push("z");
  return parts.join(" ");
}

function buildLineArrowsAttrs(
  ctx: OmcSvgCtx,
  arrowNode: OmcAstNode | undefined,
  arrowSize: number | undefined,
  color: [number, number, number] | undefined,
  thickness: number | undefined,
): string {
  const size = arrowSize ?? 3;
  if (size <= 0) return "";
  const unwrapped = unwrapDynamicSelect(arrowNode);
  if (!unwrapped || unwrapped.kind !== "tuple" || unwrapped.items.length < 2) return "";
  const startArrow = asAtom(unwrapped.items[0]);
  const endArrow = asAtom(unwrapped.items[1]);
  const hasStart = startArrow.length > 0 && startArrow !== "Arrow.None";
  const hasEnd = endArrow.length > 0 && endArrow !== "Arrow.None";
  if (!hasStart && !hasEnd) return "";

  const strokeColor = formatRgb(color, "rgb(0,0,0)");
  const width = thickness ?? 0.25;
  const makeMarker = (arrowKind: string): string => {
    const key = `marker:${arrowKind}:${size}:${strokeColor}:${width}`;
    return allocDefId(ctx, key, (defId) => {
      let pathEl: string;
      if (arrowKind === "Arrow.Open") {
        pathEl = `<path d="M 0 0 L 10 5 L 0 10" fill="none" stroke="${strokeColor}" stroke-width="${width}" vector-effect="non-scaling-stroke"/>`;
      } else if (arrowKind === "Arrow.Half") {
        pathEl = `<path d="M 0 0 L 10 5" fill="none" stroke="${strokeColor}" stroke-width="${width}" vector-effect="non-scaling-stroke"/>`;
      } else {
        pathEl = `<path d="M 0 0 L 10 5 L 0 10 z" fill="${strokeColor}"/>`;
      }
      return `<marker id="${defId}" markerWidth="${size}" markerHeight="${size}" refX="10" refY="5" viewBox="0 0 10 10" orient="auto-start-reverse" markerUnits="userSpaceOnUse">${pathEl}</marker>`;
    });
  };

  let attrs = "";
  if (hasStart) attrs += ` marker-start="url(#${makeMarker(startArrow)})"`;
  if (hasEnd) attrs += ` marker-end="url(#${makeMarker(endArrow)})"`;
  return attrs;
}

function buildBevelPolylinePair(
  x: number,
  y: number,
  width: number,
  height: number,
  inset: number,
  topLeftColor: string,
  bottomRightColor: string,
): string {
  const x1 = x + inset;
  const y1 = y + inset;
  const x2 = x + width - inset;
  const y2 = y + height - inset;
  return (
    `<polyline points="${x1},${y2} ${x1},${y1} ${x2},${y1}" fill="none" stroke="${topLeftColor}" stroke-width="1" vector-effect="non-scaling-stroke"/>` +
    `<polyline points="${x2},${y1} ${x2},${y2} ${x1},${y2}" fill="none" stroke="${bottomRightColor}" stroke-width="1" vector-effect="non-scaling-stroke"/>`
  );
}

function expandTextString(raw: string, modelName?: string): string {
  if (!modelName || !raw.includes("%name")) return raw;
  const shortName = modelName.includes(".") ? modelName.slice(modelName.lastIndexOf(".") + 1) : modelName;
  return raw.replaceAll("%name", shortName);
}

function renderOmcPrimitive(ctx: OmcSvgCtx, node: OmcAstNode, modelName?: string): string | null {
  if (node.kind !== "call") return null;
  const { name, args } = node;

  const visible = asBoolean(args[0], true);
  const visAttr = ` visibility="${visible ? "visible" : "hidden"}"`;
  const origin = asPoint(args[1], [0, 0]);
  const rotation = asNumber(args[2]) ?? 0;
  const originRotAttr = formatOriginRotationTransform(origin, rotation);

  if (name === "Rectangle") {
    const lineColor = asRgbColor(args[3]);
    const fillColor = asRgbColor(args[4]);
    const pattern = asAtom(args[5]) || "LinePattern.Solid";
    const fillPattern = asAtom(args[6]) || "FillPattern.None";
    const lineThickness = asNumber(args[7]);
    const borderPattern = asAtom(args[8]) || "BorderPattern.None";
    const extent = asExtent(args[9]);
    if (!extent) return null;
    const radius = asNumber(args[10]);

    const minX = Math.min(extent[0][0], extent[1][0]);
    const maxX = Math.max(extent[0][0], extent[1][0]);
    const minY = Math.min(extent[0][1], extent[1][1]);
    const maxY = Math.max(extent[0][1], extent[1][1]);
    const x = minX;
    const y = -maxY;
    const width = maxX - minX;
    const height = maxY - minY;
    const radiusAttr = radius !== undefined && radius > 0 ? ` rx="${radius}" ry="${radius}"` : "";
    const fillAttr = buildFillAttr(ctx, fillPattern, lineColor, fillColor);
    const strokeAttr = buildStrokeAttrs(lineColor, pattern, lineThickness, false);

    const hasBevel =
      width > 0 &&
      height > 0 &&
      (borderPattern === "BorderPattern.Raised" ||
        borderPattern === "BorderPattern.Sunken" ||
        borderPattern === "BorderPattern.Engraved");
    if (!hasBevel) {
      return `<rect width="${width}" height="${height}" x="${x}" y="${y}"${radiusAttr}${fillAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
    }
    const rectEl = `<rect width="${width}" height="${height}" x="${x}" y="${y}"${radiusAttr}${fillAttr}${strokeAttr}/>`;
    const inset = Math.round(Math.min(1.5, width / 6, height / 6) * 100) / 100;
    const light = "rgb(255,255,255)";
    const dark = "rgb(100,100,100)";
    let bevelPolylines = "";
    if (borderPattern === "BorderPattern.Raised") {
      bevelPolylines = buildBevelPolylinePair(x, y, width, height, inset, light, dark);
    } else if (borderPattern === "BorderPattern.Sunken") {
      bevelPolylines = buildBevelPolylinePair(x, y, width, height, inset, dark, light);
    } else {
      const inset2 = Math.round(inset * 2 * 100) / 100;
      bevelPolylines =
        buildBevelPolylinePair(x, y, width, height, inset, dark, light) +
        buildBevelPolylinePair(x, y, width, height, inset2, light, dark);
    }
    return `<g${originRotAttr}${visAttr}>${rectEl}${bevelPolylines}</g>`;
  }

  if (name === "Ellipse") {
    const lineColor = asRgbColor(args[3]);
    const fillColor = asRgbColor(args[4]);
    const pattern = asAtom(args[5]) || "LinePattern.Solid";
    const fillPattern = asAtom(args[6]) || "FillPattern.None";
    const lineThickness = asNumber(args[7]);
    const extent = asExtent(args[8]);
    if (!extent) return null;
    const startAngle = asNumber(args[9]) ?? 0;
    const endAngle = asNumber(args[10]) ?? 360;
    const closure = asAtom(args[11]) || "EllipseClosure.Automatic";

    const minX = Math.min(extent[0][0], extent[1][0]);
    const maxX = Math.max(extent[0][0], extent[1][0]);
    const minY = Math.min(extent[0][1], extent[1][1]);
    const maxY = Math.max(extent[0][1], extent[1][1]);
    const rx = (maxX - minX) / 2;
    const ry = (maxY - minY) / 2;
    const cx = (minX + maxX) / 2;
    const cy = -(minY + maxY) / 2;
    const fillAttr = buildFillAttr(ctx, fillPattern, lineColor, fillColor);
    const strokeAttr = buildStrokeAttrs(lineColor, pattern, lineThickness, false);

    const deltaAngle = endAngle - startAngle;
    if (Math.abs(deltaAngle) < 360 && Math.abs(deltaAngle) > 1e-6) {
      const radStart = (startAngle * Math.PI) / 180;
      const radEnd = (endAngle * Math.PI) / 180;
      const xStart = cx + rx * Math.cos(radStart);
      const yStart = cy - ry * Math.sin(radStart);
      const xEnd = cx + rx * Math.cos(radEnd);
      const yEnd = cy - ry * Math.sin(radEnd);
      const largeArc = Math.abs(deltaAngle) > 180 ? 1 : 0;
      const sweep = deltaAngle >= 0 ? 0 : 1;
      const hasFill = fillPattern !== "FillPattern.None";
      const effectiveClosure =
        closure === "EllipseClosure.Automatic" ? (hasFill ? "EllipseClosure.Radial" : "EllipseClosure.None") : closure;
      let d: string;
      if (effectiveClosure === "EllipseClosure.Radial") {
        d = `M ${cx} ${cy} L ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd} Z`;
      } else if (effectiveClosure === "EllipseClosure.Chord") {
        d = `M ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd} Z`;
      } else {
        d = `M ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd}`;
      }
      return `<path d="${d}"${fillAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
    }
    return `<ellipse rx="${rx}" ry="${ry}" cx="${cx}" cy="${cy}"${fillAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
  }

  if (name === "Line") {
    const pts = asPoints(args[3]);
    if (pts.length === 0) return null;
    const color = asRgbColor(args[4]);
    const pattern = asAtom(args[5]) || "LinePattern.Solid";
    const thickness = asNumber(args[6]);
    const arrowAttr = buildLineArrowsAttrs(ctx, args[7], asNumber(args[8]), color, thickness);
    const smooth = asAtom(args[9]) || "Smooth.None";
    const strokeAttr = buildStrokeAttrs(color, pattern, thickness, true);

    if (smooth === "Smooth.Bezier" && pts.length >= 3) {
      const d = buildSmoothBezierPath(pts, false);
      return `<path d="${d}" fill="none"${arrowAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
    }
    const pointsStr = pts.map(([x, y]) => `${x},${-y}`).join(" ");
    return `<polyline points="${pointsStr}" fill="none"${arrowAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
  }

  if (name === "Polygon") {
    const lineColor = asRgbColor(args[3]);
    const fillColor = asRgbColor(args[4]);
    const pattern = asAtom(args[5]) || "LinePattern.Solid";
    const fillPattern = asAtom(args[6]) || "FillPattern.None";
    const lineThickness = asNumber(args[7]);
    const pts = asPoints(args[8]);
    if (pts.length === 0) return null;
    const smooth = asAtom(args[9]) || "Smooth.None";
    const fillAttr = buildFillAttr(ctx, fillPattern, lineColor, fillColor);
    const strokeAttr = buildStrokeAttrs(lineColor, pattern, lineThickness, false);

    if (smooth === "Smooth.Bezier" && pts.length >= 3) {
      const d = buildSmoothBezierPath(pts, true);
      return `<path d="${d}"${fillAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
    }
    const pointsStr = pts.map(([x, y]) => `${x},${-y}`).join(" ");
    return `<polygon points="${pointsStr}"${fillAttr}${strokeAttr}${originRotAttr}${visAttr}/>`;
  }

  if (name === "Text") {
    const lineColor = asRgbColor(args[3]);
    const extent = asExtent(args[8]);
    if (!extent) return null;
    const rawStr = asString(args[9]);
    const str = expandTextString(rawStr, modelName);
    if (!str || str.trim().length === 0) return "";

    const minX = Math.min(extent[0][0], extent[1][0]);
    const maxX = Math.max(extent[0][0], extent[1][0]);
    const minY = Math.min(extent[0][1], extent[1][1]);
    const maxY = Math.max(extent[0][1], extent[1][1]);
    const width = maxX - minX;
    const height = maxY - minY;

    const align = asAtom(args[14]) || "TextAlignment.Center";
    const textAnchor = align === "TextAlignment.Left" ? "start" : align === "TextAlignment.Right" ? "end" : "middle";
    const textX = align === "TextAlignment.Left" ? minX : align === "TextAlignment.Right" ? maxX : (minX + maxX) / 2;
    const textY = -(minY + maxY) / 2;

    const normalizedStr = str.replaceAll("\r\n", "\n");
    const hasNewlines = normalizedStr.includes("\n");
    const lines = hasNewlines ? normalizedStr.split("\n") : null;

    let fontSize = asNumber(args[10]) ?? 0;
    if (fontSize <= 0) {
      const charCount = lines ? Math.max(...lines.map((l) => l.length), 1) : Math.max(str.length, 1);
      const lineCount = lines ? lines.length : 1;
      const maxByWidth = width > 0 ? width / (charCount * 0.6) : 12;
      const maxByHeight = height > 0 ? height / lineCount : 12;
      fontSize = Math.round(Math.max(Math.min(maxByWidth, maxByHeight) * 0.9, 4) * 100) / 100;
    }

    const textColor = asRgbColor(args[11]) ?? lineColor;
    const fill = formatRgb(textColor, "rgb(0,0,0)");
    const fontName = asString(args[12]) || "sans-serif";
    const styleNode = unwrapDynamicSelect(args[13]);
    const styles = styleNode?.kind === "tuple" ? styleNode.items.map((i) => asAtom(i)) : [];
    const fontStyle = styles.includes("TextStyle.Italic") ? "italic" : "normal";
    const fontWeight = styles.includes("TextStyle.Bold") ? "bold" : "normal";
    const textDecoration = styles.includes("TextStyle.UnderLine") ? "underline" : "none";

    const textContent = lines
      ? (() => {
          const startDyVal = Number((-((lines.length - 1) * 0.6)).toFixed(2));
          const startDy = `${startDyVal}em`;
          return lines
            .map((line, i) => `<tspan x="${textX}" dy="${i === 0 ? startDy : "1.2em"}">${escapeSvgXml(line)}</tspan>`)
            .join("");
        })()
      : escapeSvgXml(str);

    const textEl = `<text x="${textX}" y="${textY}" dominant-baseline="central" text-anchor="${textAnchor}" text-rendering="geometricPrecision" font-size="${fontSize}" font-family="${escapeSvgXml(fontName)}" fill="${fill}" font-style="${fontStyle}" font-weight="${fontWeight}" text-decoration="${textDecoration}"${originRotAttr ? "" : visAttr}>${textContent}</text>`;
    return originRotAttr ? `<g${originRotAttr}${visAttr}>${textEl}</g>` : textEl;
  }

  if (name === "Bitmap") {
    const extent = asExtent(args[3]);
    if (!extent) return null;
    const fileName = asString(args[4]);
    const imageSource = asString(args[5]).trim();
    const minX = Math.min(extent[0][0], extent[1][0]);
    const maxX = Math.max(extent[0][0], extent[1][0]);
    const minY = Math.min(extent[0][1], extent[1][1]);
    const maxY = Math.max(extent[0][1], extent[1][1]);
    const x = minX;
    const y = -maxY;
    const width = maxX - minX;
    const height = maxY - minY;
    let href = "";
    if (imageSource.length > 0) {
      href = imageSource.startsWith("data:") ? imageSource : `data:image/png;base64,${imageSource}`;
    } else if (fileName.length > 0) {
      href = fileName;
    }
    const hrefAttr = href ? ` href="${escapeSvgXml(href)}"` : "";
    return `<image width="${width}" height="${height}" x="${x}" y="${y}"${hrefAttr}${originRotAttr}${visAttr}/>`;
  }

  return null;
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Converts OpenModelica's `getIconAnnotation` / `getDiagramAnnotation` tuple output
 * into a normalized Y-down `<svg viewBox="...">` string compatible with `computeSvgVisualSimilarity`.
 * Returns `null` when the annotation is empty, invalid, or contains no graphic primitives.
 */
export function buildOmcReferenceSvgFromAnnotation(
  annotationStr: string,
  kind: OmcAnnotationKind,
  modelName?: string,
): string | null {
  if (!annotationStr || annotationStr.trim().length === 0) return null;

  const braceStart = findFirstTopLevelBrace(annotationStr);
  if (braceStart === -1) return null;

  const parsed = parseOmcValue(annotationStr, braceStart);
  if (parsed.node.kind !== "tuple") return null;

  const rootItems = parsed.node.items;
  if (rootItems.length === 0) return null;

  // OMC tuple: {x1, y1, x2, y2, preserveAspectRatio, initialScale, gridX, gridY, {graphics...}}
  const graphicsNode = rootItems.length >= 9 ? rootItems[8] : undefined;
  if (!graphicsNode || graphicsNode.kind !== "tuple" || graphicsNode.items.length === 0) {
    return null;
  }

  const x1 = asNumber(rootItems[0]) ?? -100;
  const y1 = asNumber(rootItems[1]) ?? -100;
  const x2 = asNumber(rootItems[2]) ?? 100;
  const y2 = asNumber(rootItems[3]) ?? 100;
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  const width = maxX - minX || 200;
  const height = maxY - minY || 200;

  const preserveAspectRatio = asBoolean(rootItems[4], true);
  const parAttr = preserveAspectRatio ? "" : ' preserveAspectRatio="none"';

  const ctx = createOmcSvgCtx();
  const renderedItems: string[] = [];
  let primitiveCount = 0;

  for (const item of graphicsNode.items) {
    const svgEl = renderOmcPrimitive(ctx, item, modelName);
    if (svgEl !== null) {
      primitiveCount++;
      if (svgEl.length > 0) {
        renderedItems.push(svgEl);
      }
    }
  }

  if (primitiveCount === 0 || renderedItems.length === 0) {
    return null;
  }

  const defsBlock = ctx.defs.length > 0 ? `<defs>${ctx.defs.join("")}</defs>` : "";
  const titleBlock = modelName ? `<title>${escapeSvgXml(modelName)}</title>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${-maxY} ${width} ${height}"${parAttr} data-omc-kind="${kind}">${titleBlock}${defsBlock}<g>${renderedItems.join("")}</g></svg>`;
}

/**
 * Returns the canonical cache path for an OMC reference SVG:
 * `<cacheDir>/omc/<version>/<kind>/<modelFqn>.svg`.
 */
export function getOmcReferenceSvgCachePath(
  cacheDir: string,
  version: string,
  kind: OmcAnnotationKind,
  modelFqn: string,
): string {
  const safeFqn = modelFqn.replaceAll("/", "_").replaceAll("\\", "_");
  return path.join(cacheDir, "omc", version, kind, `${safeFqn}.svg`);
}

/**
 * Writes an OMC reference SVG string to the cache directory and returns the written path.
 */
export function writeCachedOmcReferenceSvg(
  cacheDir: string,
  version: string,
  kind: OmcAnnotationKind,
  modelFqn: string,
  svg: string,
): string {
  const cachePath = getOmcReferenceSvgCachePath(cacheDir, version, kind, modelFqn);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, svg, "utf-8");
  return cachePath;
}

/**
 * Reads a cached OMC reference SVG string if it exists and is non-empty.
 */
export function readCachedOmcReferenceSvg(
  cacheDir: string,
  version: string,
  kind: OmcAnnotationKind,
  modelFqn: string,
): string | undefined {
  if (!cacheDir || !version || !modelFqn) return undefined;
  const cachePath = getOmcReferenceSvgCachePath(cacheDir, version, kind, modelFqn);
  try {
    if (!fs.existsSync(cachePath)) return undefined;
    const content = fs.readFileSync(cachePath, "utf-8");
    return content.trim().length > 0 ? content : undefined;
  } catch {
    return undefined;
  }
}
