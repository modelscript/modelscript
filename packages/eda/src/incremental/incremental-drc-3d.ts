// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  GdsiiErrorCode,
  computeBBox,
  expandPathToPolygon,
  polygonArea,
  type GdsiiBBox,
  type GdsiiDiagnostic,
  type GdsiiLayerDrcRule,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import type { RoutingResult } from "../pnr/cts-route.js";
import { getPlacedPinPosition, type PlacementResult } from "../pnr/floorplan-place.js";
import { CLEANROOM_DRC_RULES, CLEANROOM_STDCELLS, type StdCellMacro } from "../pnr/stdcells.js";
import { fnv1a32 } from "../utils/hash.js";
import { Hasher64 } from "./hash.js";

/**
 * Exact SkyWater SKY130A DRC layer rules mapped onto canonical ModelScript routing layers
 * (`5=met1, 6=via1, 7=met2, 8=via2, 9=met3, 10=via3, 11=met4`), in database units (`1 DB = 1 nm`).
 */
export const SKY130A_CANONICAL_DRC_RULES: GdsiiLayerDrcRule[] = [
  { layer: 5, name: "met1", minWidth: 140, minSpacing: 140, minArea: 83_000 }, // m1.1, m1.2, m1.6 (0.083 um^2)
  { layer: 6, name: "via", minWidth: 150, minSpacing: 170 }, // via.1a_a, via.2
  { layer: 7, name: "met2", minWidth: 140, minSpacing: 140, minArea: 67_600 }, // m2.1, m2.2, m2.6 (0.0676 um^2)
  { layer: 8, name: "via2", minWidth: 200, minSpacing: 200 }, // via2.1a, via2.2
  { layer: 9, name: "met3", minWidth: 300, minSpacing: 300, minArea: 240_000 }, // m3.1, m3.2, m3.6 (0.240 um^2)
  { layer: 10, name: "via3", minWidth: 200, minSpacing: 200 }, // via3.1, via3.2
  { layer: 11, name: "met4", minWidth: 300, minSpacing: 300, minArea: 240_000 }, // m4.1, m4.2, m4.4a (0.240 um^2)
];

/**
 * Native SkyWater SKY130A GDSII layer rules (`67=mcon, 68=met1, 69=met2, 70=met3, 71=met4`),
 * matching KLayout `sky130A_mr.drc` and Magic SKY130 techfile rules (`1 DB = 1 nm`).
 */
export const SKY130A_DRC_RULES: GdsiiLayerDrcRule[] = [
  { layer: 67, name: "mcon", minWidth: 170, minSpacing: 190 }, // ct.1_a, ct.2
  { layer: 68, name: "met1", minWidth: 140, minSpacing: 140, minArea: 83_000 },
  { layer: 69, name: "met2", minWidth: 140, minSpacing: 140, minArea: 67_600 },
  { layer: 70, name: "met3", minWidth: 300, minSpacing: 300, minArea: 240_000 },
  { layer: 71, name: "met4", minWidth: 300, minSpacing: 300, minArea: 240_000 },
];

export interface TileIncrementalDrcOptions {
  cellMacros?: Partial<Record<string, StdCellMacro>> | undefined;
  fillerName?: string | undefined;
  ioPadName?: string | undefined;
  drcRules?: GdsiiLayerDrcRule[] | undefined;
  forceCold?: boolean | undefined;
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  padlessMacro?: boolean | undefined;
  /** Enables strict cross-hierarchy cell-interior met1 short, via enclosure, and overlap checks. */
  strict3d?: boolean | undefined;
}

export interface TileIncrementalDrcResult {
  diagnostics: GdsiiDiagnostic[];
  dirtyTileCount: number;
  totalTiles: number;
  mode: "cold" | "tile-eco";
}

interface DrcShapeItem {
  bbox: GdsiiBBox;
  width: number;
  net: string;
  isCellInterior: boolean;
  cellInstanceId: number;
}

interface CachedDiagnosticEntry {
  diag: GdsiiDiagnostic;
  bboxKey: string;
}

interface MacroInteriorShape {
  canonLayer: number;
  bbox: GdsiiBBox;
  width: number;
  isPowerRail: boolean;
}

function mapSky130ToCanonicalLayer(layer: number, datatype: number): number | null {
  if (layer >= 5 && layer <= 11) {
    return datatype === 0 || datatype === 20 ? layer : null;
  }
  if (layer === 68) return datatype === 20 || datatype === 0 ? 5 : datatype === 44 ? 6 : null;
  if (layer === 69) return datatype === 20 || datatype === 0 ? 7 : datatype === 44 ? 8 : null;
  if (layer === 70) return datatype === 20 || datatype === 0 ? 9 : datatype === 44 ? 10 : null;
  if (layer === 71) return datatype === 20 || datatype === 0 ? 11 : null;
  return null;
}

function structureHasNativeSky130Layers(struct: GdsiiStructure): boolean {
  for (let i = 0; i < struct.elements.length; i++) {
    const el = struct.elements[i]!;
    if (el.kind === "boundary" || el.kind === "path") {
      if (el.layer >= 64 && el.layer <= 72) return true;
    }
  }
  return false;
}

function bboxDistance(a: GdsiiBBox, b: GdsiiBBox): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function formatBoxKey(b: GdsiiBBox): string {
  return `${b.minX},${b.minY},${b.maxX},${b.maxY}`;
}

function canonicalPairBoxKey(a: GdsiiBBox, b: GdsiiBBox): string {
  const cmp = a.minX - b.minX || a.minY - b.minY || a.maxX - b.maxX || a.maxY - b.maxY;
  return cmp <= 0 ? `${formatBoxKey(a)}|${formatBoxKey(b)}` : `${formatBoxKey(b)}|${formatBoxKey(a)}`;
}

function hashDrcRules(rules: readonly GdsiiLayerDrcRule[], strict3d: boolean): string {
  const sorted = [...rules].sort((a, b) => a.layer - b.layer);
  const h = new Hasher64()
    .mixString("drc-rules")
    .mixUint32(sorted.length)
    .mixUint32(strict3d ? 1 : 0);
  for (const r of sorted) {
    h.mixUint32(r.layer)
      .mixNumber(r.minWidth)
      .mixNumber(r.minSpacing)
      .mixNumber(r.minArea ?? -1);
  }
  return h.digestHex();
}

const drcStructHashCache = new WeakMap<GdsiiStructure, string>();
const macroInteriorCache = new WeakMap<GdsiiStructure, MacroInteriorShape[]>();

