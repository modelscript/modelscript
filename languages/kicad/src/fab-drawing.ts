// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Automated Fabrication & Assembly Drawing Generator.
 *
 * Generates two 1200x820 engineering drawing SVGs from a `.kicad_pcb` board:
 *  - Sheet 1 (Fabrication Drawing): Board outline, outer dimensions, drill
 *    symbols & drill schedule table, layer stackup cross-section, IPC-6012
 *    fabrication notes, and engineering title block.
 *  - Sheet 2 (Assembly Drawing): Board outline, rotated component body/courtyard
 *    outlines, Pin-1 indicators, centered RefDes labels, SMD/THT & unique BOM
 *    summary table, assembly notes, and engineering title block.
 */

import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { KiCadBoard, KiCadFootprint, KiCadPad, KiCadStackupLayer } from "./types.js";

export interface FabDrawingOptions {
  title?: string | undefined;
  revision?: string | undefined;
  date?: string | undefined;
  ipcClass?: "Class 2" | "Class 3" | undefined;
  surfaceFinish?: string | undefined;
  solderMaskColor?: string | undefined;
  silkscreenColor?: string | undefined;
  minTrackSpaceMm?: number | undefined;
  units?: "mm" | "mil" | undefined;
}

export interface DrillTableEntry {
  symbol: string;
  diameterMm: number;
  plated: boolean;
  holeKind: "via" | "pad_pth" | "pad_npth" | "mounting";
  count: number;
  toleranceMm: string;
}

export interface FabDrawingResult {
  fabDrawingSvg: string;
  assemblyDrawingSvg: string;
  drillTable: DrillTableEntry[];
  boardWidthMm: number;
  boardHeightMm: number;
  layerCount: number;
  totalThicknessMm: number;
  totalHoles: number;
  componentCount: number;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  valid: boolean;
}

interface NormalizedStackupLayer {
  name: string;
  kind: "copper" | "dielectric" | "mask";
  material: string;
  thicknessMm: number;
  epsilonR?: number | undefined;
}

interface DrillHoleInstance {
  x: number;
  y: number;
  diameterMm: number;
  plated: boolean;
  holeKind: DrillTableEntry["holeKind"];
  symbol: string;
}

interface BoardTransform {
  minX: number;
  minY: number;
  originX: number;
  originY: number;
  drawW: number;
  drawH: number;
  scale: number;
  mapX: (x: number) => number;
  mapY: (y: number) => number;
}

interface BomSummaryRow {
  refs: string[];
  quantity: number;
  value: string;
  footprint: string;
  mountKind: "SMD" | "THT" | "MECH";
}

const SHEET_W = 1200;
const SHEET_H = 820;
const DRILL_SYMBOLS = ["+", "x", "o", "△", "□", "◇", "*", "#", "▽", "☆", "⊕", "⊗"] as const;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function round4(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.abs(n) < 1e-9 ? 0 : n;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function formatDimMm(n: number): string {
  if (!Number.isFinite(n)) return "0.00";
  const r = round4(n);
  if (Math.abs(r * 100 - Math.round(r * 100)) < 1e-5) {
    return r.toFixed(2);
  }
  return fmt(r);
}

function formatThickMm(n: number): string {
  if (!Number.isFinite(n)) return "0.000";
  const r = round4(n);
  if (Math.abs(r * 1000 - Math.round(r * 1000)) < 1e-5) {
    return r.toFixed(3);
  }
  return fmt(r);
}

function formatMil(mm: number): string {
  const mil = mm / 0.0254;
  return mm >= 1 ? mil.toFixed(1) : mil.toFixed(2);
}

function formatLinearDimension(mm: number, units: "mm" | "mil"): string {
  const mmStr = `${formatDimMm(mm)} mm`;
  if (units === "mil") {
    return `${formatMil(mm)} mil (${mmStr})`;
  }
  return mmStr;
}

function compareNatural(a: string, b: string): number {
  const aParts = a.split(/(\d+)/);
  const bParts = b.split(/(\d+)/);
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const ap = aParts[i] ?? "";
    const bp = bParts[i] ?? "";
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const diff = Number(ap) - Number(bp);
      if (diff !== 0) return diff;
      if (ap.length !== bp.length) return ap.length - bp.length;
    } else {
      const cmp = ap.localeCompare(bp, "en", { sensitivity: "base" });
      if (cmp !== 0) return cmp;
      return ap < bp ? -1 : 1;
    }
  }
  return 0;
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

function computeExactBoardBBox(board: KiCadBoard): { minX: number; minY: number; maxX: number; maxY: number } {
  const outlineBbox = createBBox();
  for (const [x, y] of board.outline) {
    includePoint(outlineBbox, x, y);
  }
  for (const gl of board.graphicLines ?? []) {
    if (gl.layer === "Edge.Cuts") {
      includePoint(outlineBbox, gl.start[0], gl.start[1]);
      includePoint(outlineBbox, gl.end[0], gl.end[1]);
    }
  }
  for (const gp of board.graphicPolys ?? []) {
    if (gp.layer === "Edge.Cuts") {
      for (const [x, y] of gp.vertices) includePoint(outlineBbox, x, y);
    }
  }
  if (!outlineBbox.valid) {
    for (const hole of board.outlineHoles ?? []) {
      for (const [x, y] of hole) includePoint(outlineBbox, x, y);
    }
  }

  if (outlineBbox.valid && outlineBbox.maxX - outlineBbox.minX > 1e-6 && outlineBbox.maxY - outlineBbox.minY > 1e-6) {
    return {
      minX: outlineBbox.minX,
      minY: outlineBbox.minY,
      maxX: outlineBbox.maxX,
      maxY: outlineBbox.maxY,
    };
  }

  // Fallback to footprints, pads, segments, arcs, vias, and zones
  const fallbackBbox = createBBox();
  for (const fp of board.footprints) {
    includePoint(fallbackBbox, fp.at[0], fp.at[1]);
    for (const pad of fp.pads) {
      const margin = Math.max(pad.size[0], pad.size[1]) * 0.5;
      includePoint(fallbackBbox, pad.boardPos[0], pad.boardPos[1], margin);
    }
    if (fp.courtyardBbox) {
      includePoint(fallbackBbox, fp.courtyardBbox[0], fp.courtyardBbox[1]);
      includePoint(fallbackBbox, fp.courtyardBbox[2], fp.courtyardBbox[3]);
    }
    for (const [x, y] of fp.fabPolygon ?? []) {
      includePoint(fallbackBbox, x, y);
    }
  }
  for (const seg of board.segments) {
    const hw = seg.width * 0.5;
    includePoint(fallbackBbox, seg.start[0], seg.start[1], hw);
    includePoint(fallbackBbox, seg.end[0], seg.end[1], hw);
  }
  for (const arc of board.arcs) {
    const hw = arc.width * 0.5;
    includePoint(fallbackBbox, arc.start[0], arc.start[1], hw);
    includePoint(fallbackBbox, arc.mid[0], arc.mid[1], hw);
    includePoint(fallbackBbox, arc.end[0], arc.end[1], hw);
  }
  for (const via of board.vias) {
    includePoint(fallbackBbox, via.at[0], via.at[1], via.size * 0.5);
  }
  for (const zone of board.zones) {
    for (const [x, y] of zone.vertices) includePoint(fallbackBbox, x, y);
  }

  if (
    fallbackBbox.valid &&
    fallbackBbox.maxX - fallbackBbox.minX > 1e-6 &&
    fallbackBbox.maxY - fallbackBbox.minY > 1e-6
  ) {
    return {
      minX: fallbackBbox.minX,
      minY: fallbackBbox.minY,
      maxX: fallbackBbox.maxX,
      maxY: fallbackBbox.maxY,
    };
  }

  return { minX: 0, minY: 0, maxX: 100, maxY: 80 };
}

function isCopperLayerName(name: string): boolean {
  return (
    name === "F.Cu" ||
    name === "B.Cu" ||
    /^In\d+\.Cu$/.test(name) ||
    name === "TopCopper" ||
    name === "BottomCopper" ||
    /^Inner\d+$/.test(name)
  );
}

function normalizeCopperName(name: string): string {
  if (name === "TopCopper") return "F.Cu";
  if (name === "BottomCopper") return "B.Cu";
  const inner = /^Inner(\d+)$/.exec(name);
  if (inner) return `In${inner[1]}.Cu`;
  return name;
}

function classifyStackupLayerKind(sl: KiCadStackupLayer): "copper" | "dielectric" | "mask" | "silk" {
  const t = sl.type.toLowerCase();
  const n = sl.name.toLowerCase();
  if (t === "copper" || t === "conductor" || isCopperLayerName(sl.name)) return "copper";
  if (t.includes("silk") || n.includes("silk")) return "silk";
  if (t.includes("mask") || n.endsWith(".mask")) return "mask";
  return "dielectric";
}

