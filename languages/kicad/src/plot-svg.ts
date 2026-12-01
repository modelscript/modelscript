// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Self-Contained SVG Plotters for PCB Boards & Schematics.
 *
 * Generates standalone SVG vector renderings of parsed `KiCadBoard` (`.kicad_pcb`)
 * and `KiCadSchematic` (`.kicad_sch`) models with dark/light themes, layer
 * visibility filtering, copper traces/arcs/pads/vias/zones, and schematic symbols.
 */

import type {
  KiCadArc,
  KiCadBoard,
  KiCadFootprint,
  KiCadPad,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadZone,
} from "./types.js";

export interface KiCadSvgPlotOptions {
  widthPx?: number;
  heightPx?: number;
  paddingMm?: number;
  theme?: "dark" | "light";
  layers?: string[];
  showSilkscreen?: boolean;
  showCourtyards?: boolean;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  valid: boolean;
}

interface PlotSheetPin {
  name: string;
  direction?: string;
  at?: [number, number];
}

interface PlotSheet {
  sheetName?: string;
  name?: string;
  sheetFile?: string;
  file?: string;
  at?: [number, number];
  size?: [number, number];
  pins?: PlotSheetPin[];
}

interface ThemePalette {
  bg: string;
  fCu: string;
  bCu: string;
  inCu: string[];
  viaCopper: string;
  holeFill: string;
  edgeCuts: string;
  silkscreen: string;
  courtyard: string;
  keepout: string;
  schWire: string;
  schBus: string;
  schJunction: string;
  schNoConnect: string;
  schSymFill: string;
  schSymStroke: string;
  schPin: string;
  schRefText: string;
  schValText: string;
  schLabel: string;
  schGlobalLabel: string;
  schHierLabel: string;
  schSheetFill: string;
  schSheetStroke: string;
}

const DARK_THEME: ThemePalette = {
  bg: "#0f172a",
  fCu: "#ef4444",
  bCu: "#3b82f6",
  inCu: ["#22c55e", "#eab308", "#a855f7", "#06b6d4"],
  viaCopper: "#eab308",
  holeFill: "#0f172a",
  edgeCuts: "#facc15",
  silkscreen: "#e2e8f0",
  courtyard: "#f472b6",
  keepout: "#fb923c",
  schWire: "#4ade80",
  schBus: "#60a5fa",
  schJunction: "#4ade80",
  schNoConnect: "#38bdf8",
  schSymFill: "#1e293b",
  schSymStroke: "#f87171",
  schPin: "#cbd5e1",
  schRefText: "#38bdf8",
  schValText: "#fde047",
  schLabel: "#f8fafc",
  schGlobalLabel: "#fbbf24",
  schHierLabel: "#c084fc",
  schSheetFill: "#1e293b",
  schSheetStroke: "#94a3b8",
};

const LIGHT_THEME: ThemePalette = {
  bg: "#f8fafc",
  fCu: "#dc2626",
  bCu: "#2563eb",
  inCu: ["#16a34a", "#ca8a04", "#9333ea", "#0891b2"],
  viaCopper: "#b45309",
  holeFill: "#f8fafc",
  edgeCuts: "#ca8a04",
  silkscreen: "#0f172a",
  courtyard: "#db2777",
  keepout: "#ea580c",
  schWire: "#15803d",
  schBus: "#1d4ed8",
  schJunction: "#15803d",
  schNoConnect: "#0284c7",
  schSymFill: "#fef9c3",
  schSymStroke: "#991b1b",
  schPin: "#334155",
  schRefText: "#0369a1",
  schValText: "#334155",
  schLabel: "#0f172a",
  schGlobalLabel: "#b45309",
  schHierLabel: "#7e22ce",
  schSheetFill: "#f1f5f9",
  schSheetStroke: "#475569",
};

function getTheme(theme?: "dark" | "light"): ThemePalette {
  return theme === "light" ? LIGHT_THEME : DARK_THEME;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.abs(n) < 1e-9 ? 0 : n;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function createBBox(): BBox {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, valid: false };
}

function includePoint(bbox: BBox, x: number, y: number, margin = 0): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const m = Number.isFinite(margin) && margin > 0 ? margin : 0;
  if (x - m < bbox.minX) bbox.minX = x - m;
  if (x + m > bbox.maxX) bbox.maxX = x + m;
  if (y - m < bbox.minY) bbox.minY = y - m;
  if (y + m > bbox.maxY) bbox.maxY = y + m;
  bbox.valid = true;
}