function hashStructureGeometry(struct: GdsiiStructure): string {
  const cached = drcStructHashCache.get(struct);
  if (cached !== undefined) return cached;
  const h = new Hasher64().mixString(struct.name).mixUint32(struct.elements.length);
  for (const el of struct.elements) {
    h.mixString(el.kind);
    if (el.kind === "boundary") {
      h.mixUint32(el.layer).mixUint32(el.datatype).mixUint32(el.xy.length);
      for (const p of el.xy) h.mixNumber(p.x).mixNumber(p.y);
    } else if (el.kind === "path") {
      h.mixUint32(el.layer)
        .mixUint32(el.datatype)
        .mixNumber(el.width ?? 0)
        .mixUint32(el.pathtype ?? 0)
        .mixUint32(el.xy.length);
      for (const p of el.xy) h.mixNumber(p.x).mixNumber(p.y);
    }
  }
  const digest = h.digestHex();
  drcStructHashCache.set(struct, digest);
  return digest;
}

function getMacroInteriorShapes(
  struct: GdsiiStructure,
  macroWidthDb: number,
  macroHeightDb: number,
): MacroInteriorShape[] {
  const cached = macroInteriorCache.get(struct);
  if (cached !== undefined) return cached;
  const out: MacroInteriorShape[] = [];
  for (const el of struct.elements) {
    if (el.kind !== "boundary" && el.kind !== "path") continue;
    const canonLayer = mapSky130ToCanonicalLayer(el.layer, el.datatype);
    if (canonLayer === null || (canonLayer !== 5 && canonLayer !== 7 && canonLayer !== 9 && canonLayer !== 11))
      continue;
    let bbox: GdsiiBBox | null = null;
    let width = 0;
    if (el.kind === "boundary") {
      if (polygonArea(el.xy) <= 1e-12) continue;
      bbox = computeBBox(el.xy);
      if (!bbox) continue;
      width = Math.min(bbox.width, bbox.height);
    } else {
      const w = el.width ?? 0;
      if (w <= 0 || el.xy.length < 2) continue;
      const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
      bbox = computeBBox(ribbon);
      if (!bbox) continue;
      width = w;
    }
    const isPowerRail =
      canonLayer === 5 &&
      (bbox.minY <= 260 || bbox.maxY >= macroHeightDb - 260) &&
      bbox.width >= Math.max(400, macroWidthDb * 0.45);
    out.push({ canonLayer, bbox, width, isPowerRail });
  }
  macroInteriorCache.set(struct, out);
  return out;
}

/**
 * Exact area of the union of axis-aligned bounding boxes (in DB^2) via coordinate-compressed
 * vertical strip sweep, avoiding false-positive min-area reports on touching L-bend/via shapes.
 */
function computeRectilinearUnionAreaDb2(boxes: readonly GdsiiBBox[]): number {
  if (boxes.length === 0) return 0;
  if (boxes.length === 1) {
    const b = boxes[0]!;
    return b.width * b.height;
  }
  const xs: number[] = [];
  for (let i = 0; i < boxes.length; i++) {
    xs.push(boxes[i]!.minX, boxes[i]!.maxX);
  }
  xs.sort((a, b) => a - b);
  let totalArea = 0;
  const activeY: Array<[number, number]> = [];
  for (let i = 1; i < xs.length; i++) {
    const x0 = xs[i - 1]!;
    const x1 = xs[i]!;
    const dx = x1 - x0;
    if (dx <= 1e-9) continue;
    activeY.length = 0;
    for (let k = 0; k < boxes.length; k++) {
      const b = boxes[k]!;
      if (b.minX <= x0 + 1e-9 && b.maxX >= x1 - 1e-9) {
        activeY.push([b.minY, b.maxY]);
      }
    }
    if (activeY.length === 0) continue;
    activeY.sort((a, b) => a[0] - b[0]);
    let coveredY = 0;
    let curLo = activeY[0]![0];
    let curHi = activeY[0]![1];
    for (let k = 1; k < activeY.length; k++) {
      const seg = activeY[k]!;
      if (seg[0] <= curHi) {
        if (seg[1] > curHi) curHi = seg[1];
      } else {
        coveredY += curHi - curLo;
        curLo = seg[0];
        curHi = seg[1];
      }
    }
    coveredY += curHi - curLo;
    totalArea += dx * coveredY;
  }
  return totalArea;
}

function checkMinAreaForLayer(
  structName: string,
  layer: number,
  shapes: DrcShapeItem[],
  minArea: number,
  out: CachedDiagnosticEntry[],
): void {
  if (shapes.length === 0 || minArea <= 0) return;
  const sorted = [...shapes].sort((a, b) => a.bbox.minX - b.bbox.minX || a.bbox.minY - b.bbox.minY);
  const n = sorted.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const unite = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < n; i++) {
    const si = sorted[i]!;
    const bi = si.bbox;
    for (let j = i + 1; j < n; j++) {
      const sj = sorted[j]!;
      const bj = sj.bbox;
      if (bj.minX > bi.maxX + 1e-9) break;
      if (bi.minY > bj.maxY + 1e-9 || bj.minY > bi.maxY + 1e-9) continue;
      // Touching or overlapping shapes on the same layer form one connected metal polygon
      unite(i, j);
    }
  }

  const groups = new Map<
    number,
    { boxes: GdsiiBBox[]; hasTopShape: boolean; minX: number; minY: number; maxX: number; maxY: number }
  >();
  for (let i = 0; i < n; i++) {
    const s = sorted[i]!;
    const r = find(i);
    let g = groups.get(r);
    if (!g) {
      g = {
        boxes: [],
        hasTopShape: false,
        minX: s.bbox.minX,
        minY: s.bbox.minY,
        maxX: s.bbox.maxX,
        maxY: s.bbox.maxY,
      };
      groups.set(r, g);
    }
    g.boxes.push(s.bbox);
    if (!s.isCellInterior) g.hasTopShape = true;
    if (s.bbox.minX < g.minX) g.minX = s.bbox.minX;
    if (s.bbox.minY < g.minY) g.minY = s.bbox.minY;
    if (s.bbox.maxX > g.maxX) g.maxX = s.bbox.maxX;
    if (s.bbox.maxY > g.maxY) g.maxY = s.bbox.maxY;
  }

  for (const g of groups.values()) {
    // Only check components containing top-level shapes (avoid false positives on foundry stdcell internals)
    if (!g.hasTopShape) continue;
    let sumRectArea = 0;
    for (let i = 0; i < g.boxes.length; i++) {
      sumRectArea += g.boxes[i]!.width * g.boxes[i]!.height;
    }
    if (sumRectArea + 1e-9 >= minArea && g.boxes.length === 1) continue;
    const area = g.boxes.length === 1 ? sumRectArea : computeRectilinearUnionAreaDb2(g.boxes);
    if (area > 0 && area + 1e-9 < minArea) {
      const areaUm2 = area * 1e-6;
      const reqUm2 = minArea * 1e-6;
      const msg = `Metal polygon on layer ${layer} in '${structName}' has area ${areaUm2.toFixed(4)} um^2 below minimum ${reqUm2.toFixed(4)} um^2.`;
      out.push({
        diag: {
          code: 5007,
          id: "GDS5007",
          rule: "drc-min-area",
          severity: "error",
          message: msg,
          structureName: structName,
          layer,
        },
        bboxKey: `${g.minX},${g.minY},${g.maxX},${g.maxY}`,
      });
    }
  }
}