function orderCopperLayers(names: Iterable<string>, targetCount: number): string[] {
  const set = new Set<string>();
  for (const raw of names) {
    set.add(normalizeCopperName(raw));
  }
  if (targetCount >= 2) {
    set.add("F.Cu");
    set.add("B.Cu");
  }
  const inners = [...set]
    .filter((n) => n !== "F.Cu" && n !== "B.Cu")
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  while (inners.length + (set.has("B.Cu") ? 2 : 1) < targetCount) {
    const nextIdx = inners.length + 1;
    const candidate = `In${nextIdx}.Cu`;
    if (!set.has(candidate)) {
      set.add(candidate);
      inners.push(candidate);
    }
  }

  if (targetCount === 1 && !set.has("B.Cu")) {
    return ["F.Cu"];
  }
  return ["F.Cu", ...inners, "B.Cu"];
}

function buildFallbackStackup(copperOrder: readonly string[]): NormalizedStackupLayer[] {
  const layers: NormalizedStackupLayer[] = [];
  const cuCount = copperOrder.length;
  const cuThick = 0.035;

  if (cuCount <= 1) {
    layers.push({ name: copperOrder[0] ?? "F.Cu", kind: "copper", material: "Copper (1 oz)", thicknessMm: cuThick });
    layers.push({
      name: "dielectric 1",
      kind: "dielectric",
      material: "FR4 Core",
      thicknessMm: round4(1.6 - cuThick),
      epsilonR: 4.5,
    });
    return layers;
  }

  if (cuCount === 2) {
    layers.push({ name: "F.Cu", kind: "copper", material: "Copper (1 oz)", thicknessMm: cuThick });
    layers.push({ name: "dielectric 1", kind: "dielectric", material: "FR4 Core", thicknessMm: 1.53, epsilonR: 4.5 });
    layers.push({ name: "B.Cu", kind: "copper", material: "Copper (1 oz)", thicknessMm: cuThick });
    return layers;
  }

  // Multi-layer standard 1.6 mm FR4 stackup
  const dielectricCount = cuCount - 1;
  const remainingDielectric = Math.max(0.2 * dielectricCount, round4(1.6 - cuCount * cuThick));
  const outerPrepreg = cuCount === 4 ? 0.21 : Math.min(0.2, round4(remainingDielectric / dielectricCount));
  const innerCount = Math.max(1, dielectricCount - 2);
  const innerThick =
    dielectricCount > 2 ? round4((remainingDielectric - 2 * outerPrepreg) / innerCount) : remainingDielectric;

  for (let i = 0; i < cuCount; i++) {
    layers.push({
      name: copperOrder[i] ?? `In${i}.Cu`,
      kind: "copper",
      material: "Copper (1 oz)",
      thicknessMm: cuThick,
    });
    if (i < dielectricCount) {
      const isOuter = i === 0 || i === dielectricCount - 1;
      const thick = dielectricCount > 2 && isOuter ? outerPrepreg : innerThick;
      layers.push({
        name: `dielectric ${i + 1}`,
        kind: "dielectric",
        material: isOuter ? "FR4 Prepreg" : "FR4 Core",
        thicknessMm: thick,
        epsilonR: 4.5,
      });
    }
  }
  return layers;
}

function extractStackupInfo(board: KiCadBoard): {
  layerCount: number;
  totalThicknessMm: number;
  layers: NormalizedStackupLayer[];
} {
  const copperNames = new Set<string>();
  for (const sl of board.stackup) {
    if (classifyStackupLayerKind(sl) === "copper") {
      copperNames.add(normalizeCopperName(sl.name));
    }
  }
  for (const l of board.layers) {
    if (isCopperLayerName(l.name)) copperNames.add(normalizeCopperName(l.name));
  }
  for (const seg of board.segments) {
    if (isCopperLayerName(seg.layer)) copperNames.add(normalizeCopperName(seg.layer));
  }
  for (const arc of board.arcs) {
    if (isCopperLayerName(arc.layer)) copperNames.add(normalizeCopperName(arc.layer));
  }
  for (const zone of board.zones) {
    if (isCopperLayerName(zone.layer)) copperNames.add(normalizeCopperName(zone.layer));
  }
  for (const via of board.vias) {
    for (const l of via.layers) {
      if (isCopperLayerName(l)) copperNames.add(normalizeCopperName(l));
    }
  }

  const layerCount = copperNames.size > 0 ? copperNames.size : 2;
  const parsedLayers: NormalizedStackupLayer[] = [];

  for (const sl of board.stackup) {
    const kind = classifyStackupLayerKind(sl);
    if (kind === "silk") continue;
    if (kind === "mask" && (sl.thicknessMm === undefined || sl.thicknessMm <= 0)) continue;

    const thicknessMm =
      sl.thicknessMm !== undefined && Number.isFinite(sl.thicknessMm) && sl.thicknessMm > 0
        ? sl.thicknessMm
        : kind === "copper"
          ? 0.035
          : 0.2;

    const material = sl.material ?? (kind === "copper" ? "Copper" : kind === "mask" ? "Solder Mask" : "FR4");
    const entry: NormalizedStackupLayer = {
      name: sl.name,
      kind,
      material,
      thicknessMm,
    };
    if (sl.dielectricConstant !== undefined && Number.isFinite(sl.dielectricConstant)) {
      entry.epsilonR = sl.dielectricConstant;
    }
    parsedLayers.push(entry);
  }

  const hasCorePhysical = parsedLayers.some((l) => l.kind === "copper" || l.kind === "dielectric");
  const layers = hasCorePhysical ? parsedLayers : buildFallbackStackup(orderCopperLayers(copperNames, layerCount));
  const totalThicknessMm = round4(layers.reduce((sum, l) => sum + l.thicknessMm, 0));

  return { layerCount, totalThicknessMm, layers };
}

function isMountingFootprint(fp: KiCadFootprint): boolean {
  return /mounting/i.test(fp.libId) || /^m?h\d+$/i.test(fp.refDes.trim());
}

function effectivePadDrill(pad: KiCadPad): number {
  if (pad.drill > 0 && Number.isFinite(pad.drill)) return pad.drill;
  if (pad.drillSize) {
    const d = Math.max(pad.drillSize[0], pad.drillSize[1]);
    if (d > 0 && Number.isFinite(d)) return d;
  }
  return 0;
}