function finalizeViewBox(
  bbox: BBox,
  fallback: [number, number, number, number],
  paddingMm: number,
  options?: KiCadSvgPlotOptions,
): { vbX: number; vbY: number; vbW: number; vbH: number; widthPx: number; heightPx: number } {
  const minX = bbox.valid ? bbox.minX : fallback[0];
  const minY = bbox.valid ? bbox.minY : fallback[1];
  const maxX = bbox.valid ? bbox.maxX : fallback[2];
  const maxY = bbox.valid ? bbox.maxY : fallback[3];

  const pad = Math.max(0, paddingMm);
  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const vbX = minX - pad;
  const vbY = minY - pad;
  const vbW = rawW + 2 * pad;
  const vbH = rawH + 2 * pad;

  let widthPx: number;
  let heightPx: number;
  if (options?.widthPx !== undefined && options.heightPx !== undefined) {
    widthPx = Math.max(1, Math.round(options.widthPx));
    heightPx = Math.max(1, Math.round(options.heightPx));
  } else if (options?.widthPx !== undefined) {
    widthPx = Math.max(1, Math.round(options.widthPx));
    heightPx = Math.max(1, Math.round((widthPx * vbH) / vbW));
  } else if (options?.heightPx !== undefined) {
    heightPx = Math.max(1, Math.round(options.heightPx));
    widthPx = Math.max(1, Math.round((heightPx * vbW) / vbH));
  } else {
    widthPx = 800;
    heightPx = Math.max(120, Math.round((widthPx * vbH) / vbW));
  }

  return { vbX, vbY, vbW, vbH, widthPx, heightPx };
}

function sanitizeLayerId(layer: string): string {
  return `layer-${layer.replace(/[^A-Za-z0-9_-]+/g, "_")}`;
}

function normalizeLayerAlias(layer: string): string {
  if (layer === "F.Silkscreen") return "F.SilkS";
  if (layer === "B.Silkscreen") return "B.SilkS";
  return layer;
}

function buildLayerFilter(layers?: string[]): Set<string> | null {
  if (!layers) return null;
  const set = new Set<string>();
  for (const l of layers) {
    set.add(l);
    set.add(normalizeLayerAlias(l));
  }
  return set;
}

function isLayerVisible(filter: Set<string> | null, layer: string): boolean {
  if (!filter) return true;
  return filter.has(layer) || filter.has(normalizeLayerAlias(layer));
}

function copperColor(layer: string, palette: ThemePalette): string {
  if (layer === "F.Cu") return palette.fCu;
  if (layer === "B.Cu") return palette.bCu;
  const m = /^In(\d+)\.Cu$/.exec(layer);
  const idx = m ? Math.max(0, Number.parseInt(m[1]!, 10) - 1) : 0;
  return palette.inCu[idx % palette.inCu.length] ?? palette.fCu;
}

function isCopperLayer(layer: string): boolean {
  return layer === "F.Cu" || layer === "B.Cu" || /^In\d+\.Cu$/.test(layer);
}

function isSilkscreenLayer(layer: string): boolean {
  const norm = normalizeLayerAlias(layer);
  return norm === "F.SilkS" || norm === "B.SilkS";
}

function arcToSvgPath(arc: KiCadArc): string {
  const [x1, y1] = arc.start;
  const [x2, y2] = arc.mid;
  const [x3, y3] = arc.end;

  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-8) {
    return `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x3)} ${fmt(y3)}`;
  }

  const s1 = x1 * x1 + y1 * y1;
  const s2 = x2 * x2 + y2 * y2;
  const s3 = x3 * x3 + y3 * y3;
  const cx = (s1 * (y2 - y3) + s2 * (y3 - y1) + s3 * (y1 - y2)) / d;
  const cy = (s1 * (x3 - x2) + s2 * (x1 - x3) + s3 * (x2 - x1)) / d;
  const r = Math.hypot(x1 - cx, y1 - cy);

  if (!Number.isFinite(r) || r < 1e-6 || r > 1e6) {
    return `M ${fmt(x1)} ${fmt(y1)} L ${fmt(x3)} ${fmt(y3)}`;
  }

  const a1 = Math.atan2(y1 - cy, x1 - cx);
  const a3 = Math.atan2(y3 - cy, x3 - cx);
  const cross = (x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1);
  const sweepFlag = cross > 0 ? 1 : 0;
  const twoPi = Math.PI * 2;
  const delta = sweepFlag === 1 ? (((a3 - a1) % twoPi) + twoPi) % twoPi : (((a1 - a3) % twoPi) + twoPi) % twoPi;
  const largeArcFlag = delta > Math.PI ? 1 : 0;

  return `M ${fmt(x1)} ${fmt(y1)} A ${fmt(r)} ${fmt(r)} 0 ${largeArcFlag} ${sweepFlag} ${fmt(x3)} ${fmt(y3)}`;
}

function padCopperLayers(pad: KiCadPad, fpLayer: string, boardCopperLayers: readonly string[]): string[] {
  const out = new Set<string>();
  for (const rawLayer of pad.layers) {
    if (rawLayer === "*.Cu") {
      for (const cl of boardCopperLayers) out.add(cl);
      out.add("F.Cu");
      out.add("B.Cu");
    } else if (isCopperLayer(rawLayer)) {
      out.add(rawLayer);
    }
  }
  if (out.size === 0 && pad.padType !== "np_thru_hole") {
    out.add(isCopperLayer(fpLayer) ? fpLayer : "F.Cu");
  }
  return [...out];
}