function runSweepLineDrcForShapes(
  structName: string,
  layer: number,
  shapes: DrcShapeItem[],
  rule: GdsiiLayerDrcRule,
  out: CachedDiagnosticEntry[],
  mutateShapes = false,
  strictOverlapShorts = false,
): void {
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i]!;
    if (s.width + 1e-9 < rule.minWidth) {
      out.push({
        diag: {
          code: GdsiiErrorCode.DRC_MIN_WIDTH.code,
          id: GdsiiErrorCode.DRC_MIN_WIDTH.id,
          rule: GdsiiErrorCode.DRC_MIN_WIDTH.rule,
          severity: GdsiiErrorCode.DRC_MIN_WIDTH.severity,
          message: GdsiiErrorCode.DRC_MIN_WIDTH.message(structName, layer, s.width, rule.minWidth),
          structureName: structName,
          layer,
        },
        bboxKey: formatBoxKey(s.bbox),
      });
    }
  }

  if (shapes.length < 2) return;
  const minSpacing = rule.minSpacing;
  const cmpShape = (a: DrcShapeItem, b: DrcShapeItem) => a.bbox.minX - b.bbox.minX || a.bbox.minY - b.bbox.minY;
  const sorted = mutateShapes ? shapes.sort(cmpShape) : [...shapes].sort(cmpShape);

  const pushSpacing = (si: DrcShapeItem, sj: DrcShapeItem, dist: number): void => {
    out.push({
      diag: {
        code: GdsiiErrorCode.DRC_MIN_SPACING.code,
        id: GdsiiErrorCode.DRC_MIN_SPACING.id,
        rule: GdsiiErrorCode.DRC_MIN_SPACING.rule,
        severity: GdsiiErrorCode.DRC_MIN_SPACING.severity,
        message: GdsiiErrorCode.DRC_MIN_SPACING.message(structName, layer, dist, minSpacing),
        structureName: structName,
        layer,
      },
      bboxKey: canonicalPairBoxKey(si.bbox, sj.bbox),
    });
  };

  const checkPair = (si: DrcShapeItem, sj: DrcShapeItem, dist: number): void => {
    if (si.cellInstanceId > 0 && si.cellInstanceId === sj.cellInstanceId) return;
    const sameNet = si.net !== "" && si.net === sj.net;
    if (sameNet) {
      if (dist > 1e-9 && dist + 1e-9 < minSpacing) {
        pushSpacing(si, sj, dist);
      }
      return;
    }
    const catchOverlapShort = strictOverlapShorts || si.isCellInterior || sj.isCellInterior;
    if (catchOverlapShort) {
      if (dist + 1e-9 < minSpacing) {
        pushSpacing(si, sj, dist);
      }
    } else if (dist > 1e-9 && dist + 1e-9 < minSpacing) {
      pushSpacing(si, sj, dist);
    }
  };

  if (sorted.length <= 384) {
    for (let i = 0; i < sorted.length; i++) {
      const si = sorted[i]!;
      const bi = si.bbox;
      const xCutoff = bi.maxX + minSpacing;
      for (let j = i + 1; j < sorted.length; j++) {
        const sj = sorted[j]!;
        const bj = sj.bbox;
        if (bj.minX + 1e-9 >= xCutoff) break;
        const dy = Math.max(0, bi.minY - bj.maxY, bj.minY - bi.maxY);
        if (dy + 1e-9 >= minSpacing) continue;
        const dist = bboxDistance(bi, bj);
        checkPair(si, sj, dist);
      }
    }
    return;
  }

  let globalMinY = Infinity;
  let globalMaxY = -Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const b = sorted[i]!.bbox;
    if (b.minY < globalMinY) globalMinY = b.minY;
    if (b.maxY > globalMaxY) globalMaxY = b.maxY;
  }
  const numBuckets = 64;
  const bucketH = Math.max(minSpacing * 2, (globalMaxY - globalMinY) / numBuckets + 1);
  const toBucket = (y: number): number => {
    const b = Math.floor((y - globalMinY) / bucketH);
    return b < 0 ? 0 : b >= numBuckets ? numBuckets - 1 : b;
  };
  const activeBuckets: number[][] = Array.from({ length: numBuckets }, () => []);
  const seenStamp = new Int32Array(sorted.length);

  for (let j = 0; j < sorted.length; j++) {
    const sj = sorted[j]!;
    const bj = sj.bbox;
    const curMinX = bj.minX;
    const stamp = j + 1;
    const q0 = toBucket(bj.minY - minSpacing - 1);
    const q1 = toBucket(bj.maxY + minSpacing + 1);

    for (let b = q0; b <= q1; b++) {
      const bucket = activeBuckets[b]!;
      let writeIdx = 0;
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k]!;
        const si = sorted[i]!;
        const bi = si.bbox;
        if (bi.maxX + minSpacing <= curMinX + 1e-9) continue;
        bucket[writeIdx++] = i;
        if (seenStamp[i] === stamp) continue;
        seenStamp[i] = stamp;
        const dy = Math.max(0, bi.minY - bj.maxY, bj.minY - bi.maxY);
        if (dy + 1e-9 >= minSpacing) continue;
        const dist = bboxDistance(bi, bj);
        checkPair(si, sj, dist);
      }
      bucket.length = writeIdx;
    }

    const ins0 = toBucket(bj.minY);
    const ins1 = toBucket(bj.maxY);
    for (let b = ins0; b <= ins1; b++) {
      activeBuckets[b]!.push(j);
    }
  }
}