function extractDrillData(board: KiCadBoard): {
  drillTable: DrillTableEntry[];
  holes: DrillHoleInstance[];
  totalHoles: number;
} {
  const rawHoles: Omit<DrillHoleInstance, "symbol">[] = [];

  for (const via of board.vias) {
    if (via.drill > 0 && Number.isFinite(via.drill)) {
      rawHoles.push({
        x: via.at[0],
        y: via.at[1],
        diameterMm: round4(via.drill),
        plated: true,
        holeKind: "via",
      });
    }
  }

  for (const fp of board.footprints) {
    const mounting = isMountingFootprint(fp);
    for (const pad of fp.pads) {
      const drill = effectivePadDrill(pad);
      if (drill <= 0) continue;
      const plated = pad.padType !== "np_thru_hole";
      const holeKind: DrillTableEntry["holeKind"] = plated ? "pad_pth" : mounting ? "mounting" : "pad_npth";
      rawHoles.push({
        x: pad.boardPos[0],
        y: pad.boardPos[1],
        diameterMm: round4(drill),
        plated,
        holeKind,
      });
    }
  }

  const kindOrder: Record<DrillTableEntry["holeKind"], number> = {
    via: 0,
    pad_pth: 1,
    pad_npth: 2,
    mounting: 3,
  };

  interface GroupBucket {
    diameterMm: number;
    plated: boolean;
    holeKind: DrillTableEntry["holeKind"];
    indices: number[];
  }

  const buckets = new Map<string, GroupBucket>();
  for (let i = 0; i < rawHoles.length; i++) {
    const h = rawHoles[i]!;
    const key = `${h.diameterMm.toFixed(4)}|${h.plated ? "P" : "N"}|${h.holeKind}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        diameterMm: h.diameterMm,
        plated: h.plated,
        holeKind: h.holeKind,
        indices: [],
      };
      buckets.set(key, bucket);
    }
    bucket.indices.push(i);
  }

  const sortedBuckets = [...buckets.values()].sort((a, b) => {
    if (a.diameterMm !== b.diameterMm) return a.diameterMm - b.diameterMm;
    if (a.plated !== b.plated) return a.plated ? -1 : 1;
    return kindOrder[a.holeKind] - kindOrder[b.holeKind];
  });

  const holes: DrillHoleInstance[] = rawHoles.map((h) => ({ ...h, symbol: "+" }));
  const drillTable: DrillTableEntry[] = [];

  for (let idx = 0; idx < sortedBuckets.length; idx++) {
    const b = sortedBuckets[idx]!;
    const symbol = DRILL_SYMBOLS[idx] ?? `S${idx + 1}`;
    const toleranceMm = b.plated ? "+/-0.075" : "+/-0.050";
    drillTable.push({
      symbol,
      diameterMm: b.diameterMm,
      plated: b.plated,
      holeKind: b.holeKind,
      count: b.indices.length,
      toleranceMm,
    });
    for (const hIdx of b.indices) {
      const target = holes[hIdx];
      if (target) target.symbol = symbol;
    }
  }

  return { drillTable, holes, totalHoles: holes.length };
}

function createBoardTransform(
  bbox: { minX: number; minY: number; maxX: number; maxY: number },
  vpX: number,
  vpY: number,
  vpW: number,
  vpH: number,
): BoardTransform {
  const w = Math.max(1, bbox.maxX - bbox.minX);
  const h = Math.max(1, bbox.maxY - bbox.minY);
  const scale = Math.min(vpW / w, vpH / h);
  const drawW = w * scale;
  const drawH = h * scale;
  const originX = vpX + (vpW - drawW) * 0.5;
  const originY = vpY + (vpH - drawH) * 0.5;
  return {
    minX: bbox.minX,
    minY: bbox.minY,
    originX,
    originY,
    drawW,
    drawH,
    scale,
    mapX: (x: number) => originX + (x - bbox.minX) * scale,
    mapY: (y: number) => originY + (y - bbox.minY) * scale,
  };
}

function renderDrillGlyph(symbol: string, cx: number, cy: number, r: number, stroke: string): string {
  const x = fmt(cx);
  const y = fmt(cy);
  const sw = "1.3";
  let shape = "";

  switch (symbol) {
    case "+":
      shape =
        `<line x1="${fmt(cx - r)}" y1="${y}" x2="${fmt(cx + r)}" y2="${y}" stroke="${stroke}" stroke-width="${sw}" />` +
        `<line x1="${x}" y1="${fmt(cy - r)}" x2="${x}" y2="${fmt(cy + r)}" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    case "x": {
      const d = r * 0.78;
      shape =
        `<line x1="${fmt(cx - d)}" y1="${fmt(cy - d)}" x2="${fmt(cx + d)}" y2="${fmt(cy + d)}" stroke="${stroke}" stroke-width="${sw}" />` +
        `<line x1="${fmt(cx - d)}" y1="${fmt(cy + d)}" x2="${fmt(cx + d)}" y2="${fmt(cy - d)}" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    }
    case "o":
      shape =
        `<circle cx="${x}" cy="${y}" r="${fmt(r * 0.85)}" fill="none" stroke="${stroke}" stroke-width="${sw}" />` +
        `<circle cx="${x}" cy="${y}" r="1.2" fill="${stroke}" />`;
      break;
    case "△": {
      const topY = cy - r * 0.9;
      const botY = cy + r * 0.75;
      const dx = r * 0.88;
      shape = `<polygon points="${x},${fmt(topY)} ${fmt(cx + dx)},${fmt(botY)} ${fmt(cx - dx)},${fmt(botY)}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    }
    case "□": {
      const d = r * 0.8;
      shape = `<rect x="${fmt(cx - d)}" y="${fmt(cy - d)}" width="${fmt(d * 2)}" height="${fmt(d * 2)}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    }
    case "◇": {
      const d = r * 0.95;
      shape = `<polygon points="${x},${fmt(cy - d)} ${fmt(cx + d)},${y} ${x},${fmt(cy + d)} ${fmt(cx - d)},${y}" fill="none" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    }
    case "*": {
      const d = r * 0.72;
      shape =
        `<line x1="${fmt(cx - r)}" y1="${y}" x2="${fmt(cx + r)}" y2="${y}" stroke="${stroke}" stroke-width="${sw}" />` +
        `<line x1="${fmt(cx - d)}" y1="${fmt(cy - d)}" x2="${fmt(cx + d)}" y2="${fmt(cy + d)}" stroke="${stroke}" stroke-width="${sw}" />` +
        `<line x1="${fmt(cx - d)}" y1="${fmt(cy + d)}" x2="${fmt(cx + d)}" y2="${fmt(cy - d)}" stroke="${stroke}" stroke-width="${sw}" />`;
      break;
    }
    case "#": {
      const o = r * 0.38;
      const s = r * 0.88;
      shape =
        `<line x1="${fmt(cx - s)}" y1="${fmt(cy - o)}" x2="${fmt(cx + s)}" y2="${fmt(cy - o)}" stroke="${stroke}" stroke-width="1.05" />` +
        `<line x1="${fmt(cx - s)}" y1="${fmt(cy + o)}" x2="${fmt(cx + s)}" y2="${fmt(cy + o)}" stroke="${stroke}" stroke-width="1.05" />` +
        `<line x1="${fmt(cx - o)}" y1="${fmt(cy - s)}" x2="${fmt(cx - o)}" y2="${fmt(cy + s)}" stroke="${stroke}" stroke-width="1.05" />` +
        `<line x1="${fmt(cx + o)}" y1="${fmt(cy - s)}" x2="${fmt(cx + o)}" y2="${fmt(cy + s)}" stroke="${stroke}" stroke-width="1.05" />`;
      break;
    }
    default:
      shape =
        `<circle cx="${x}" cy="${y}" r="${fmt(r)}" fill="none" stroke="${stroke}" stroke-width="1.0" />` +
        `<text x="${x}" y="${y}" font-size="${fmt(Math.max(6, r * 1.4))}" fill="${stroke}" text-anchor="middle" dominant-baseline="central">${escapeXml(symbol)}</text>`;
      break;
  }

  return `<g data-drill-symbol="${escapeXml(symbol)}">${shape}</g>`;
}

function renderBoardOutlineSvg(
  board: KiCadBoard,
  xf: BoardTransform,
  fill: string,
  stroke: string,
  strokeWidth: number,
): string {
  const parts: string[] = [];
  if (board.outline.length >= 3) {
    const pts = board.outline.map(([x, y]) => `${fmt(xf.mapX(x))},${fmt(xf.mapY(y))}`).join(" ");
    parts.push(
      `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linejoin="round" />`,
    );
  } else {
    parts.push(
      `<rect x="${fmt(xf.originX)}" y="${fmt(xf.originY)}" width="${fmt(xf.drawW)}" height="${fmt(xf.drawH)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" />`,
    );
  }
  for (const hole of board.outlineHoles ?? []) {
    if (hole.length < 3) continue;
    const pts = hole.map(([x, y]) => `${fmt(xf.mapX(x))},${fmt(xf.mapY(y))}`).join(" ");
    parts.push(
      `<polygon points="${pts}" fill="#ffffff" stroke="${stroke}" stroke-width="1.2" stroke-linejoin="round" />`,
    );
  }
  return parts.join("");
}

function renderDrawingFrame(bodyContent: string): string {
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SHEET_W} ${SHEET_H}" width="${SHEET_W}" height="${SHEET_H}" font-family="'DejaVu Sans', 'Liberation Sans', Arial, sans-serif">`,
  );
  out.push(`<defs>`);
  out.push(
    `<pattern id="cu-hatch" width="6" height="6" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">` +
      `<rect width="6" height="6" fill="#d97706" />` +
      `<line x1="0" y1="0" x2="0" y2="6" stroke="#92400e" stroke-width="1.5" />` +
      `</pattern>`,
  );
  out.push(
    `<pattern id="fr4-hatch" width="8" height="8" patternTransform="rotate(-45)" patternUnits="userSpaceOnUse">` +
      `<rect width="8" height="8" fill="#d9f99d" />` +
      `<line x1="0" y1="0" x2="0" y2="8" stroke="#65a30d" stroke-width="1" stroke-opacity="0.55" />` +
      `</pattern>`,
  );
  out.push(
    `<marker id="dim-arrow-start" viewBox="0 0 10 10" refX="0" refY="5" markerWidth="6" markerHeight="6" orient="auto">` +
      `<path d="M 10 1 L 0 5 L 10 9 z" fill="#1e293b" />` +
      `</marker>`,
  );
  out.push(
    `<marker id="dim-arrow-end" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto">` +
      `<path d="M 0 1 L 10 5 L 0 9 z" fill="#1e293b" />` +
      `</marker>`,
  );
  out.push(`</defs>`);

  // Sheet paper & double engineering border
  out.push(`<rect x="0" y="0" width="${SHEET_W}" height="${SHEET_H}" fill="#ffffff" />`);
  out.push(
    `<rect x="10" y="10" width="${SHEET_W - 20}" height="${SHEET_H - 20}" fill="none" stroke="#0f172a" stroke-width="2" />`,
  );
  out.push(
    `<rect x="24" y="24" width="${SHEET_W - 48}" height="${SHEET_H - 48}" fill="none" stroke="#0f172a" stroke-width="1.2" />`,
  );

  // Zone coordinate ticks (1-6 horizontal, A-D vertical)
  const cols = 6;
  const rows = 4;
  const innerW = SHEET_W - 48;
  const innerH = SHEET_H - 48;
  for (let c = 0; c < cols; c++) {
    const xTick = 24 + ((c + 1) * innerW) / cols;
    const xLabel = 24 + ((c + 0.5) * innerW) / cols;
    if (c < cols - 1) {
      out.push(`<line x1="${fmt(xTick)}" y1="10" x2="${fmt(xTick)}" y2="24" stroke="#334155" stroke-width="0.9" />`);
      out.push(
        `<line x1="${fmt(xTick)}" y1="${SHEET_H - 24}" x2="${fmt(xTick)}" y2="${SHEET_H - 10}" stroke="#334155" stroke-width="0.9" />`,
      );
    }
    const label = String(c + 1);
    out.push(`<text x="${fmt(xLabel)}" y="19" font-size="9" fill="#334155" text-anchor="middle">${label}</text>`);
    out.push(
      `<text x="${fmt(xLabel)}" y="${SHEET_H - 13}" font-size="9" fill="#334155" text-anchor="middle">${label}</text>`,
    );
  }
  const rowLabels = ["A", "B", "C", "D"];
  for (let r = 0; r < rows; r++) {
    const yTick = 24 + ((r + 1) * innerH) / rows;
    const yLabel = 24 + ((r + 0.5) * innerH) / rows;
    if (r < rows - 1) {
      out.push(`<line x1="10" y1="${fmt(yTick)}" x2="24" y2="${fmt(yTick)}" stroke="#334155" stroke-width="0.9" />`);
      out.push(
        `<line x1="${SHEET_W - 24}" y1="${fmt(yTick)}" x2="${SHEET_W - 10}" y2="${fmt(yTick)}" stroke="#334155" stroke-width="0.9" />`,
      );
    }
    const lbl = rowLabels[r] ?? String(r + 1);
    out.push(
      `<text x="17" y="${fmt(yLabel)}" font-size="9" fill="#334155" text-anchor="middle" dominant-baseline="central">${lbl}</text>`,
    );
    out.push(
      `<text x="${SHEET_W - 17}" y="${fmt(yLabel)}" font-size="9" fill="#334155" text-anchor="middle" dominant-baseline="central">${lbl}</text>`,
    );
  }

  out.push(bodyContent);
  out.push(`</svg>`);
  return out.join("");
}