function renderPadSvg(pad: KiCadPad, fp: KiCadFootprint, color: string, holeFill: string): string {
  const [cx, cy] = pad.boardPos;
  const [w, h] = pad.size;
  const rotDeg = pad.hasExplicitRotation ? pad.rotation : pad.rotation || fp.rotation;
  const transformAttr = Math.abs(rotDeg) > 1e-6 ? ` transform="rotate(${fmt(-rotDeg)} ${fmt(cx)} ${fmt(cy)})"` : "";

  const parts: string[] = [];
  if (pad.shape === "circle") {
    const r = Math.max(w, h) * 0.5;
    parts.push(`<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r)}" fill="${color}" />`);
  } else if (pad.shape === "oval") {
    const rx = Math.min(w, h) * 0.5;
    parts.push(
      `<rect x="${fmt(cx - w * 0.5)}" y="${fmt(cy - h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(rx)}" ry="${fmt(rx)}" fill="${color}"${transformAttr} />`,
    );
  } else if (pad.shape === "roundrect") {
    const ratio = pad.roundrectRratio ?? 0.25;
    const r = Math.min(w, h) * ratio;
    parts.push(
      `<rect x="${fmt(cx - w * 0.5)}" y="${fmt(cy - h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(r)}" ry="${fmt(r)}" fill="${color}"${transformAttr} />`,
    );
  } else {
    parts.push(
      `<rect x="${fmt(cx - w * 0.5)}" y="${fmt(cy - h * 0.5)}" width="${fmt(w)}" height="${fmt(h)}" fill="${color}"${transformAttr} />`,
    );
  }

  if (pad.drill > 0) {
    if (pad.drillSize) {
      const [dw, dh] = pad.drillSize;
      const dr = Math.min(dw, dh) * 0.5;
      parts.push(
        `<rect x="${fmt(cx - dw * 0.5)}" y="${fmt(cy - dh * 0.5)}" width="${fmt(dw)}" height="${fmt(dh)}" rx="${fmt(dr)}" ry="${fmt(dr)}" fill="${holeFill}"${transformAttr} />`,
      );
    } else {
      parts.push(`<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(pad.drill * 0.5)}" fill="${holeFill}" />`);
    }
  }

  return parts.join("");
}

function renderZoneSvg(zone: KiCadZone, palette: ThemePalette): string[] {
  const color = copperColor(zone.layer, palette);
  const out: string[] = [];

  if (zone.filledPolygons && zone.filledPolygons.length > 0) {
    for (const fp of zone.filledPolygons) {
      if (fp.vertices.length < 3) continue;
      const fpColor = copperColor(fp.layer || zone.layer, palette);
      const pts = fp.vertices.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
      out.push(
        `<polygon points="${pts}" fill="${fpColor}" fill-opacity="0.28" stroke="${fpColor}" stroke-width="0.08" stroke-opacity="0.65" />`,
      );
    }
  } else if (zone.vertices.length >= 3) {
    const pts = zone.vertices.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
    out.push(
      `<polygon points="${pts}" fill="${color}" fill-opacity="0.14" stroke="${color}" stroke-width="0.12" stroke-dasharray="0.6 0.4" />`,
    );
  }

  return out;
}

function computeBoardBBox(board: KiCadBoard): BBox {
  const bbox = createBBox();

  for (const [x, y] of board.outline) includePoint(bbox, x, y);
  for (const hole of board.outlineHoles ?? []) {
    for (const [x, y] of hole) includePoint(bbox, x, y);
  }
  for (const seg of board.segments) {
    const hw = seg.width * 0.5;
    includePoint(bbox, seg.start[0], seg.start[1], hw);
    includePoint(bbox, seg.end[0], seg.end[1], hw);
  }
  for (const arc of board.arcs) {
    const hw = arc.width * 0.5;
    includePoint(bbox, arc.start[0], arc.start[1], hw);
    includePoint(bbox, arc.mid[0], arc.mid[1], hw);
    includePoint(bbox, arc.end[0], arc.end[1], hw);
  }
  for (const via of board.vias) {
    includePoint(bbox, via.at[0], via.at[1], via.size * 0.5);
  }
  for (const zone of board.zones) {
    for (const [x, y] of zone.vertices) includePoint(bbox, x, y);
    for (const fp of zone.filledPolygons ?? []) {
      for (const [x, y] of fp.vertices) includePoint(bbox, x, y);
    }
  }
  for (const kz of board.keepoutZones ?? []) {
    for (const [x, y] of kz.vertices) includePoint(bbox, x, y);
  }
  for (const gl of board.graphicLines ?? []) {
    includePoint(bbox, gl.start[0], gl.start[1], gl.width * 0.5);
    includePoint(bbox, gl.end[0], gl.end[1], gl.width * 0.5);
  }
  for (const gp of board.graphicPolys ?? []) {
    for (const [x, y] of gp.vertices) includePoint(bbox, x, y);
  }
  for (const gt of board.graphicTexts ?? []) {
    includePoint(bbox, gt.at[0], gt.at[1], gt.charHeightMm);
  }
  for (const fp of board.footprints) {
    includePoint(bbox, fp.at[0], fp.at[1]);
    for (const pad of fp.pads) {
      const margin = Math.max(pad.size[0], pad.size[1]) * 0.5;
      includePoint(bbox, pad.boardPos[0], pad.boardPos[1], margin);
    }
    if (fp.courtyardBbox) {
      includePoint(bbox, fp.courtyardBbox[0], fp.courtyardBbox[1]);
      includePoint(bbox, fp.courtyardBbox[2], fp.courtyardBbox[3]);
    }
    for (const [x, y] of fp.fabPolygon ?? []) {
      includePoint(bbox, x, y);
    }
  }

  return bbox;
}