function checkMacroStructureDrc(
  struct: GdsiiStructure,
  ruleByLayer: ReadonlyMap<number, GdsiiLayerDrcRule>,
): CachedDiagnosticEntry[] {
  const out: CachedDiagnosticEntry[] = [];
  const layerShapes = new Map<number, DrcShapeItem[]>();

  for (const el of struct.elements) {
    if (el.kind !== "boundary" && el.kind !== "path") continue;
    const ruleLayer = ruleByLayer.has(el.layer) ? el.layer : mapSky130ToCanonicalLayer(el.layer, el.datatype);
    if (ruleLayer === null || !ruleByLayer.has(ruleLayer)) continue;
    if (el.kind === "boundary") {
      const area = polygonArea(el.xy);
      if (area <= 1e-12) continue;
      const bbox = computeBBox(el.xy);
      if (!bbox) continue;
      let list = layerShapes.get(ruleLayer);
      if (!list) {
        list = [];
        layerShapes.set(ruleLayer, list);
      }
      list.push({ bbox, width: Math.min(bbox.width, bbox.height), net: "", isCellInterior: false, cellInstanceId: 0 });
    } else {
      const w = el.width ?? 0;
      if (w <= 0 || el.xy.length < 2) continue;
      const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
      const bbox = computeBBox(ribbon);
      if (!bbox) continue;
      let list = layerShapes.get(ruleLayer);
      if (!list) {
        list = [];
        layerShapes.set(ruleLayer, list);
      }
      list.push({ bbox, width: w, net: "", isCellInterior: false, cellInstanceId: 0 });
    }
  }

  for (const [layer, shapes] of layerShapes) {
    const rule = ruleByLayer.get(layer);
    if (rule) {
      runSweepLineDrcForShapes(struct.name, layer, shapes, rule, out, true, false);
    }
  }

  return out;
}

/**
 * Tile-dirty incremental geometric DRC engine (`16 x 16` spatial grid with `600` DB-unit halo).
 * Only tiles whose 64-bit structural/geometric hash changed since the previous run execute
 * X-sorted sweep-line DRC min-width, min-spacing, cell-interior short, and min-area checks,
 * while clean tiles reuse cached diagnostics.
 */
export class TileIncrementalDrcEngine {
  public readonly gridCols: number;
  public readonly gridRows: number;
  public readonly haloDb: number;

  private prevTileHashes: string[] = [];
  private cachedTileDiags: CachedDiagnosticEntry[][] = [];
  private cachedMacroDiags = new Map<string, CachedDiagnosticEntry[]>();
  private prevDieWidthDb = -1;
  private prevDieHeightDb = -1;
  private prevDrcRulesHash = "";
  private initialized = false;
  private scratchLayers = new Uint8Array(65536);
  private scratchCoords = new Float64Array(65536 * 5);
  private scratchNets: string[] = new Array<string>(65536).fill("");
  private scratchInteriorFlags = new Uint8Array(65536);
  private scratchCellIds = new Int32Array(65536);

  constructor(options?: { gridCols?: number | undefined; gridRows?: number | undefined; haloDb?: number | undefined }) {
    this.gridCols = Math.max(1, options?.gridCols ?? 16);
    this.gridRows = Math.max(1, options?.gridRows ?? 16);
    this.haloDb = Math.max(0, options?.haloDb ?? 600);
  }

  /** Clears all cached per-tile hashes, diagnostics, and macro DRC caches. */
  public reset(): void {
    this.prevTileHashes = [];
    this.cachedTileDiags = [];
    this.cachedMacroDiags.clear();
    this.prevDieWidthDb = -1;
    this.prevDieHeightDb = -1;
    this.prevDrcRulesHash = "";
    this.initialized = false;
  }