function renderTitleBlock(params: {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  sheetLabel: string;
  revision: string;
  date: string;
  units: "mm" | "mil";
  ipcClass: string;
  layerCount: number;
  totalThicknessMm: number;
  scale: number;
}): string {
  const { x, y, w, h, title, sheetLabel, revision, date, units, ipcClass, layerCount, totalThicknessMm, scale } =
    params;
  const out: string[] = [];
  out.push(`<g id="title-block">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#f8fafc" stroke="#0f172a" stroke-width="1.5" />`);

  // Horizontal dividers
  const r1 = y + 36;
  const r2 = y + 74;
  const r3 = y + 114;
  out.push(`<line x1="${x}" y1="${r1}" x2="${x + w}" y2="${r1}" stroke="#0f172a" stroke-width="1" />`);
  out.push(`<line x1="${x}" y1="${r2}" x2="${x + w}" y2="${r2}" stroke="#0f172a" stroke-width="1" />`);
  out.push(`<line x1="${x}" y1="${r3}" x2="${x + w}" y2="${r3}" stroke="#0f172a" stroke-width="1" />`);

  // Row 1: Title
  out.push(`<text x="${x + 8}" y="${y + 12}" font-size="8" font-weight="bold" fill="#475569">PROJECT / TITLE</text>`);
  out.push(
    `<text x="${x + 8}" y="${y + 29}" font-size="13" font-weight="bold" fill="#0f172a">${escapeXml(title)}</text>`,
  );

  // Row 2: Document / Sheet
  out.push(`<text x="${x + 8}" y="${r1 + 12}" font-size="8" font-weight="bold" fill="#475569">DOCUMENT TYPE</text>`);
  out.push(
    `<text x="${x + 8}" y="${r1 + 29}" font-size="11.5" font-weight="bold" fill="#0f172a">${escapeXml(sheetLabel)}</text>`,
  );

  // Row 3: Rev | Date | Units | Scale
  const c1 = x + 65;
  const c2 = x + 185;
  const c3 = x + 285;
  out.push(`<line x1="${c1}" y1="${r2}" x2="${c1}" y2="${r3}" stroke="#0f172a" stroke-width="0.9" />`);
  out.push(`<line x1="${c2}" y1="${r2}" x2="${c2}" y2="${r3}" stroke="#0f172a" stroke-width="0.9" />`);
  out.push(`<line x1="${c3}" y1="${r2}" x2="${c3}" y2="${r3}" stroke="#0f172a" stroke-width="0.9" />`);

  out.push(`<text x="${x + 8}" y="${r2 + 12}" font-size="8" font-weight="bold" fill="#475569">REV</text>`);
  out.push(
    `<text x="${x + 8}" y="${r2 + 30}" font-size="11" font-weight="bold" fill="#0f172a">${escapeXml(revision)}</text>`,
  );

  out.push(`<text x="${c1 + 8}" y="${r2 + 12}" font-size="8" font-weight="bold" fill="#475569">DATE</text>`);
  out.push(`<text x="${c1 + 8}" y="${r2 + 30}" font-size="10.5" fill="#0f172a">${escapeXml(date)}</text>`);

  out.push(`<text x="${c2 + 8}" y="${r2 + 12}" font-size="8" font-weight="bold" fill="#475569">UNITS</text>`);
  out.push(
    `<text x="${c2 + 8}" y="${r2 + 30}" font-size="10.5" font-weight="bold" fill="#0f172a">${units.toUpperCase()}</text>`,
  );

  out.push(`<text x="${c3 + 8}" y="${r2 + 12}" font-size="8" font-weight="bold" fill="#475569">VIEW SCALE</text>`);
  out.push(`<text x="${c3 + 8}" y="${r2 + 30}" font-size="10.5" fill="#0f172a">${scale.toFixed(2)}x</text>`);

  // Row 4: IPC Class | Layers | Thickness
  const d1 = x + 150;
  const d2 = x + 265;
  out.push(`<line x1="${d1}" y1="${r3}" x2="${d1}" y2="${y + h}" stroke="#0f172a" stroke-width="0.9" />`);
  out.push(`<line x1="${d2}" y1="${r3}" x2="${d2}" y2="${y + h}" stroke="#0f172a" stroke-width="0.9" />`);

  out.push(`<text x="${x + 8}" y="${r3 + 12}" font-size="8" font-weight="bold" fill="#475569">SPECIFICATION</text>`);
  out.push(`<text x="${x + 8}" y="${r3 + 29}" font-size="10" fill="#0f172a">IPC ${escapeXml(ipcClass)}</text>`);

  out.push(`<text x="${d1 + 8}" y="${r3 + 12}" font-size="8" font-weight="bold" fill="#475569">LAYERS</text>`);
  out.push(
    `<text x="${d1 + 8}" y="${r3 + 29}" font-size="10" font-weight="bold" fill="#0f172a">${layerCount}L Cu</text>`,
  );

  out.push(`<text x="${d2 + 8}" y="${r3 + 12}" font-size="8" font-weight="bold" fill="#475569">THICKNESS</text>`);
  out.push(
    `<text x="${d2 + 8}" y="${r3 + 29}" font-size="10" font-weight="bold" fill="#0f172a">${formatThickMm(totalThicknessMm)} mm</text>`,
  );

  out.push(`</g>`);
  return out.join("");
}