/**
 * Renders a parsed `KiCadBoard` into a self-contained SVG string.
 */
export function plotKiCadBoardSvg(board: KiCadBoard, options?: KiCadSvgPlotOptions): string {
  const palette = getTheme(options?.theme);
  const paddingMm = options?.paddingMm ?? 2;
  const layerFilter = buildLayerFilter(options?.layers);
  const showSilkscreen = options?.showSilkscreen !== false;
  const showCourtyards = options?.showCourtyards === true;

  const bbox = computeBoardBBox(board);
  const { vbX, vbY, vbW, vbH, widthPx, heightPx } = finalizeViewBox(bbox, [0, 0, 100, 80], paddingMm, options);

  // Collect ordered copper layers: B.Cu, inner InN.Cu layers, then F.Cu on top
  const copperSet = new Set<string>(["F.Cu", "B.Cu"]);
  for (const l of board.layers) {
    if (isCopperLayer(l.name)) copperSet.add(l.name);
  }
  for (const seg of board.segments) {
    if (isCopperLayer(seg.layer)) copperSet.add(seg.layer);
  }
  for (const arc of board.arcs) {
    if (isCopperLayer(arc.layer)) copperSet.add(arc.layer);
  }
  const innerCopper = [...copperSet]
    .filter((l) => l !== "F.Cu" && l !== "B.Cu")
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const orderedCopper = ["B.Cu", ...innerCopper, "F.Cu"];

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" width="${widthPx}" height="${heightPx}">`,
  );
  out.push(`<rect x="${fmt(vbX)}" y="${fmt(vbY)}" width="${fmt(vbW)}" height="${fmt(vbH)}" fill="${palette.bg}" />`);

  // 1. Zones
  const zoneShapes: string[] = [];
  for (const zone of board.zones) {
    if (layerFilter && !isLayerVisible(layerFilter, zone.layer)) continue;
    zoneShapes.push(...renderZoneSvg(zone, palette));
  }
  for (const kz of board.keepoutZones ?? []) {
    if (kz.vertices.length < 3) continue;
    const pts = kz.vertices.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
    zoneShapes.push(
      `<polygon points="${pts}" fill="${palette.keepout}" fill-opacity="0.1" stroke="${palette.keepout}" stroke-width="0.1" stroke-dasharray="0.5 0.3" />`,
    );
  }
  if (!layerFilter || zoneShapes.length > 0) {
    out.push(`<g id="layer-zones">${zoneShapes.join("")}</g>`);
  }

  // 2. Copper layers (traces, arcs, pads)
  for (const layerName of orderedCopper) {
    if (!isLayerVisible(layerFilter, layerName)) continue;
    const color = copperColor(layerName, palette);
    const shapes: string[] = [];

    for (const seg of board.segments) {
      if (seg.layer !== layerName) continue;
      shapes.push(
        `<line x1="${fmt(seg.start[0])}" y1="${fmt(seg.start[1])}" x2="${fmt(seg.end[0])}" y2="${fmt(seg.end[1])}" stroke="${color}" stroke-width="${fmt(seg.width)}" stroke-linecap="round" />`,
      );
    }
    for (const arc of board.arcs) {
      if (arc.layer !== layerName) continue;
      shapes.push(
        `<path d="${arcToSvgPath(arc)}" fill="none" stroke="${color}" stroke-width="${fmt(arc.width)}" stroke-linecap="round" />`,
      );
    }
    for (const fp of board.footprints) {
      for (const pad of fp.pads) {
        const padLayers = padCopperLayers(pad, fp.layer, orderedCopper);
        if (!padLayers.includes(layerName)) continue;
        shapes.push(renderPadSvg(pad, fp, color, palette.holeFill));
      }
    }

    out.push(`<g id="${sanitizeLayerId(layerName)}">${shapes.join("")}</g>`);
  }

  // 3. Vias (and non-plated mounting holes)
  const viaShapes: string[] = [];
  for (const via of board.vias) {
    const outerR = Math.max(0.1, via.size * 0.5);
    const drillR = Math.max(0, via.drill * 0.5);
    viaShapes.push(
      `<circle cx="${fmt(via.at[0])}" cy="${fmt(via.at[1])}" r="${fmt(outerR)}" fill="${palette.viaCopper}" />`,
    );
    if (drillR > 0) {
      viaShapes.push(
        `<circle cx="${fmt(via.at[0])}" cy="${fmt(via.at[1])}" r="${fmt(drillR)}" fill="${palette.holeFill}" />`,
      );
    }
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.padType !== "np_thru_hole" || pad.drill <= 0) continue;
      viaShapes.push(
        `<circle cx="${fmt(pad.boardPos[0])}" cy="${fmt(pad.boardPos[1])}" r="${fmt(pad.drill * 0.5)}" fill="${palette.holeFill}" stroke="${palette.edgeCuts}" stroke-width="0.08" />`,
      );
    }
  }
  if (!layerFilter || isLayerVisible(layerFilter, "vias") || viaShapes.length > 0) {
    out.push(`<g id="layer-vias">${viaShapes.join("")}</g>`);
  }

  // 4. Edge.Cuts outline
  if (isLayerVisible(layerFilter, "Edge.Cuts")) {
    const edgeShapes: string[] = [];
    if (board.outline.length >= 3) {
      const pts = board.outline.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
      edgeShapes.push(
        `<polygon points="${pts}" fill="none" stroke="${palette.edgeCuts}" stroke-width="0.15" stroke-linejoin="round" />`,
      );
    } else if (board.outline.length === 2) {
      const p0 = board.outline[0]!;
      const p1 = board.outline[1]!;
      edgeShapes.push(
        `<line x1="${fmt(p0[0])}" y1="${fmt(p0[1])}" x2="${fmt(p1[0])}" y2="${fmt(p1[1])}" stroke="${palette.edgeCuts}" stroke-width="0.15" />`,
      );
    }
    for (const hole of board.outlineHoles ?? []) {
      if (hole.length < 3) continue;
      const pts = hole.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
      edgeShapes.push(
        `<polygon points="${pts}" fill="none" stroke="${palette.edgeCuts}" stroke-width="0.12" stroke-linejoin="round" />`,
      );
    }
    for (const gl of board.graphicLines ?? []) {
      if (gl.layer !== "Edge.Cuts") continue;
      edgeShapes.push(
        `<line x1="${fmt(gl.start[0])}" y1="${fmt(gl.start[1])}" x2="${fmt(gl.end[0])}" y2="${fmt(gl.end[1])}" stroke="${palette.edgeCuts}" stroke-width="${fmt(Math.max(0.1, gl.width))}" />`,
      );
    }
    for (const gp of board.graphicPolys ?? []) {
      if (gp.layer !== "Edge.Cuts" || gp.vertices.length < 2) continue;
      const pts = gp.vertices.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
      edgeShapes.push(
        gp.vertices.length >= 3
          ? `<polygon points="${pts}" fill="none" stroke="${palette.edgeCuts}" stroke-width="0.12" />`
          : `<polyline points="${pts}" fill="none" stroke="${palette.edgeCuts}" stroke-width="0.12" />`,
      );
    }
    out.push(`<g id="layer-Edge_Cuts">${edgeShapes.join("")}</g>`);
  }

  // 5. Silkscreen (refDes labels & silkscreen graphics)
  if (
    showSilkscreen &&
    (!layerFilter || isLayerVisible(layerFilter, "F.SilkS") || isLayerVisible(layerFilter, "B.SilkS"))
  ) {
    const silkShapes: string[] = [];
    for (const gl of board.graphicLines ?? []) {
      if (!isSilkscreenLayer(gl.layer) || !isLayerVisible(layerFilter, gl.layer)) continue;
      silkShapes.push(
        `<line x1="${fmt(gl.start[0])}" y1="${fmt(gl.start[1])}" x2="${fmt(gl.end[0])}" y2="${fmt(gl.end[1])}" stroke="${palette.silkscreen}" stroke-width="${fmt(Math.max(0.08, gl.width))}" stroke-linecap="round" />`,
      );
    }
    for (const gp of board.graphicPolys ?? []) {
      if (!isSilkscreenLayer(gp.layer) || !isLayerVisible(layerFilter, gp.layer) || gp.vertices.length < 2) continue;
      const pts = gp.vertices.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
      silkShapes.push(
        gp.vertices.length >= 3
          ? `<polygon points="${pts}" fill="${gp.filled ? palette.silkscreen : "none"}" stroke="${palette.silkscreen}" stroke-width="0.1" />`
          : `<polyline points="${pts}" fill="none" stroke="${palette.silkscreen}" stroke-width="0.1" />`,
      );
    }
    for (const gt of board.graphicTexts ?? []) {
      if (!isSilkscreenLayer(gt.layer) || !isLayerVisible(layerFilter, gt.layer)) continue;
      const fontSize = Math.max(0.6, gt.charHeightMm);
      const rot = gt.rotation ?? 0;
      const rotAttr = Math.abs(rot) > 1e-6 ? ` transform="rotate(${fmt(-rot)} ${fmt(gt.at[0])} ${fmt(gt.at[1])})"` : "";
      silkShapes.push(
        `<text x="${fmt(gt.at[0])}" y="${fmt(gt.at[1])}" fill="${palette.silkscreen}" font-family="monospace" font-size="${fmt(fontSize)}" text-anchor="middle" dominant-baseline="central"${rotAttr}>${escapeXml(gt.text)}</text>`,
      );
    }
    for (const fp of board.footprints) {
      if (!fp.refDes) continue;
      const fpSilkLayer = fp.layer === "B.Cu" ? "B.SilkS" : "F.SilkS";
      if (!isLayerVisible(layerFilter, fpSilkLayer)) continue;
      if (fp.fabPolygon && fp.fabPolygon.length >= 3) {
        const pts = fp.fabPolygon.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
        silkShapes.push(
          `<polygon points="${pts}" fill="none" stroke="${palette.silkscreen}" stroke-opacity="0.45" stroke-width="0.08" />`,
        );
      }
      const labelY = fp.courtyardBbox ? fp.courtyardBbox[1] - 0.5 : fp.at[1] - 1.2;
      silkShapes.push(
        `<text x="${fmt(fp.at[0])}" y="${fmt(labelY)}" fill="${palette.silkscreen}" font-family="monospace" font-size="1.1" text-anchor="middle" dominant-baseline="central">${escapeXml(fp.refDes)}</text>`,
      );
    }
    out.push(`<g id="layer-SilkS">${silkShapes.join("")}</g>`);
  }

  // 6. Courtyards
  if (showCourtyards) {
    const crtydShapes: string[] = [];
    for (const fp of board.footprints) {
      if (!fp.courtyardBbox) continue;
      const [cMinX, cMinY, cMaxX, cMaxY] = fp.courtyardBbox;
      crtydShapes.push(
        `<rect x="${fmt(cMinX)}" y="${fmt(cMinY)}" width="${fmt(Math.max(0.1, cMaxX - cMinX))}" height="${fmt(Math.max(0.1, cMaxY - cMinY))}" fill="none" stroke="${palette.courtyard}" stroke-width="0.08" stroke-dasharray="0.3 0.2" />`,
      );
    }
    out.push(`<g id="layer-CrtYd">${crtydShapes.join("")}</g>`);
  }

  out.push(`</svg>`);
  return out.join("");
}