  public checkIncremental(
    placement: PlacementResult,
    routing: RoutingResult,
    options?: TileIncrementalDrcOptions,
  ): TileIncrementalDrcResult {
    const fillerName = options?.fillerName ?? "FILL_X1";
    const ioPadName = options?.ioPadName ?? "IO_PAD";

    // Detect whether real foundry Sky130 GDS cell macros are present
    const usedMacros = new Map<string, GdsiiStructure>();
    let hasNativeSky130Cells = false;
    const registerMacro = (name: string, fallbackStruct: GdsiiStructure): void => {
      if (usedMacros.has(name)) return;
      usedMacros.set(name, fallbackStruct);
      if (!hasNativeSky130Cells && structureHasNativeSky130Layers(fallbackStruct)) {
        hasNativeSky130Cells = true;
      }
    };
    if (!options?.padlessMacro) {
      const ioPadMacro = options?.cellMacros?.[ioPadName] ?? CLEANROOM_STDCELLS.IO_PAD;
      registerMacro(ioPadName, ioPadMacro.structure);
    }
    for (const cell of placement.cells) {
      const macroStruct = options?.cellMacros?.[cell.macro.name]?.structure ?? cell.macro.structure;
      registerMacro(cell.macro.name, macroStruct);
    }
    if (placement.tapCells && placement.tapCells.length > 0) {
      for (const tap of placement.tapCells) {
        const tapStruct = options?.cellMacros?.[tap.name]?.structure;
        if (tapStruct) registerMacro(tap.name, tapStruct);
      }
    }
    if (placement.fillers.length > 0) {
      const fillerMacro = options?.cellMacros?.[fillerName] ?? CLEANROOM_STDCELLS.FILL_X1;
      registerMacro(fillerName, fillerMacro.structure);
    }

    const baseRules = options?.drcRules ?? (hasNativeSky130Cells ? SKY130A_CANONICAL_DRC_RULES : CLEANROOM_DRC_RULES);
    const ruleByLayer = new Map<number, GdsiiLayerDrcRule>();
    const hasRuleLayer = new Uint8Array(256);
    for (const r of baseRules) {
      ruleByLayer.set(r.layer, r);
      if (r.layer >= 0 && r.layer < 256) {
        hasRuleLayer[r.layer] = 1;
      }
    }
    // If caller supplied native Sky130 rules (layers 68..71), alias canonical routing layers (5,7,9,11)
    const skyAlias: ReadonlyArray<readonly [number, number]> = [
      [5, 68],
      [7, 69],
      [9, 70],
      [11, 71],
    ];
    for (const [canonL, skyL] of skyAlias) {
      if (!ruleByLayer.has(canonL) && ruleByLayer.has(skyL)) {
        const r = ruleByLayer.get(skyL)!;
        ruleByLayer.set(canonL, r);
        hasRuleLayer[canonL] = 1;
      }
    }

    const hasMinAreaOrStrictRule = baseRules.some((r) => (r.minArea ?? 0) > 0 || r.minSpacing >= 300);
    const strictChecks =
      options?.strict3d ?? (hasNativeSky130Cells || (options?.drcRules !== undefined && hasMinAreaOrStrictRule));
    const drcRulesHash = hashDrcRules(baseRules, strictChecks);

    const totalTiles = this.gridCols * this.gridRows;
    const dieWidthDb = Math.max(1, placement.dieWidthDb);
    const dieHeightDb = Math.max(1, placement.dieHeightDb);
    const tileW = dieWidthDb / this.gridCols;
    const tileH = dieHeightDb / this.gridRows;

    const isCold =
      options?.forceCold === true ||
      !this.initialized ||
      this.prevTileHashes.length !== totalTiles ||
      dieWidthDb !== this.prevDieWidthDb ||
      dieHeightDb !== this.prevDieHeightDb ||
      drcRulesHash !== this.prevDrcRulesHash;

    if (isCold) {
      this.prevTileHashes = new Array<string>(totalTiles).fill("");
      this.cachedTileDiags = Array.from({ length: totalTiles }, () => []);
    }

    const tileCount = new Uint32Array(totalTiles);
    const tileXor1 = new Uint32Array(totalTiles);
    const tileXor2 = new Uint32Array(totalTiles);
    const tileSum1 = new Uint32Array(totalTiles);
    const tileSum2 = new Uint32Array(totalTiles);
    const accumTileHash = (t: number, rawA: number, rawB: number): void => {
      let h1 = Math.imul((rawA ^ 0x9e3779b9) >>> 0, 0x85ebca6b) >>> 0;
      let h2 = Math.imul((rawB ^ 0xc2b2ae35) >>> 0, 0x27d4eb2f) >>> 0;
      h1 = Math.imul((h1 ^ (h1 >>> 16) ^ h2) >>> 0, 0xc2b2ae35) >>> 0;
      h2 = Math.imul((h2 ^ (h2 >>> 13) ^ h1) >>> 0, 0x85ebca6b) >>> 0;
      h1 = (h1 ^ (h1 >>> 16)) >>> 0;
      h2 = (h2 ^ (h2 >>> 16)) >>> 0;
      tileCount[t] = (tileCount[t]! + 1) >>> 0;
      tileXor1[t] = (tileXor1[t]! ^ h1) >>> 0;
      tileXor2[t] = (tileXor2[t]! ^ h2) >>> 0;
      tileSum1[t] = (tileSum1[t]! + h1) >>> 0;
      tileSum2[t] = (tileSum2[t]! + h2) >>> 0;
    };
    let sLayers = this.scratchLayers;
    let sCoords = this.scratchCoords;
    let sNets = this.scratchNets;
    let sInterior = this.scratchInteriorFlags;
    let sCellIds = this.scratchCellIds;
    let shapeCount = 0;

    const clampCol = (c: number): number => (c < 0 ? 0 : c >= this.gridCols ? this.gridCols - 1 : c);
    const clampRow = (r: number): number => (r < 0 ? 0 : r >= this.gridRows ? this.gridRows - 1 : r);

    const accumHaloTiles = (
      minX: number,
      minY: number,
      maxX: number,
      maxY: number,
      rawA: number,
      rawB: number,
    ): void => {
      const tx0 = clampCol(Math.floor((minX - this.haloDb) / tileW));
      const tx1 = clampCol(Math.floor((maxX + this.haloDb) / tileW));
      const ty0 = clampRow(Math.floor((minY - this.haloDb) / tileH));
      const ty1 = clampRow(Math.floor((maxY + this.haloDb) / tileH));
      if (tx0 === tx1 && ty0 === ty1) {
        accumTileHash(ty0 * this.gridCols + tx0, rawA, rawB);
        return;
      }
      for (let ty = ty0; ty <= ty1; ty++) {
        const rowOff = ty * this.gridCols;
        for (let tx = tx0; tx <= tx1; tx++) {
          accumTileHash(rowOff + tx, rawA, rawB);
        }
      }
    };

    const netHashMap = new Map<string, number>();
    const getNetHash32 = (net: string): number => {
      if (net === "") return 0;
      let h = netHashMap.get(net);
      if (h === undefined) {
        h = fnv1a32(net);
        netHashMap.set(net, h);
      }
      return h;
    };

    const addTopShape = (
      layer: number,
      minX: number,
      minY: number,
      maxX: number,
      maxY: number,
      width: number,
      net = "",
      isCellInterior = false,
      cellInstanceId = 0,
    ): void => {
      if (layer >= 0 && layer < 256) {
        if (hasRuleLayer[layer] === 0) return;
      } else if (!ruleByLayer.has(layer)) {
        return;
      }
      if (shapeCount >= sLayers.length) {
        const newCap = sLayers.length * 2;
        const nextLayers = new Uint8Array(newCap);
        nextLayers.set(sLayers);
        const nextCoords = new Float64Array(newCap * 5);
        nextCoords.set(sCoords);
        const nextInterior = new Uint8Array(newCap);
        nextInterior.set(sInterior);
        const nextCellIds = new Int32Array(newCap);
        nextCellIds.set(sCellIds);
        sNets.length = newCap;
        sLayers = nextLayers;
        sCoords = nextCoords;
        sInterior = nextInterior;
        sCellIds = nextCellIds;
        this.scratchLayers = nextLayers;
        this.scratchCoords = nextCoords;
        this.scratchInteriorFlags = nextInterior;
        this.scratchCellIds = nextCellIds;
      }
      sLayers[shapeCount] = layer;
      const cOff = shapeCount * 5;
      sCoords[cOff] = minX;
      sCoords[cOff + 1] = minY;
      sCoords[cOff + 2] = maxX;
      sCoords[cOff + 3] = maxY;
      sCoords[cOff + 4] = width;
      sNets[shapeCount] = net;
      sInterior[shapeCount] = isCellInterior ? 1 : 0;
      sCellIds[shapeCount] = cellInstanceId;
      shapeCount++;
      const iLayer = layer | 0;
      const iMinX = (minX * 2) | 0;
      const iMinY = (minY * 2) | 0;
      const iMaxX = (maxX * 2) | 0;
      const iMaxY = (maxY * 2) | 0;
      const iWidth = (width * 2) | 0;
      const rawA =
        Math.imul(Math.imul(0x9e3779b1 ^ 1, 0x01000193) ^ iLayer, 0x01000193) ^
        (Math.imul(iMinX, 0x01000193) ^ iMinY) ^
        getNetHash32(net);
      const rawB =
        Math.imul(Math.imul(0xc2b2ae35 ^ iMaxX, 0x27d4eb2f) ^ iMaxY, 0x01000193) ^
        iWidth ^
        (isCellInterior ? 0x517cc1b7 : 0);
      accumHaloTiles(minX, minY, maxX, maxY, rawA, rawB);
    };

    const topName = placement.netlist.moduleName || "TOP";
    const padlessMacro = options?.padlessMacro === true;

    // 1. Seal ring around die perimeter (Metal4 = layer 11, width = 600, omitted in padlessMacro mode)
    const sr = 1000;
    const srHw = 300;
    if (!padlessMacro && dieWidthDb > 2 * sr && dieHeightDb > 2 * sr) {
      addTopShape(11, sr - srHw, sr - srHw, dieWidthDb - sr + srHw, sr + srHw, 600, "__seal_ring__");
      addTopShape(
        11,
        dieWidthDb - sr - srHw,
        sr - srHw,
        dieWidthDb - sr + srHw,
        dieHeightDb - sr + srHw,
        600,
        "__seal_ring__",
      );
      addTopShape(
        11,
        sr - srHw,
        dieHeightDb - sr - srHw,
        dieWidthDb - sr + srHw,
        dieHeightDb - sr + srHw,
        600,
        "__seal_ring__",
      );
      addTopShape(11, sr - srHw, sr - srHw, sr + srHw, dieHeightDb - sr + srHw, 600, "__seal_ring__");
    }

    // 2. Vertical VDD/GND Metal4 power straps across core (+ Sky130 PDN via stack enclosures)
    const pitchSnap = placement.siteWidthDb ?? 400;
    const rowH = placement.rowHeightDb ?? 2800;
    const strapSnap = hasNativeSky130Cells ? pitchSnap * 2 : pitchSnap >= 450 ? pitchSnap * 2 : pitchSnap;
    const numStraps =
      options?.techProfile === "classic" || options?.techProfile === "vintage-nmos"
        ? 2
        : Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
    for (let s = 0; s < numStraps; s++) {
      const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
      const sx = Math.round(rawSx / strapSnap) * strapSnap;
      const pwrNet = hasNativeSky130Cells ? (s % 2 === 0 ? "__pwr_vgnd__" : "__pwr_vpwr__") : "__pwr__";
      addTopShape(
        11,
        sx - 200,
        placement.coreY0Db - 200,
        sx + 200,
        placement.coreY0Db + placement.coreHeightDb + 200,
        400,
        pwrNet,
      );
      if (hasNativeSky130Cells) {
        for (let r = 0; r <= placement.numRows; r++) {
          if (r % 2 !== s % 2) continue;
          const ry = placement.coreY0Db + r * rowH;
          addTopShape(5, sx - 130, ry - 160, sx + 130, ry + 160, 260, pwrNet);
          addTopShape(7, sx - 130, ry - 160, sx + 130, ry + 160, 260, pwrNet);
          addTopShape(7, sx - 185, ry - 145, sx + 185, ry + 145, 290, pwrNet);
          addTopShape(9, sx - 200, ry - 310, sx + 200, ry + 310, 400, pwrNet);
          addTopShape(11, sx - 200, ry - 310, sx + 200, ry + 310, 400, pwrNet);
          addTopShape(6, sx - 75, ry - 75, sx + 75, ry + 75, 150, pwrNet);
          addTopShape(8, sx - 100, ry - 100, sx + 100, ry + 100, 200, pwrNet);
          addTopShape(10, sx - 100, ry - 100, sx + 100, ry + 100, 200, pwrNet);
        }
      }
    }

    // 3. Routed metal PATH segments & VIA cuts (+ Sky130 metal enclosures when native Sky130 cells are present)
    for (const wire of routing.wires) {
      if (wire.points.length < 2 || wire.widthDb <= 0) continue;
      const hw = wire.widthDb * 0.5;
      for (let i = 1; i < wire.points.length; i++) {
        const p0 = wire.points[i - 1]!;
        const p1 = wire.points[i]!;
        if (p0.x === p1.x || p0.y === p1.y) {
          const minX = p0.y === p1.y ? Math.min(p0.x, p1.x) - hw : p0.x - hw;
          const maxX = p0.y === p1.y ? Math.max(p0.x, p1.x) + hw : p0.x + hw;
          const minY = p0.x === p1.x ? Math.min(p0.y, p1.y) - hw : p0.y - hw;
          const maxY = p0.x === p1.x ? Math.max(p0.y, p1.y) + hw : p0.y + hw;
          addTopShape(wire.layer, minX, minY, maxX, maxY, wire.widthDb, wire.net);
        } else {
          const ribbon = expandPathToPolygon([p0, p1], wire.widthDb, 2);
          const bb = computeBBox(ribbon);
          if (bb) {
            addTopShape(wire.layer, bb.minX, bb.minY, bb.maxX, bb.maxY, wire.widthDb, wire.net);
          }
        }
      }
    }

    let via2Coords: Set<string> | null = null;
    let via3Coords: Set<string> | null = null;
    if (hasNativeSky130Cells) {
      via2Coords = new Set<string>();
      via3Coords = new Set<string>();
      for (const via of routing.vias) {
        if (via.viaLayer === 8) via2Coords.add(`${via.xDb},${via.yDb}`);
        else if (via.viaLayer === 10) via3Coords.add(`${via.xDb},${via.yDb}`);
      }
    }
    for (const via of routing.vias) {
      if (hasNativeSky130Cells) {
        const cx = via.xDb;
        const cy = via.yDb;
        if (via.viaLayer === 6) {
          addTopShape(6, cx - 75, cy - 75, cx + 75, cy + 75, 150, via.net);
          addTopShape(5, cx - 130, cy - 160, cx + 130, cy + 160, 260, via.net);
          addTopShape(7, cx - 130, cy - 160, cx + 130, cy + 160, 260, via.net);
        } else if (via.viaLayer === 8) {
          const isStackedM3 = via2Coords!.has(`${cx},${cy}`) && via3Coords!.has(`${cx},${cy}`);
          addTopShape(8, cx - 100, cy - 100, cx + 100, cy + 100, 200, via.net);
          addTopShape(7, cx - 185, cy - 145, cx + 185, cy + 145, 290, via.net);
          if (isStackedM3) {
            addTopShape(9, cx - 320, cy - 190, cx + 320, cy + 190, 380, via.net);
          } else {
            addTopShape(9, cx - 190, cy - 190, cx + 190, cy + 190, 380, via.net);
          }
        } else {
          const isStackedM3 = via2Coords!.has(`${cx},${cy}`) && via3Coords!.has(`${cx},${cy}`);
          addTopShape(10, cx - 100, cy - 100, cx + 100, cy + 100, 200, via.net);
          if (!isStackedM3) {
            addTopShape(9, cx - 190, cy - 190, cx + 190, cy + 190, 380, via.net);
          }
          addTopShape(11, cx - 190, cy - 190, cx + 190, cy + 190, 380, via.net);
        }
      } else {
        addTopShape(via.viaLayer, via.xDb - 100, via.yDb - 100, via.xDb + 100, via.yDb + 100, 200, via.net);
      }
    }

    // 4. Flatten cell-interior met1/met2 geometries (+ Sky130 pin mcon landing pads) and hash SREF bboxes
    const macroHash32Map = new Map<string, number>();
    const getMacroHash32 = (name: string): number => {
      let h = macroHash32Map.get(name);
      if (h === undefined) {
        h = fnv1a32(name);
        macroHash32Map.set(name, h);
      }
      return h;
    };

    if (!padlessMacro) {
      const ioPadMacro = options?.cellMacros?.[ioPadName] ?? CLEANROOM_STDCELLS.IO_PAD;
      const ioPadHash32 = getMacroHash32(ioPadName);
      for (const io of placement.ioPins) {
        const ix = (io.padXDb * 2) | 0;
        const iy = (io.padYDb * 2) | 0;
        const rawA = Math.imul(0x9e3779b1 ^ 2, 0x01000193) ^ ioPadHash32;
        const rawB = Math.imul(0xc2b2ae35 ^ ix, 0x27d4eb2f) ^ iy;
        accumHaloTiles(
          io.padXDb,
          io.padYDb,
          io.padXDb + ioPadMacro.widthDb,
          io.padYDb + ioPadMacro.heightDb,
          rawA,
          rawB,
        );
      }
    }

    const nearestRailY = (y: number): number => {
      const rIdx = Math.max(0, Math.min(placement.numRows, Math.round((y - placement.coreY0Db) / rowH)));
      return placement.coreY0Db + rIdx * rowH;
    };
    const emitPinMconShape = (posX: number, posY: number, net: string): void => {
      const cx = Math.round(posX / 5) * 5;
      const cy = Math.round(posY / 5) * 5;
      const tx = Math.round(cx / pitchSnap) * pitchSnap;
      let ty = Math.round(cy / pitchSnap) * pitchSnap;
      const railY = nearestRailY(ty);
      if (Math.abs(ty - railY) < 545) {
        const step = cy >= railY ? pitchSnap : -pitchSnap;
        let escaped: number | null = null;
        for (let d = 1; d <= 3; d++) {
          const cand = ty + step * d;
          if (Math.abs(cand - nearestRailY(cand)) >= 545) {
            escaped = cand;
            break;
          }
        }
        if (escaped === null) {
          for (let d = 1; d <= 3; d++) {
            const cand = ty - step * d;
            if (Math.abs(cand - nearestRailY(cand)) >= 545) {
              escaped = cand;
              break;
            }
          }
        }
        if (escaped !== null) ty = escaped;
      }
      if (cx !== tx || cy !== ty) {
        addTopShape(5, cx - 115, cy - 145, cx + 115, cy + 145, 230, net);
        if (cx !== tx) {
          addTopShape(5, Math.min(cx, tx) - 80, cy - 80, Math.max(cx, tx) + 80, cy + 80, 160, net);
        }
        if (cy !== ty) {
          addTopShape(5, tx - 80, Math.min(cy, ty) - 80, tx + 80, Math.max(cy, ty) + 80, 160, net);
        }
      } else {
        addTopShape(5, cx - 145, cy - 145, cx + 145, cy + 145, 290, net);
      }
    };

    for (let ci = 0; ci < placement.cells.length; ci++) {
      const cell = placement.cells[ci]!;
      const cellInstanceId = ci + 1;
      const macroStruct = options?.cellMacros?.[cell.macro.name]?.structure ?? cell.macro.structure;
      const mHash32 = getMacroHash32(cell.macro.name);
      const minX = cell.xDb;
      const maxX = cell.xDb + cell.macro.widthDb;
      const minY = cell.reflectX ? cell.yDb - cell.macro.heightDb : cell.yDb;
      const maxY = cell.reflectX ? cell.yDb : cell.yDb + cell.macro.heightDb;
      const cx = (cell.xDb * 2) | 0;
      const cy = (cell.yDb * 2) | 0;
      const cref = cell.reflectX ? 1 : 0;
      const rawA = Math.imul(Math.imul(0x9e3779b1 ^ 3, 0x01000193) ^ mHash32, 0x01000193) ^ cref;
      const rawB = Math.imul(0xc2b2ae35 ^ cx, 0x27d4eb2f) ^ cy;
      accumHaloTiles(minX, minY, maxX, maxY, rawA, rawB);

      // Extract interior met1/met2 shapes: always enforce unpinned interior obstacles, and enforce all interior shapes in strict/Sky130 mode
      const interiorShapes = getMacroInteriorShapes(macroStruct, cell.macro.widthDb, cell.macro.heightDb);
      for (let si = 0; si < interiorShapes.length; si++) {
        const ish = interiorShapes[si]!;
        let shapeNet = "";
        if (ish.isPowerRail) {
          if (!strictChecks) continue;
          const isBotRail = ish.bbox.minY <= 260;
          shapeNet = hasNativeSky130Cells ? (isBotRail ? "__pwr_vgnd__" : "__pwr_vpwr__") : "__pwr__";
        } else {
          // Match shape against cell pin locations
          for (const [pinName, pin] of Object.entries(cell.macro.pins)) {
            if (
              pin.xDb >= ish.bbox.minX - 5 &&
              pin.xDb <= ish.bbox.maxX + 5 &&
              pin.yDb >= ish.bbox.minY - 5 &&
              pin.yDb <= ish.bbox.maxY + 5
            ) {
              shapeNet = cell.inputs[pinName] ?? cell.outputs[pinName] ?? "";
              break;
            }
          }
          if (shapeNet !== "" && !strictChecks) continue;
          if (shapeNet === "") {
            shapeNet = `__cell_int__:${cellInstanceId}:${si}`;
          }
        }
        const wMinX = cell.xDb + ish.bbox.minX;
        const wMaxX = cell.xDb + ish.bbox.maxX;
        const wMinY = cell.reflectX ? cell.yDb - ish.bbox.maxY : cell.yDb + ish.bbox.minY;
        const wMaxY = cell.reflectX ? cell.yDb - ish.bbox.minY : cell.yDb + ish.bbox.maxY;
        addTopShape(ish.canonLayer, wMinX, wMinY, wMaxX, wMaxY, ish.width, shapeNet, true, cellInstanceId);
      }

      if (hasNativeSky130Cells) {
        for (const [pin, net] of Object.entries(cell.inputs)) {
          const pos = getPlacedPinPosition(cell, pin);
          emitPinMconShape(pos.xDb, pos.yDb, net);
        }
        for (const [pin, net] of Object.entries(cell.outputs)) {
          const pos = getPlacedPinPosition(cell, pin);
          emitPinMconShape(pos.xDb, pos.yDb, net);
        }
      }
    }

    if (strictChecks && placement.tapCells && placement.tapCells.length > 0) {
      for (let ti = 0; ti < placement.tapCells.length; ti++) {
        const tap = placement.tapCells[ti]!;
        const tapMacro = options?.cellMacros?.[tap.name];
        if (!tapMacro) continue;
        const tapInstId = placement.cells.length + ti + 1;
        const interiorShapes = getMacroInteriorShapes(tapMacro.structure, tapMacro.widthDb, tapMacro.heightDb);
        for (let si = 0; si < interiorShapes.length; si++) {
          const ish = interiorShapes[si]!;
          const isBotRail = ish.bbox.minY <= 260;
          const shapeNet = ish.isPowerRail
            ? hasNativeSky130Cells
              ? isBotRail
                ? "__pwr_vgnd__"
                : "__pwr_vpwr__"
              : "__pwr__"
            : `__tap_int__:${tapInstId}:${si}`;
          const wMinX = tap.xDb + ish.bbox.minX;
          const wMaxX = tap.xDb + ish.bbox.maxX;
          const wMinY = tap.reflectX ? tap.yDb - ish.bbox.maxY : tap.yDb + ish.bbox.minY;
          const wMaxY = tap.reflectX ? tap.yDb - ish.bbox.minY : tap.yDb + ish.bbox.maxY;
          addTopShape(ish.canonLayer, wMinX, wMinY, wMaxX, wMaxY, ish.width, shapeNet, true, tapInstId);
        }
      }
    }

    // 5. Evaluate unique child macro structures (cached by structure + rules hash)
    const mergedEntries: CachedDiagnosticEntry[] = [];
    for (const [mName, struct] of usedMacros) {
      const mKey = `${mName}:${drcRulesHash}:${hashStructureGeometry(struct)}`;
      let macroEntries = this.cachedMacroDiags.get(mKey);
      if (!macroEntries) {
        macroEntries = checkMacroStructureDrc(struct, ruleByLayer);
        this.cachedMacroDiags.set(mKey, macroEntries);
      }
      for (const e of macroEntries) mergedEntries.push(e);
    }

    // 6. Identify dirty tiles first; materialize DrcShapeItem arrays ONLY for dirty tiles
    const tileDigests = new Array<string>(totalTiles);
    const dirtyMask = new Uint8Array(totalTiles);
    let dirtyTileCount = 0;
    for (let t = 0; t < totalTiles; t++) {
      const tileHash = `${tileCount[t]!.toString(16)}:${tileXor1[t]!.toString(16)}:${tileXor2[t]!.toString(16)}:${tileSum1[t]!.toString(16)}:${tileSum2[t]!.toString(16)}`;
      tileDigests[t] = tileHash;
      if (isCold || this.prevTileHashes[t] !== tileHash) {
        dirtyMask[t] = 1;
        dirtyTileCount++;
      }
    }

    if (dirtyTileCount > 0) {
      const dirtyTileShapes: Array<Map<number, DrcShapeItem[]> | null> = new Array(totalTiles).fill(null);
      for (let t = 0; t < totalTiles; t++) {
        if (dirtyMask[t] === 1) {
          dirtyTileShapes[t] = new Map<number, DrcShapeItem[]>();
        }
      }
      for (let si = 0; si < shapeCount; si++) {
        const layer = sLayers[si]!;
        const cOff = si * 5;
        const minX = sCoords[cOff]!;
        const minY = sCoords[cOff + 1]!;
        const maxX = sCoords[cOff + 2]!;
        const maxY = sCoords[cOff + 3]!;
        const width = sCoords[cOff + 4]!;
        const net = sNets[si] ?? "";
        const isCellInterior = sInterior[si] === 1;
        const cellInstanceId = sCellIds[si] ?? 0;
        let item: DrcShapeItem | null = null;
        const tx0 = clampCol(Math.floor((minX - this.haloDb) / tileW));
        const tx1 = clampCol(Math.floor((maxX + this.haloDb) / tileW));
        const ty0 = clampRow(Math.floor((minY - this.haloDb) / tileH));
        const ty1 = clampRow(Math.floor((maxY + this.haloDb) / tileH));
        for (let ty = ty0; ty <= ty1; ty++) {
          const rowOff = ty * this.gridCols;
          for (let tx = tx0; tx <= tx1; tx++) {
            const byLayer = dirtyTileShapes[rowOff + tx];
            if (!byLayer) continue;
            if (!item) {
              item = {
                bbox: {
                  minX,
                  minY,
                  maxX,
                  maxY,
                  width: maxX - minX,
                  height: maxY - minY,
                },
                width,
                net,
                isCellInterior,
                cellInstanceId,
              };
            }
            let arr = byLayer.get(layer);
            if (!arr) {
              arr = [];
              byLayer.set(layer, arr);
            }
            arr.push(item);
          }
        }
      }

      for (let t = 0; t < totalTiles; t++) {
        if (dirtyMask[t] !== 1) continue;
        const entries: CachedDiagnosticEntry[] = [];
        const byLayer = dirtyTileShapes[t]!;
        for (const [layer, shapes] of byLayer) {
          const rule = ruleByLayer.get(layer);
          if (rule) {
            runSweepLineDrcForShapes(topName, layer, shapes, rule, entries, true, strictChecks);
          }
        }
        this.prevTileHashes[t] = tileDigests[t]!;
        this.cachedTileDiags[t] = entries;
      }
    }

    for (let t = 0; t < totalTiles; t++) {
      const cached = this.cachedTileDiags[t]!;
      for (let i = 0; i < cached.length; i++) {
        mergedEntries.push(cached[i]!);
      }
    }

    // 7. Connected-component min-area check across layers with minArea > 0
    const minAreaLayers = new Map<number, number>();
    for (const [layer, rule] of ruleByLayer) {
      if (rule.minArea !== undefined && rule.minArea > 0) {
        minAreaLayers.set(layer, rule.minArea);
      }
    }
    if (minAreaLayers.size > 0) {
      const shapesByLayer = new Map<number, DrcShapeItem[]>();
      for (let si = 0; si < shapeCount; si++) {
        const layer = sLayers[si]!;
        if (!minAreaLayers.has(layer)) continue;
        const cOff = si * 5;
        const minX = sCoords[cOff]!;
        const minY = sCoords[cOff + 1]!;
        const maxX = sCoords[cOff + 2]!;
        const maxY = sCoords[cOff + 3]!;
        const width = sCoords[cOff + 4]!;
        let list = shapesByLayer.get(layer);
        if (!list) {
          list = [];
          shapesByLayer.set(layer, list);
        }
        list.push({
          bbox: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY },
          width,
          net: sNets[si] ?? "",
          isCellInterior: sInterior[si] === 1,
          cellInstanceId: sCellIds[si] ?? 0,
        });
      }
      for (const [layer, minArea] of minAreaLayers) {
        const shapes = shapesByLayer.get(layer);
        if (shapes && shapes.length > 0) {
          checkMinAreaForLayer(topName, layer, shapes, minArea, mergedEntries);
        }
      }
    }

    this.prevDieWidthDb = dieWidthDb;
    this.prevDieHeightDb = dieHeightDb;
    this.prevDrcRulesHash = drcRulesHash;
    this.initialized = true;

    // 8. Deduplicate across halo boundaries
    const seen = new Set<string>();
    const diagnostics: GdsiiDiagnostic[] = [];
    for (let i = 0; i < mergedEntries.length; i++) {
      const entry = mergedEntries[i]!;
      const d = entry.diag;
      const dedupKey = `${d.code}|${d.layer ?? -1}|${entry.bboxKey}|${d.message}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      diagnostics.push(d);
    }

    return {
      diagnostics,
      dirtyTileCount,
      totalTiles,
      mode: isCold ? "cold" : "tile-eco",
    };
  }
}