function renderFabDimensions(
  xf: BoardTransform,
  boardWidthMm: number,
  boardHeightMm: number,
  units: "mm" | "mil",
): string {
  const out: string[] = [];
  out.push(`<g id="board-dimensions">`);

  const left = xf.originX;
  const right = xf.originX + xf.drawW;
  const top = xf.originY;
  const bottom = xf.originY + xf.drawH;
  const dimStroke = "#1e293b";

  // Top horizontal dimension (Width)
  const topDimY = top - 24;
  out.push(
    `<line x1="${fmt(left)}" y1="${fmt(top - 4)}" x2="${fmt(left)}" y2="${fmt(topDimY - 6)}" stroke="${dimStroke}" stroke-width="0.9" />`,
  );
  out.push(
    `<line x1="${fmt(right)}" y1="${fmt(top - 4)}" x2="${fmt(right)}" y2="${fmt(topDimY - 6)}" stroke="${dimStroke}" stroke-width="0.9" />`,
  );
  out.push(
    `<line x1="${fmt(left)}" y1="${fmt(topDimY)}" x2="${fmt(right)}" y2="${fmt(topDimY)}" stroke="${dimStroke}" stroke-width="1.1" marker-start="url(#dim-arrow-start)" marker-end="url(#dim-arrow-end)" />`,
  );
  const wLabel = formatLinearDimension(boardWidthMm, units);
  out.push(
    `<rect x="${fmt((left + right) * 0.5 - 56)}" y="${fmt(topDimY - 14)}" width="112" height="14" fill="#ffffff" fill-opacity="0.9" />`,
  );
  out.push(
    `<text x="${fmt((left + right) * 0.5)}" y="${fmt(topDimY - 4)}" font-size="10.5" font-weight="bold" fill="#0f172a" text-anchor="middle">${escapeXml(wLabel)}</text>`,
  );

  // Bottom overall size callout + secondary dimension line
  const botDimY = bottom + 22;
  out.push(
    `<line x1="${fmt(left)}" y1="${fmt(bottom + 4)}" x2="${fmt(left)}" y2="${fmt(botDimY + 6)}" stroke="#64748b" stroke-width="0.8" stroke-dasharray="3 2" />`,
  );
  out.push(
    `<line x1="${fmt(right)}" y1="${fmt(bottom + 4)}" x2="${fmt(right)}" y2="${fmt(botDimY + 6)}" stroke="#64748b" stroke-width="0.8" stroke-dasharray="3 2" />`,
  );
  out.push(
    `<line x1="${fmt(left)}" y1="${fmt(botDimY)}" x2="${fmt(right)}" y2="${fmt(botDimY)}" stroke="#475569" stroke-width="0.9" marker-start="url(#dim-arrow-start)" marker-end="url(#dim-arrow-end)" />`,
  );
  const overallText = `${formatDimMm(boardWidthMm)} x ${formatDimMm(boardHeightMm)} mm (${formatMil(boardWidthMm)} x ${formatMil(boardHeightMm)} mil)`;
  out.push(
    `<text x="${fmt((left + right) * 0.5)}" y="${fmt(botDimY + 14)}" font-size="9.5" fill="#334155" text-anchor="middle">${escapeXml(overallText)}</text>`,
  );

  // Left vertical dimension (Height)
  const leftDimX = left - 26;
  out.push(
    `<line x1="${fmt(left - 4)}" y1="${fmt(top)}" x2="${fmt(leftDimX - 6)}" y2="${fmt(top)}" stroke="${dimStroke}" stroke-width="0.9" />`,
  );
  out.push(
    `<line x1="${fmt(left - 4)}" y1="${fmt(bottom)}" x2="${fmt(leftDimX - 6)}" y2="${fmt(bottom)}" stroke="${dimStroke}" stroke-width="0.9" />`,
  );
  out.push(
    `<line x1="${fmt(leftDimX)}" y1="${fmt(top)}" x2="${fmt(leftDimX)}" y2="${fmt(bottom)}" stroke="${dimStroke}" stroke-width="1.1" marker-start="url(#dim-arrow-start)" marker-end="url(#dim-arrow-end)" />`,
  );
  const hLabel = formatLinearDimension(boardHeightMm, units);
  const midY = (top + bottom) * 0.5;
  out.push(
    `<text x="${fmt(leftDimX - 8)}" y="${fmt(midY)}" font-size="10.5" font-weight="bold" fill="#0f172a" text-anchor="middle" transform="rotate(-90 ${fmt(leftDimX - 8)} ${fmt(midY)})">${escapeXml(hLabel)}</text>`,
  );

  // Right vertical dimension line
  const rightDimX = right + 22;
  out.push(
    `<line x1="${fmt(right + 4)}" y1="${fmt(top)}" x2="${fmt(rightDimX + 6)}" y2="${fmt(top)}" stroke="#64748b" stroke-width="0.8" stroke-dasharray="3 2" />`,
  );
  out.push(
    `<line x1="${fmt(right + 4)}" y1="${fmt(bottom)}" x2="${fmt(rightDimX + 6)}" y2="${fmt(bottom)}" stroke="#64748b" stroke-width="0.8" stroke-dasharray="3 2" />`,
  );
  out.push(
    `<line x1="${fmt(rightDimX)}" y1="${fmt(top)}" x2="${fmt(rightDimX)}" y2="${fmt(bottom)}" stroke="#475569" stroke-width="0.9" marker-start="url(#dim-arrow-start)" marker-end="url(#dim-arrow-end)" />`,
  );
  const hSecondary = `${formatDimMm(boardHeightMm)} mm`;
  out.push(
    `<text x="${fmt(rightDimX + 11)}" y="${fmt(midY)}" font-size="9.5" fill="#334155" text-anchor="middle" transform="rotate(90 ${fmt(rightDimX + 11)} ${fmt(midY)})">${escapeXml(hSecondary)}</text>`,
  );

  out.push(`</g>`);
  return out.join("");
}

function renderDrillScheduleTable(
  x: number,
  y: number,
  w: number,
  h: number,
  drillTable: readonly DrillTableEntry[],
  totalHoles: number,
): string {
  const out: string[] = [];
  out.push(`<g id="drill-schedule-table">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff" stroke="#0f172a" stroke-width="1.2" />`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="24" fill="#0f172a" />`);
  out.push(`<text x="${x + 10}" y="${y + 16}" font-size="11" font-weight="bold" fill="#ffffff">DRILL SCHEDULE</text>`);
  out.push(
    `<text x="${x + w - 10}" y="${y + 16}" font-size="9.5" fill="#cbd5e1" text-anchor="end">${drillTable.length} SIZES / ${totalHoles} HOLES</text>`,
  );

  const headerY = y + 24;
  const headerH = 22;
  out.push(
    `<rect x="${x}" y="${headerY}" width="${w}" height="${headerH}" fill="#e2e8f0" stroke="#94a3b8" stroke-width="0.8" />`,
  );

  const colSym = x + 6;
  const colDia = x + 62;
  const colPlated = x + 132;
  const colKind = x + 190;
  const colQty = x + 286;
  const colTol = x + 332;

  out.push(`<text x="${colSym}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">SYM</text>`);
  out.push(`<text x="${colDia}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">DIA (mm)</text>`);
  out.push(`<text x="${colPlated}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">TYPE</text>`);
  out.push(`<text x="${colKind}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">KIND</text>`);
  out.push(`<text x="${colQty}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">QTY</text>`);
  out.push(`<text x="${colTol}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">TOL (mm)</text>`);

  const footerH = 22;
  const bodyTop = headerY + headerH;
  const availH = Math.max(24, h - 24 - headerH - footerH);
  const maxVisibleRows = Math.max(1, Math.min(drillTable.length, Math.floor(availH / 16)));
  const rowH = drillTable.length > 0 ? Math.min(24, availH / maxVisibleRows) : 22;

  if (drillTable.length === 0) {
    out.push(
      `<text x="${x + w * 0.5}" y="${bodyTop + 26}" font-size="10" fill="#64748b" text-anchor="middle">No drilled holes present on board</text>`,
    );
  } else {
    for (let i = 0; i < maxVisibleRows; i++) {
      const entry = drillTable[i]!;
      const ry = bodyTop + i * rowH;
      const bg = i % 2 === 1 ? "#f8fafc" : "#ffffff";
      out.push(
        `<rect x="${x}" y="${fmt(ry)}" width="${w}" height="${fmt(rowH)}" fill="${bg}" stroke="#e2e8f0" stroke-width="0.6" />`,
      );
      const textY = ry + rowH * 0.5 + 3.5;

      out.push(renderDrillGlyph(entry.symbol, colSym + 12, ry + rowH * 0.5, 4.2, "#0f172a"));
      out.push(
        `<text x="${colSym + 28}" y="${fmt(textY)}" font-size="9.5" font-family="monospace" fill="#334155">${escapeXml(entry.symbol)}</text>`,
      );
      out.push(
        `<text x="${colDia}" y="${fmt(textY)}" font-size="9.5" font-weight="bold" fill="#0f172a">${formatDimMm(entry.diameterMm)}</text>`,
      );
      out.push(
        `<text x="${colPlated}" y="${fmt(textY)}" font-size="9" font-weight="bold" fill="${entry.plated ? "#0369a1" : "#b45309"}">${entry.plated ? "PTH" : "NPTH"}</text>`,
      );
      out.push(
        `<text x="${colKind}" y="${fmt(textY)}" font-size="9" fill="#334155">${escapeXml(entry.holeKind)}</text>`,
      );
      out.push(
        `<text x="${colQty}" y="${fmt(textY)}" font-size="9.5" font-weight="bold" fill="#0f172a">${entry.count}</text>`,
      );
      out.push(
        `<text x="${colTol}" y="${fmt(textY)}" font-size="9" fill="#334155">${escapeXml(entry.toleranceMm)}</text>`,
      );
    }
  }

  const footerY = y + h - footerH;
  out.push(
    `<rect x="${x}" y="${footerY}" width="${w}" height="${footerH}" fill="#f1f5f9" stroke="#94a3b8" stroke-width="0.8" />`,
  );
  out.push(
    `<text x="${x + 10}" y="${footerY + 15}" font-size="9.5" font-weight="bold" fill="#0f172a">TOTAL DRILLED HOLES: ${totalHoles}</text>`,
  );
  out.push(`</g>`);
  return out.join("");
}