function getSchematicSheets(sch: KiCadSchematic): PlotSheet[] {
  const raw = (sch as unknown as { sheets?: unknown }).sheets;
  return Array.isArray(raw) ? (raw as PlotSheet[]) : [];
}

function getSymbolBodyRect(sym: KiCadSymbolInstance, isPower: boolean): { x: number; y: number; w: number; h: number } {
  if (isPower) {
    return { x: sym.at[0] - 2.5, y: sym.at[1] - 2.5, w: 5, h: 5 };
  }
  if (sym.pins.length > 0) {
    let minX = sym.at[0];
    let maxX = sym.at[0];
    let minY = sym.at[1];
    let maxY = sym.at[1];
    for (const p of sym.pins) {
      if (p.sheetPos[0] < minX) minX = p.sheetPos[0];
      if (p.sheetPos[0] > maxX) maxX = p.sheetPos[0];
      if (p.sheetPos[1] < minY) minY = p.sheetPos[1];
      if (p.sheetPos[1] > maxY) maxY = p.sheetPos[1];
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const w = Math.max(5, spanX > 2 ? spanX - 2.54 : 6);
    const h = Math.max(5, spanY > 2 ? spanY - 2.54 : 6);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    return { x: cx - w * 0.5, y: cy - h * 0.5, w, h };
  }
  const isDip =
    sym.libId.toLowerCase().includes("timer") ||
    sym.libId.toLowerCase().includes("ne555") ||
    sym.libId.toLowerCase().includes("ic");
  const w = isDip ? 10 : 7;
  const h = isDip ? 12 : 6;
  return { x: sym.at[0] - w * 0.5, y: sym.at[1] - h * 0.5, w, h };
}

function computeSchematicBBox(sch: KiCadSchematic, sheets: PlotSheet[]): BBox {
  const bbox = createBBox();

  for (const w of sch.wires) {
    includePoint(bbox, w.start[0], w.start[1]);
    includePoint(bbox, w.end[0], w.end[1]);
  }
  for (const b of sch.buses ?? []) {
    includePoint(bbox, b.start[0], b.start[1]);
    includePoint(bbox, b.end[0], b.end[1]);
  }
  for (const be of sch.busEntries ?? []) {
    includePoint(bbox, be.at[0], be.at[1]);
    includePoint(bbox, be.at[0] + be.size[0], be.at[1] + be.size[1]);
  }
  for (const j of sch.junctions) {
    includePoint(bbox, j.at[0], j.at[1], 1);
  }
  for (const nc of sch.noConnects) {
    includePoint(bbox, nc.at[0], nc.at[1], 1);
  }
  for (const lbl of sch.labels) {
    const labelW = Math.max(4, lbl.name.length * 1.4);
    includePoint(bbox, lbl.at[0], lbl.at[1], 2);
    includePoint(bbox, lbl.at[0] + labelW, lbl.at[1], 2);
  }
  for (const sym of sch.symbols) {
    const isPower =
      sym.libId.startsWith("power:") ||
      sch.libSymbols[sym.libId]?.isPower === true ||
      sym.refDes.startsWith("#PWR") ||
      sym.refDes.startsWith("#FLG");
    const rect = getSymbolBodyRect(sym, isPower);
    includePoint(bbox, rect.x, rect.y, 2);
    includePoint(bbox, rect.x + rect.w, rect.y + rect.h, 2);
    for (const p of sym.pins) {
      includePoint(bbox, p.sheetPos[0], p.sheetPos[1], 1);
    }
  }
  for (const sh of sheets) {
    const shAt = sh.at ?? [0, 0];
    const shSize = sh.size ?? [25.4, 25.4];
    includePoint(bbox, shAt[0], shAt[1], 2);
    includePoint(bbox, shAt[0] + shSize[0], shAt[1] + shSize[1], 2);
    for (const p of sh.pins ?? []) {
      if (p.at) includePoint(bbox, p.at[0], p.at[1], 1);
    }
  }

  return bbox;
}

/**
 * Renders a parsed `KiCadSchematic` into a self-contained SVG string.
 */
export function plotKiCadSchematicSvg(sch: KiCadSchematic, options?: KiCadSvgPlotOptions): string {
  const palette = getTheme(options?.theme);
  const paddingMm = options?.paddingMm ?? 8;
  const sheets = getSchematicSheets(sch);

  const bbox = computeSchematicBBox(sch, sheets);
  const { vbX, vbY, vbW, vbH, widthPx, heightPx } = finalizeViewBox(bbox, [0, 0, 210, 148], paddingMm, options);

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(vbX)} ${fmt(vbY)} ${fmt(vbW)} ${fmt(vbH)}" width="${widthPx}" height="${heightPx}">`,
  );
  out.push(`<rect x="${fmt(vbX)}" y="${fmt(vbY)}" width="${fmt(vbW)}" height="${fmt(vbH)}" fill="${palette.bg}" />`);

  // 1. Hierarchical sheets
  if (sheets.length > 0) {
    const sheetShapes: string[] = [];
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[i]!;
      const [sx, sy] = sh.at ?? [0, 0];
      const [sw, shH] = sh.size ?? [25.4, 25.4];
      const sheetName = sh.sheetName ?? sh.name ?? `Sheet${i + 1}`;
      const sheetFile = sh.sheetFile ?? sh.file ?? "";
      sheetShapes.push(
        `<rect x="${fmt(sx)}" y="${fmt(sy)}" width="${fmt(sw)}" height="${fmt(shH)}" fill="${palette.schSheetFill}" fill-opacity="0.65" stroke="${palette.schSheetStroke}" stroke-width="0.25" />`,
      );
      sheetShapes.push(
        `<text x="${fmt(sx + 1)}" y="${fmt(sy - 1.2)}" fill="${palette.schRefText}" font-family="sans-serif" font-size="1.6">${escapeXml(sheetName)}</text>`,
      );
      if (sheetFile) {
        sheetShapes.push(
          `<text x="${fmt(sx + 1)}" y="${fmt(sy + shH + 2.2)}" fill="${palette.schValText}" font-family="sans-serif" font-size="1.3">${escapeXml(sheetFile)}</text>`,
        );
      }
      for (const pin of sh.pins ?? []) {
        if (!pin.at) continue;
        sheetShapes.push(`<circle cx="${fmt(pin.at[0])}" cy="${fmt(pin.at[1])}" r="0.55" fill="${palette.schPin}" />`);
        sheetShapes.push(
          `<text x="${fmt(pin.at[0] + 1.1)}" y="${fmt(pin.at[1])}" fill="${palette.schLabel}" font-family="sans-serif" font-size="1.2" dominant-baseline="central">${escapeXml(pin.name)}</text>`,
        );
      }
    }
    out.push(`<g id="layer-sheets">${sheetShapes.join("")}</g>`);
  }

  // 2. Buses & bus entries
  const busShapes: string[] = [];
  for (const b of sch.buses ?? []) {
    busShapes.push(
      `<line x1="${fmt(b.start[0])}" y1="${fmt(b.start[1])}" x2="${fmt(b.end[0])}" y2="${fmt(b.end[1])}" stroke="${palette.schBus}" stroke-width="0.55" stroke-linecap="round" />`,
    );
  }
  for (const be of sch.busEntries ?? []) {
    busShapes.push(
      `<line x1="${fmt(be.at[0])}" y1="${fmt(be.at[1])}" x2="${fmt(be.at[0] + be.size[0])}" y2="${fmt(be.at[1] + be.size[1])}" stroke="${palette.schBus}" stroke-width="0.3" stroke-linecap="round" />`,
    );
  }
  out.push(`<g id="layer-buses">${busShapes.join("")}</g>`);

  // 3. Wires
  const wireShapes: string[] = [];
  for (const w of sch.wires) {
    wireShapes.push(
      `<line x1="${fmt(w.start[0])}" y1="${fmt(w.start[1])}" x2="${fmt(w.end[0])}" y2="${fmt(w.end[1])}" stroke="${palette.schWire}" stroke-width="0.28" stroke-linecap="round" />`,
    );
  }
  out.push(`<g id="layer-wires">${wireShapes.join("")}</g>`);

  // 4. Symbols
  const symbolShapes: string[] = [];
  for (const sym of sch.symbols) {
    const isPower =
      sym.libId.startsWith("power:") ||
      sch.libSymbols[sym.libId]?.isPower === true ||
      sym.refDes.startsWith("#PWR") ||
      sym.refDes.startsWith("#FLG");
    const rect = getSymbolBodyRect(sym, isPower);
    const cx = rect.x + rect.w * 0.5;
    const cy = rect.y + rect.h * 0.5;

    if (isPower) {
      symbolShapes.push(
        `<circle cx="${fmt(sym.at[0])}" cy="${fmt(sym.at[1])}" r="0.8" fill="none" stroke="${palette.schSymStroke}" stroke-width="0.25" />`,
      );
      if (sym.value) {
        symbolShapes.push(
          `<text x="${fmt(sym.at[0])}" y="${fmt(sym.at[1] - 1.8)}" fill="${palette.schValText}" font-family="sans-serif" font-size="1.5" text-anchor="middle">${escapeXml(sym.value)}</text>`,
        );
      }
      continue;
    }

    // Pins (connect pin tip to body center/edge)
    for (const pin of sym.pins) {
      const [px, py] = pin.sheetPos;
      const clampedX = Math.max(rect.x, Math.min(rect.x + rect.w, px));
      const clampedY = Math.max(rect.y, Math.min(rect.y + rect.h, py));
      symbolShapes.push(
        `<line x1="${fmt(px)}" y1="${fmt(py)}" x2="${fmt(clampedX)}" y2="${fmt(clampedY)}" stroke="${palette.schPin}" stroke-width="0.24" />`,
      );
      symbolShapes.push(`<circle cx="${fmt(px)}" cy="${fmt(py)}" r="0.38" fill="${palette.schPin}" />`);
    }

    symbolShapes.push(
      `<rect x="${fmt(rect.x)}" y="${fmt(rect.y)}" width="${fmt(rect.w)}" height="${fmt(rect.h)}" fill="${palette.schSymFill}" stroke="${palette.schSymStroke}" stroke-width="0.3" />`,
    );

    if (sym.refDes) {
      symbolShapes.push(
        `<text x="${fmt(cx)}" y="${fmt(rect.y - 1.2)}" fill="${palette.schRefText}" font-family="sans-serif" font-size="1.7" font-weight="bold" text-anchor="middle">${escapeXml(sym.refDes)}</text>`,
      );
    }
    if (sym.value) {
      symbolShapes.push(
        `<text x="${fmt(cx)}" y="${fmt(cy)}" fill="${palette.schValText}" font-family="sans-serif" font-size="1.5" text-anchor="middle" dominant-baseline="central">${escapeXml(sym.value)}</text>`,
      );
    }
  }
  out.push(`<g id="layer-symbols">${symbolShapes.join("")}</g>`);

  // 5. Junctions
  const junctionShapes: string[] = [];
  for (const j of sch.junctions) {
    junctionShapes.push(`<circle cx="${fmt(j.at[0])}" cy="${fmt(j.at[1])}" r="0.55" fill="${palette.schJunction}" />`);
  }
  out.push(`<g id="layer-junctions">${junctionShapes.join("")}</g>`);

  // 6. No-connect markers
  const ncShapes: string[] = [];
  for (const nc of sch.noConnects) {
    const [x, y] = nc.at;
    const d = 0.65;
    ncShapes.push(
      `<path d="M ${fmt(x - d)} ${fmt(y - d)} L ${fmt(x + d)} ${fmt(y + d)} M ${fmt(x - d)} ${fmt(y + d)} L ${fmt(x + d)} ${fmt(y - d)}" fill="none" stroke="${palette.schNoConnect}" stroke-width="0.28" stroke-linecap="round" />`,
    );
  }
  out.push(`<g id="layer-no_connects">${ncShapes.join("")}</g>`);

  // 7. Labels (local, global, hierarchical)
  const labelShapes: string[] = [];
  for (const lbl of sch.labels) {
    const [lx, ly] = lbl.at;
    const textW = Math.max(4, lbl.name.length * 1.15 + 1.6);
    const halfH = 1.3;
    if (lbl.kind === "global_label") {
      const pts = `${fmt(lx)},${fmt(ly)} ${fmt(lx + 1.2)},${fmt(ly - halfH)} ${fmt(lx + 1.2 + textW)},${fmt(ly - halfH)} ${fmt(lx + 1.2 + textW)},${fmt(ly + halfH)} ${fmt(lx + 1.2)},${fmt(ly + halfH)}`;
      labelShapes.push(
        `<polygon points="${pts}" fill="${palette.bg}" stroke="${palette.schGlobalLabel}" stroke-width="0.22" />`,
      );
      labelShapes.push(
        `<text x="${fmt(lx + 1.8)}" y="${fmt(ly)}" fill="${palette.schGlobalLabel}" font-family="sans-serif" font-size="1.5" dominant-baseline="central">${escapeXml(lbl.name)}</text>`,
      );
    } else if (lbl.kind === "hierarchical_label") {
      const pts = `${fmt(lx)},${fmt(ly)} ${fmt(lx + 1.1)},${fmt(ly - halfH)} ${fmt(lx + 1.1 + textW)},${fmt(ly - halfH)} ${fmt(lx + 1.1 + textW)},${fmt(ly + halfH)} ${fmt(lx + 1.1)},${fmt(ly + halfH)}`;
      labelShapes.push(
        `<polygon points="${pts}" fill="${palette.bg}" stroke="${palette.schHierLabel}" stroke-width="0.22" stroke-dasharray="0.5 0.3" />`,
      );
      labelShapes.push(
        `<text x="${fmt(lx + 1.7)}" y="${fmt(ly)}" fill="${palette.schHierLabel}" font-family="sans-serif" font-size="1.5" dominant-baseline="central">${escapeXml(lbl.name)}</text>`,
      );
    } else {
      labelShapes.push(
        `<line x1="${fmt(lx)}" y1="${fmt(ly)}" x2="${fmt(lx + textW)}" y2="${fmt(ly)}" stroke="${palette.schLabel}" stroke-width="0.14" stroke-opacity="0.5" />`,
      );
      labelShapes.push(
        `<text x="${fmt(lx + 0.4)}" y="${fmt(ly - 0.6)}" fill="${palette.schLabel}" font-family="sans-serif" font-size="1.5">${escapeXml(lbl.name)}</text>`,
      );
    }
  }
  out.push(`<g id="layer-labels">${labelShapes.join("")}</g>`);

  out.push(`</svg>`);
  return out.join("");
}