function renderStackupDiagram(
  x: number,
  y: number,
  w: number,
  h: number,
  layers: readonly NormalizedStackupLayer[],
  layerCount: number,
  totalThicknessMm: number,
): string {
  const out: string[] = [];
  out.push(`<g id="layer-stackup-diagram">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff" stroke="#0f172a" stroke-width="1.2" />`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="24" fill="#0f172a" />`);
  out.push(
    `<text x="${x + 10}" y="${y + 16}" font-size="11" font-weight="bold" fill="#ffffff">LAYER STACKUP (${layerCount}L)</text>`,
  );
  out.push(
    `<text x="${x + w - 10}" y="${y + 16}" font-size="9.5" fill="#cbd5e1" text-anchor="end">TOTAL ${formatThickMm(totalThicknessMm)} mm</text>`,
  );

  const footerH = 22;
  const padTop = y + 34;
  const availH = Math.max(40, h - 34 - footerH - 8);
  const barX = x + 14;
  const barW = 148;
  const infoX = barX + barW + 14;

  // Compute proportional bar heights with minimum legible floor
  const minCopperH = 12;
  const minDielH = 18;
  const rawWeights = layers.map((l) =>
    l.kind === "copper" ? minCopperH : l.kind === "mask" ? 10 : Math.max(minDielH, l.thicknessMm * 32),
  );
  const sumW = rawWeights.reduce((a, b) => a + b, 0);
  const scaleH = sumW > 0 ? Math.min(1, availH / sumW) : 1;

  let curY = padTop;
  for (let i = 0; i < layers.length; i++) {
    const l = layers[i]!;
    const barH = Math.max(8, rawWeights[i]! * scaleH);
    const fill = l.kind === "copper" ? "url(#cu-hatch)" : l.kind === "mask" ? "#16a34a" : "url(#fr4-hatch)";
    const stroke = l.kind === "copper" ? "#92400e" : l.kind === "mask" ? "#14532d" : "#4d7c0f";

    out.push(
      `<rect x="${barX}" y="${fmt(curY)}" width="${barW}" height="${fmt(barH)}" fill="${fill}" stroke="${stroke}" stroke-width="0.9" />`,
    );

    const labelY = curY + barH * 0.5 + 3;
    const erPart = l.epsilonR !== undefined ? ` | Er ${fmt(l.epsilonR)}` : "";
    const infoText = `${l.name}: ${formatThickMm(l.thicknessMm)} mm (${l.material}${erPart})`;
    out.push(
      `<text x="${infoX}" y="${fmt(labelY)}" font-size="${barH < 12 ? "8" : "9"}" fill="#0f172a">${escapeXml(infoText)}</text>`,
    );
    curY += barH + 2;
  }

  const footerY = y + h - footerH;
  out.push(
    `<rect x="${x}" y="${footerY}" width="${w}" height="${footerH}" fill="#f1f5f9" stroke="#94a3b8" stroke-width="0.8" />`,
  );
  out.push(
    `<text x="${x + 10}" y="${footerY + 15}" font-size="9.5" font-weight="bold" fill="#0f172a">TOTAL BOARD THICKNESS: ${formatThickMm(totalThicknessMm)} mm (+/-10%)</text>`,
  );
  out.push(`</g>`);
  return out.join("");
}

function renderFabNotes(params: {
  x: number;
  y: number;
  w: number;
  h: number;
  ipcClass: "Class 2" | "Class 3";
  layerCount: number;
  totalThicknessMm: number;
  surfaceFinish: string;
  solderMaskColor: string;
  silkscreenColor: string;
  minTrackSpaceMm: number;
  boardWidthMm: number;
  boardHeightMm: number;
}): string {
  const {
    x,
    y,
    w,
    h,
    ipcClass,
    layerCount,
    totalThicknessMm,
    surfaceFinish,
    solderMaskColor,
    silkscreenColor,
    minTrackSpaceMm,
    boardWidthMm,
    boardHeightMm,
  } = params;

  const notes = [
    `1. FABRICATE AND INSPECT PER IPC-6012 ${ipcClass.toUpperCase()} (${ipcClass}).`,
    `2. BASE MATERIAL: FR4 TG150+, ${layerCount}-LAYER STACKUP, FINISHED THICKNESS ${formatThickMm(totalThicknessMm)} mm (+/-10%).`,
    `3. SURFACE FINISH: ${surfaceFinish}.`,
    `4. SOLDER MASK: ${solderMaskColor}; SILKSCREEN LEGEND: ${silkscreenColor}.`,
    `5. MINIMUM TRACE / SPACE: ${fmt(minTrackSpaceMm)} mm / ${fmt(minTrackSpaceMm)} mm (${formatMil(minTrackSpaceMm)} mil).`,
    `6. HOLE TOLERANCES: PLATED THROUGH (PTH) +/-0.075 mm; NON-PLATED (NPTH) +/-0.050 mm.`,
    `7. OUTLINE: ROUTE PER EDGE.CUTS TO ${formatDimMm(boardWidthMm)} x ${formatDimMm(boardHeightMm)} mm (+/-0.13 mm).`,
  ];

  const out: string[] = [];
  out.push(`<g id="fabrication-notes">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff" stroke="#0f172a" stroke-width="1.2" />`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="24" fill="#0f172a" />`);
  out.push(
    `<text x="${x + 10}" y="${y + 16}" font-size="11" font-weight="bold" fill="#ffffff">FABRICATION NOTES</text>`,
  );

  let ny = y + 46;
  const lineStep = Math.min(28, (h - 38) / notes.length);
  for (const note of notes) {
    out.push(`<text x="${x + 12}" y="${fmt(ny)}" font-size="9.5" fill="#1e293b">${escapeXml(note)}</text>`);
    ny += lineStep;
  }
  out.push(`</g>`);
  return out.join("");
}

function classifyMountKind(fp: KiCadFootprint): "SMD" | "THT" | "MECH" {
  const hasPth = fp.pads.some((p) => p.padType === "thru_hole");
  if (hasPth) return "THT";
  const hasSmd = fp.pads.some((p) => p.padType === "smd");
  if (hasSmd) return "SMD";
  if (fp.pads.some((p) => p.padType === "np_thru_hole")) return "MECH";
  return "SMD";
}

function extractFootprintBoxLocal(fp: KiCadFootprint): { minX: number; minY: number; w: number; h: number } {
  if (fp.bodySizeMm && fp.bodySizeMm[0] > 0.1 && fp.bodySizeMm[1] > 0.1) {
    return {
      minX: -fp.bodySizeMm[0] * 0.5,
      minY: -fp.bodySizeMm[1] * 0.5,
      w: fp.bodySizeMm[0],
      h: fp.bodySizeMm[1],
    };
  }
  if (fp.pads.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pad of fp.pads) {
      const hw = pad.size[0] * 0.5;
      const hh = pad.size[1] * 0.5;
      if (pad.at[0] - hw < minX) minX = pad.at[0] - hw;
      if (pad.at[0] + hw > maxX) maxX = pad.at[0] + hw;
      if (pad.at[1] - hh < minY) minY = pad.at[1] - hh;
      if (pad.at[1] + hh > maxY) maxY = pad.at[1] + hh;
    }
    const padMargin = 0.25;
    return {
      minX: minX - padMargin,
      minY: minY - padMargin,
      w: Math.max(0.8, maxX - minX + 2 * padMargin),
      h: Math.max(0.8, maxY - minY + 2 * padMargin),
    };
  }
  return { minX: -1.2, minY: -0.8, w: 2.4, h: 1.6 };
}

function findPinOnePad(fp: KiCadFootprint): KiCadPad | undefined {
  return fp.pads.find((p) => {
    const num = p.number.trim().toUpperCase();
    return num === "1" || num === "A1";
  });
}

function buildBomSummary(footprints: readonly KiCadFootprint[]): {
  rows: BomSummaryRow[];
  smdCount: number;
  thtCount: number;
  mechCount: number;
} {
  let smdCount = 0;
  let thtCount = 0;
  let mechCount = 0;

  const grouped = new Map<string, BomSummaryRow>();
  for (const fp of footprints) {
    const mountKind = classifyMountKind(fp);
    if (mountKind === "SMD") smdCount += 1;
    else if (mountKind === "THT") thtCount += 1;
    else mechCount += 1;

    const value = fp.value || fp.refDes;
    const footprint = fp.libId || "Generic";
    const key = `${value}\0${footprint}\0${mountKind}`;
    let row = grouped.get(key);
    if (!row) {
      row = {
        refs: [],
        quantity: 0,
        value,
        footprint,
        mountKind,
      };
      grouped.set(key, row);
    }
    row.refs.push(fp.refDes);
    row.quantity += 1;
  }

  const rows = [...grouped.values()];
  for (const row of rows) {
    row.refs.sort(compareNatural);
  }
  rows.sort((a, b) => compareNatural(a.refs[0] ?? "", b.refs[0] ?? ""));
  return { rows, smdCount, thtCount, mechCount };
}

function renderAssemblyFootprints(
  board: KiCadBoard,
  xf: BoardTransform,
  footprints: readonly KiCadFootprint[],
): string {
  const out: string[] = [];
  out.push(`<g id="assembly-footprints">`);

  for (const fp of footprints) {
    const cx = xf.mapX(fp.at[0]);
    const cy = xf.mapY(fp.at[1]);
    const rotAttr =
      Math.abs(fp.rotation) > 1e-6 ? ` transform="rotate(${fmt(-fp.rotation)} ${fmt(cx)} ${fmt(cy)})"` : "";
    const mountKind = classifyMountKind(fp);
    const isBottom = fp.layer === "B.Cu" || fp.layer === "BottomCopper";

    const fill = fp.dnp ? "#f1f5f9" : mountKind === "THT" ? "#dcfce7" : isBottom ? "#fef3c7" : "#e0f2fe";
    const stroke = fp.dnp ? "#64748b" : mountKind === "THT" ? "#15803d" : isBottom ? "#d97706" : "#0369a1";
    const dash = isBottom || fp.dnp ? ` stroke-dasharray="4 2"` : "";

    // Courtyard outline if present
    if (fp.courtyardBbox) {
      const [cMinX, cMinY, cMaxX, cMaxY] = fp.courtyardBbox;
      const rx = xf.mapX(cMinX);
      const ry = xf.mapY(cMinY);
      const rw = Math.max(4, (cMaxX - cMinX) * xf.scale);
      const rh = Math.max(4, (cMaxY - cMinY) * xf.scale);
      out.push(
        `<rect x="${fmt(rx)}" y="${fmt(ry)}" width="${fmt(rw)}" height="${fmt(rh)}" fill="none" stroke="#94a3b8" stroke-width="0.7" stroke-dasharray="2 2" />`,
      );
    }

    // Rotated footprint body box or fabPolygon
    const localBox = extractFootprintBoxLocal(fp);
    const bodyW = Math.max(8, localBox.w * xf.scale);
    const bodyH = Math.max(8, localBox.h * xf.scale);

    if (fp.fabPolygon && fp.fabPolygon.length >= 3) {
      const pts = fp.fabPolygon.map(([px, py]) => `${fmt(xf.mapX(px))},${fmt(xf.mapY(py))}`).join(" ");
      out.push(
        `<polygon points="${pts}" fill="${fill}" fill-opacity="0.72" stroke="${stroke}" stroke-width="1.2"${dash} />`,
      );
    } else {
      const bx = cx + localBox.minX * xf.scale;
      const by = cy + localBox.minY * xf.scale;
      out.push(
        `<rect x="${fmt(bx)}" y="${fmt(by)}" width="${fmt(bodyW)}" height="${fmt(bodyH)}" fill="${fill}" fill-opacity="0.72" stroke="${stroke}" stroke-width="1.2"${dash}${rotAttr} />`,
      );
    }

    // Subtle pads
    for (const pad of fp.pads) {
      const px = xf.mapX(pad.boardPos[0]);
      const py = xf.mapY(pad.boardPos[1]);
      const pw = Math.max(2, pad.size[0] * xf.scale);
      const ph = Math.max(2, pad.size[1] * xf.scale);
      const pRot = pad.hasExplicitRotation ? pad.rotation : pad.rotation || fp.rotation;
      const pRotAttr = Math.abs(pRot) > 1e-6 ? ` transform="rotate(${fmt(-pRot)} ${fmt(px)} ${fmt(py)})"` : "";
      if (pad.shape === "circle") {
        out.push(
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="${fmt(Math.max(pw, ph) * 0.5)}" fill="#cbd5e1" fill-opacity="0.65" stroke="#475569" stroke-width="0.6" />`,
        );
      } else {
        out.push(
          `<rect x="${fmt(px - pw * 0.5)}" y="${fmt(py - ph * 0.5)}" width="${fmt(pw)}" height="${fmt(ph)}" fill="#cbd5e1" fill-opacity="0.65" stroke="#475569" stroke-width="0.6"${pRotAttr} />`,
        );
      }
      if (pad.drill > 0) {
        out.push(
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="${fmt(Math.max(1.2, pad.drill * 0.5 * xf.scale))}" fill="#ffffff" stroke="#334155" stroke-width="0.6" />`,
        );
      }
    }

    // Pin-1 indicator circle on pad "1" / "A1"
    const pin1 = findPinOnePad(fp);
    if (pin1) {
      const p1x = xf.mapX(pin1.boardPos[0]);
      const p1y = xf.mapY(pin1.boardPos[1]);
      const indicatorR = Math.max(3, Math.min(5.5, Math.min(bodyW, bodyH) * 0.22));
      out.push(
        `<circle cx="${fmt(p1x)}" cy="${fmt(p1y)}" r="${fmt(indicatorR)}" fill="#dc2626" fill-opacity="0.85" stroke="#ffffff" stroke-width="0.9" data-pin1="${escapeXml(fp.refDes)}" />`,
      );
    }

    // Centered Reference Designator label
    const refText = fp.refDes.trim();
    if (refText) {
      const fontSize = Math.max(7.5, Math.min(12.5, Math.min(bodyW, bodyH) * 0.42));
      out.push(
        `<text x="${fmt(cx)}" y="${fmt(cy)}" font-size="${fmt(fontSize)}" font-weight="bold" fill="#0f172a" text-anchor="middle" dominant-baseline="central">${escapeXml(refText)}</text>`,
      );
    }
  }

  // Also show board-level NPTH holes not already drawn inside footprints (e.g. vias lightly for reference)
  for (const via of board.vias) {
    const vx = xf.mapX(via.at[0]);
    const vy = xf.mapY(via.at[1]);
    out.push(
      `<circle cx="${fmt(vx)}" cy="${fmt(vy)}" r="${fmt(Math.max(1.2, via.size * 0.5 * xf.scale))}" fill="none" stroke="#94a3b8" stroke-width="0.6" />`,
    );
  }

  out.push(`</g>`);
  return out.join("");
}

function renderBomTable(params: {
  x: number;
  y: number;
  w: number;
  h: number;
  rows: readonly BomSummaryRow[];
  componentCount: number;
  smdCount: number;
  thtCount: number;
  mechCount: number;
}): string {
  const { x, y, w, h, rows, componentCount, smdCount, thtCount, mechCount } = params;
  const out: string[] = [];
  out.push(`<g id="assembly-bom-table">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff" stroke="#0f172a" stroke-width="1.2" />`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="24" fill="#0f172a" />`);
  out.push(
    `<text x="${x + 10}" y="${y + 16}" font-size="11" font-weight="bold" fill="#ffffff">ASSEMBLY BOM SUMMARY</text>`,
  );
  out.push(
    `<text x="${x + w - 10}" y="${y + 16}" font-size="9.5" fill="#cbd5e1" text-anchor="end">${rows.length} UNIQUE / ${componentCount} TOTAL</text>`,
  );

  // SMD vs THT summary bar
  const summaryY = y + 24;
  const summaryH = 26;
  out.push(
    `<rect x="${x}" y="${summaryY}" width="${w}" height="${summaryH}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="0.8" />`,
  );
  const mechStr = mechCount > 0 ? `   |   MECH: ${mechCount}` : "";
  out.push(
    `<text x="${x + 10}" y="${summaryY + 17}" font-size="9.5" font-weight="bold" fill="#0f172a">SMD: ${smdCount}   |   THT: ${thtCount}${mechStr}   |   TOTAL COMPONENTS: ${componentCount}</text>`,
  );

  const headerY = summaryY + summaryH;
  const headerH = 22;
  out.push(
    `<rect x="${x}" y="${headerY}" width="${w}" height="${headerH}" fill="#e2e8f0" stroke="#94a3b8" stroke-width="0.8" />`,
  );

  const colRef = x + 6;
  const colQty = x + 102;
  const colVal = x + 134;
  const colFp = x + 236;
  const colType = x + 382;

  out.push(`<text x="${colRef}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">REFDES</text>`);
  out.push(`<text x="${colQty}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">QTY</text>`);
  out.push(`<text x="${colVal}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">VALUE</text>`);
  out.push(`<text x="${colFp}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">FOOTPRINT</text>`);
  out.push(`<text x="${colType}" y="${headerY + 15}" font-size="8.5" font-weight="bold" fill="#0f172a">MT</text>`);

  const bodyTop = headerY + headerH;
  const availH = Math.max(24, h - 24 - summaryH - headerH);
  const maxVisible = Math.max(1, Math.min(rows.length, Math.floor(availH / 16)));
  const rowH = rows.length > 0 ? Math.min(24, availH / maxVisible) : 22;

  if (rows.length === 0) {
    out.push(
      `<text x="${x + w * 0.5}" y="${bodyTop + 26}" font-size="10" fill="#64748b" text-anchor="middle">No components placed on board</text>`,
    );
  } else {
    for (let i = 0; i < maxVisible; i++) {
      const row = rows[i]!;
      const ry = bodyTop + i * rowH;
      const bg = i % 2 === 1 ? "#f8fafc" : "#ffffff";
      out.push(
        `<rect x="${x}" y="${fmt(ry)}" width="${w}" height="${fmt(rowH)}" fill="${bg}" stroke="#e2e8f0" stroke-width="0.6" />`,
      );
      const textY = ry + rowH * 0.5 + 3.5;

      const refsStr = row.refs.join(", ");
      const fpShort = row.footprint.includes(":") ? (row.footprint.split(":")[1] ?? row.footprint) : row.footprint;
      out.push(
        `<text x="${colRef}" y="${fmt(textY)}" font-size="8.5" font-weight="bold" fill="#0f172a">${escapeXml(refsStr)}</text>`,
      );
      out.push(`<text x="${colQty}" y="${fmt(textY)}" font-size="8.5" fill="#0f172a">${row.quantity}</text>`);
      out.push(`<text x="${colVal}" y="${fmt(textY)}" font-size="8.5" fill="#0f172a">${escapeXml(row.value)}</text>`);
      out.push(`<text x="${colFp}" y="${fmt(textY)}" font-size="8" fill="#334155">${escapeXml(fpShort)}</text>`);
      out.push(
        `<text x="${colType}" y="${fmt(textY)}" font-size="8" font-weight="bold" fill="#0369a1">${row.mountKind}</text>`,
      );
    }
  }

  out.push(`</g>`);
  return out.join("");
}

function renderAssemblyNotes(params: {
  x: number;
  y: number;
  w: number;
  h: number;
  ipcClass: "Class 2" | "Class 3";
  smdCount: number;
  thtCount: number;
  componentCount: number;
}): string {
  const { x, y, w, h, ipcClass, smdCount, thtCount, componentCount } = params;
  const notes = [
    `1. ASSEMBLE AND INSPECT PER IPC-A-610 ${ipcClass.toUpperCase()} (${ipcClass}).`,
    `2. VERIFY PIN-1 / POLARITY ORIENTATION (RED INDICATOR) PRIOR TO REFLOW.`,
    `3. TOTAL COMPONENTS: ${componentCount} (SMD: ${smdCount}, THT: ${thtCount}).`,
    `4. USE LEAD-FREE ROHS SOLDER PASTE (SAC305); CLEAN NO-CLEAN FLUX RESIDUE AS REQUIRED.`,
  ];

  const out: string[] = [];
  out.push(`<g id="assembly-notes">`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#ffffff" stroke="#0f172a" stroke-width="1.2" />`);
  out.push(`<rect x="${x}" y="${y}" width="${w}" height="24" fill="#0f172a" />`);
  out.push(`<text x="${x + 10}" y="${y + 16}" font-size="11" font-weight="bold" fill="#ffffff">ASSEMBLY NOTES</text>`);

  let ny = y + 46;
  const lineStep = Math.min(24, (h - 36) / notes.length);
  for (const note of notes) {
    out.push(`<text x="${x + 12}" y="${fmt(ny)}" font-size="9.5" fill="#1e293b">${escapeXml(note)}</text>`);
    ny += lineStep;
  }
  out.push(`</g>`);
  return out.join("");
}

/**
 * Generates Sheet 1 (Fabrication Drawing) and Sheet 2 (Assembly Drawing) 1200x820
 * engineering SVGs along with structured drill schedule and board summary metadata.
 */
export function generateKiCadFabDrawing(
  boardOrSource: KiCadBoard | string,
  options?: FabDrawingOptions,
): FabDrawingResult {
  const board = typeof boardOrSource === "string" ? parseKiCadBoard(boardOrSource) : boardOrSource;

  const title = options?.title ?? "PCB MANUFACTURING PACKAGE";
  const revision = options?.revision ?? "A";
  const date = options?.date ?? new Date().toISOString().slice(0, 10);
  const ipcClass = options?.ipcClass ?? "Class 2";
  const surfaceFinish = options?.surfaceFinish ?? "ENIG (Electroless Nickel Immersion Gold)";
  const solderMaskColor = options?.solderMaskColor ?? "Green LPI Solder Mask";
  const silkscreenColor = options?.silkscreenColor ?? "White Silkscreen";
  const minTrackSpaceMm = options?.minTrackSpaceMm ?? 0.15;
  const units = options?.units ?? "mm";

  const bbox = computeExactBoardBBox(board);
  const boardWidthMm = round4(bbox.maxX - bbox.minX);
  const boardHeightMm = round4(bbox.maxY - bbox.minY);

  const stackupInfo = extractStackupInfo(board);
  const { drillTable, holes, totalHoles } = extractDrillData(board);

  const footprints = board.footprints.filter((fp) => !fp.refDes.startsWith("#PWR") && !fp.refDes.startsWith("#FLG"));
  const componentCount = footprints.length;
  const bomSummary = buildBomSummary(footprints);

  // ── Sheet 1: Fabrication Drawing (1200x820) ──
  const fabXf = createBoardTransform(bbox, 118, 100, 540, 355);
  const fabBody: string[] = [];

  // Board viewport container
  fabBody.push(`<rect x="36" y="38" width="688" height="480" fill="#ffffff" stroke="#cbd5e1" stroke-width="1" />`);
  fabBody.push(
    `<text x="48" y="55" font-size="10.5" font-weight="bold" fill="#334155">BOARD DRILL &amp; OUTLINE VIEW (TOP)</text>`,
  );
  fabBody.push(`<g id="fab-board-view">`);
  fabBody.push(renderBoardOutlineSvg(board, fabXf, "#f8fafc", "#0f172a", 1.8));
  for (const h of holes) {
    const hx = fabXf.mapX(h.x);
    const hy = fabXf.mapY(h.y);
    const holeR = Math.max(2, h.diameterMm * 0.5 * fabXf.scale);
    fabBody.push(
      `<circle cx="${fmt(hx)}" cy="${fmt(hy)}" r="${fmt(holeR)}" fill="#ffffff" stroke="#94a3b8" stroke-width="0.7" />`,
    );
    fabBody.push(renderDrillGlyph(h.symbol, hx, hy, 4.5, h.plated ? "#0f172a" : "#b45309"));
  }
  fabBody.push(`</g>`);
  fabBody.push(renderFabDimensions(fabXf, boardWidthMm, boardHeightMm, units));

  // Fab Notes (lower-left)
  fabBody.push(
    renderFabNotes({
      x: 36,
      y: 530,
      w: 688,
      h: 254,
      ipcClass,
      layerCount: stackupInfo.layerCount,
      totalThicknessMm: stackupInfo.totalThicknessMm,
      surfaceFinish,
      solderMaskColor,
      silkscreenColor,
      minTrackSpaceMm,
      boardWidthMm,
      boardHeightMm,
    }),
  );

  // Drill Schedule (upper-right)
  fabBody.push(renderDrillScheduleTable(740, 38, 424, 288, drillTable, totalHoles));

  // Stackup Diagram (middle-right)
  fabBody.push(
    renderStackupDiagram(740, 338, 424, 276, stackupInfo.layers, stackupInfo.layerCount, stackupInfo.totalThicknessMm),
  );

  // Title Block (lower-right)
  fabBody.push(
    renderTitleBlock({
      x: 740,
      y: 626,
      w: 424,
      h: 158,
      title,
      sheetLabel: "Sheet 1 of 2 — Fabrication Drawing",
      revision,
      date,
      units,
      ipcClass,
      layerCount: stackupInfo.layerCount,
      totalThicknessMm: stackupInfo.totalThicknessMm,
      scale: fabXf.scale,
    }),
  );

  const fabDrawingSvg = renderDrawingFrame(fabBody.join(""));

  // ── Sheet 2: Assembly Drawing (1200x820) ──
  const assyXf = createBoardTransform(bbox, 76, 82, 608, 520);
  const assyBody: string[] = [];

  assyBody.push(`<rect x="36" y="38" width="688" height="598" fill="#ffffff" stroke="#cbd5e1" stroke-width="1" />`);
  assyBody.push(
    `<text x="48" y="55" font-size="10.5" font-weight="bold" fill="#334155">COMPONENT PLACEMENT &amp; POLARITY VIEW</text>`,
  );
  assyBody.push(`<text x="712" y="55" font-size="9" fill="#dc2626" text-anchor="end">● RED MARKER = PIN 1 / A1</text>`);
  assyBody.push(`<g id="assembly-board-view">`);
  assyBody.push(renderBoardOutlineSvg(board, assyXf, "#f8fafc", "#0f172a", 1.8));
  assyBody.push(renderAssemblyFootprints(board, assyXf, footprints));
  assyBody.push(`</g>`);

  // Assembly Notes (lower-left)
  assyBody.push(
    renderAssemblyNotes({
      x: 36,
      y: 648,
      w: 688,
      h: 136,
      ipcClass,
      smdCount: bomSummary.smdCount,
      thtCount: bomSummary.thtCount,
      componentCount,
    }),
  );

  // BOM Summary Table (upper/middle-right)
  assyBody.push(
    renderBomTable({
      x: 740,
      y: 38,
      w: 424,
      h: 576,
      rows: bomSummary.rows,
      componentCount,
      smdCount: bomSummary.smdCount,
      thtCount: bomSummary.thtCount,
      mechCount: bomSummary.mechCount,
    }),
  );

  // Title Block (lower-right)
  assyBody.push(
    renderTitleBlock({
      x: 740,
      y: 626,
      w: 424,
      h: 158,
      title,
      sheetLabel: "Sheet 2 of 2 — Assembly Drawing",
      revision,
      date,
      units,
      ipcClass,
      layerCount: stackupInfo.layerCount,
      totalThicknessMm: stackupInfo.totalThicknessMm,
      scale: assyXf.scale,
    }),
  );

  const assemblyDrawingSvg = renderDrawingFrame(assyBody.join(""));

  return {
    fabDrawingSvg,
    assemblyDrawingSvg,
    drillTable,
    boardWidthMm,
    boardHeightMm,
    layerCount: stackupInfo.layerCount,
    totalThicknessMm: stackupInfo.totalThicknessMm,
    totalHoles,
    componentCount,
  };
}
