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
import type { PlacementResult } from "../pnr/floorplan-place.js";
import { CLEANROOM_DRC_RULES, CLEANROOM_STDCELLS, type StdCellMacro } from "../pnr/stdcells.js";
import { Hasher64 } from "./hash.js";

export interface TileIncrementalDrcOptions {
  cellMacros?: Partial<Record<string, StdCellMacro>> | undefined;
  fillerName?: string | undefined;
  ioPadName?: string | undefined;
  drcRules?: GdsiiLayerDrcRule[] | undefined;
  forceCold?: boolean | undefined;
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
}

interface CachedDiagnosticEntry {
  diag: GdsiiDiagnostic;
  bboxKey: string;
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

function hashDrcRules(rules: readonly GdsiiLayerDrcRule[]): string {
  const sorted = [...rules].sort((a, b) => a.layer - b.layer);
  const h = new Hasher64().mixString("drc-rules").mixUint32(sorted.length);
  for (const r of sorted) {
    h.mixUint32(r.layer)
      .mixNumber(r.minWidth)
      .mixNumber(r.minSpacing)
      .mixNumber(r.minArea ?? -1);
  }
  return h.digestHex();
}

const drcStructHashCache = new WeakMap<GdsiiStructure, string>();

function hashStructureGeometry(struct: GdsiiStructure): string {
  const cached = drcStructHashCache.get(struct);
  if (cached !== undefined) return cached;
  const h = new Hasher64().mixString(struct.name).mixUint32(struct.elements.length);
  for (const el of struct.elements) {
    h.mixString(el.kind);
    if (el.kind === "boundary") {
      h.mixUint32(el.layer).mixUint32(el.xy.length);
      for (const p of el.xy) h.mixNumber(p.x).mixNumber(p.y);
    } else if (el.kind === "path") {
      h.mixUint32(el.layer)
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

function runSweepLineDrcForShapes(
  structName: string,
  layer: number,
  shapes: DrcShapeItem[],
  rule: GdsiiLayerDrcRule,
  out: CachedDiagnosticEntry[],
  mutateShapes = false,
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
        if (dist > 1e-9 && dist + 1e-9 < minSpacing) {
          pushSpacing(si, sj, dist);
        }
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
        if (dist > 1e-9 && dist + 1e-9 < minSpacing) {
          pushSpacing(si, sj, dist);
        }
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
    if (el.kind === "boundary") {
      if (!ruleByLayer.has(el.layer)) continue;
      const area = polygonArea(el.xy);
      if (area <= 1e-12) continue;
      const bbox = computeBBox(el.xy);
      if (!bbox) continue;
      let list = layerShapes.get(el.layer);
      if (!list) {
        list = [];
        layerShapes.set(el.layer, list);
      }
      list.push({ bbox, width: Math.min(bbox.width, bbox.height) });
    } else if (el.kind === "path") {
      const w = el.width ?? 0;
      if (w <= 0 || el.xy.length < 2 || !ruleByLayer.has(el.layer)) continue;
      const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
      const bbox = computeBBox(ribbon);
      if (!bbox) continue;
      let list = layerShapes.get(el.layer);
      if (!list) {
        list = [];
        layerShapes.set(el.layer, list);
      }
      list.push({ bbox, width: w });
    }
  }

  for (const [layer, shapes] of layerShapes) {
    const rule = ruleByLayer.get(layer);
    if (rule) {
      runSweepLineDrcForShapes(struct.name, layer, shapes, rule, out, true);
    }
  }

  return out;
}

/**
 * Tile-dirty incremental geometric DRC engine (`16 x 16` spatial grid with `600` DB-unit halo).
 * Only tiles whose 64-bit structural/geometric hash changed since the previous run execute
 * X-sorted sweep-line DRC min-width & min-spacing checks, while clean tiles reuse cached diagnostics.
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
    const drcRules = options?.drcRules ?? CLEANROOM_DRC_RULES;
    const drcRulesHash = hashDrcRules(drcRules);
    const ruleByLayer = new Map<number, GdsiiLayerDrcRule>();
    const hasRuleLayer = new Uint8Array(256);
    for (const r of drcRules) {
      ruleByLayer.set(r.layer, r);
      if (r.layer >= 0 && r.layer < 256) {
        hasRuleLayer[r.layer] = 1;
      }
    }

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

    const addTopShape = (
      layer: number,
      minX: number,
      minY: number,
      maxX: number,
      maxY: number,
      width: number,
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
        sLayers = nextLayers;
        sCoords = nextCoords;
        this.scratchLayers = nextLayers;
        this.scratchCoords = nextCoords;
      }
      sLayers[shapeCount] = layer;
      const cOff = shapeCount * 5;
      sCoords[cOff] = minX;
      sCoords[cOff + 1] = minY;
      sCoords[cOff + 2] = maxX;
      sCoords[cOff + 3] = maxY;
      sCoords[cOff + 4] = width;
      shapeCount++;
      const iLayer = layer | 0;
      const iMinX = (minX * 2) | 0;
      const iMinY = (minY * 2) | 0;
      const iMaxX = (maxX * 2) | 0;
      const iMaxY = (maxY * 2) | 0;
      const iWidth = (width * 2) | 0;
      const rawA =
        Math.imul(Math.imul(0x9e3779b1 ^ 1, 0x01000193) ^ iLayer, 0x01000193) ^ (Math.imul(iMinX, 0x01000193) ^ iMinY);
      const rawB = Math.imul(Math.imul(0xc2b2ae35 ^ iMaxX, 0x27d4eb2f) ^ iMaxY, 0x01000193) ^ iWidth;
      accumHaloTiles(minX, minY, maxX, maxY, rawA, rawB);
    };

    const topName = placement.netlist.moduleName || "TOP";
    const fillerName = options?.fillerName ?? "FILL_X1";
    const ioPadName = options?.ioPadName ?? "IO_PAD";

    // 1. Seal ring around die perimeter (Metal4 = layer 11, width = 600, pathtype = 2)
    const sr = 1000;
    const srHw = 300;
    if (dieWidthDb > 2 * sr && dieHeightDb > 2 * sr) {
      addTopShape(11, sr - srHw, sr - srHw, dieWidthDb - sr + srHw, sr + srHw, 600);
      addTopShape(11, dieWidthDb - sr - srHw, sr - srHw, dieWidthDb - sr + srHw, dieHeightDb - sr + srHw, 600);
      addTopShape(11, sr - srHw, dieHeightDb - sr - srHw, dieWidthDb - sr + srHw, dieHeightDb - sr + srHw, 600);
      addTopShape(11, sr - srHw, sr - srHw, sr + srHw, dieHeightDb - sr + srHw, 600);
    }

    // 2. Vertical VDD/GND Metal4 power straps across core
    const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 16000) + 1);
    for (let s = 0; s < numStraps; s++) {
      const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
      const sx = Math.round(rawSx / 400) * 400;
      addTopShape(
        11,
        sx - 140,
        placement.coreY0Db - 140,
        sx + 140,
        placement.coreY0Db + placement.coreHeightDb + 140,
        280,
      );
    }

    // 3. Routed metal PATH segments & VIA cuts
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
          addTopShape(wire.layer, minX, minY, maxX, maxY, wire.widthDb);
        } else {
          const ribbon = expandPathToPolygon([p0, p1], wire.widthDb, 2);
          const bb = computeBBox(ribbon);
          if (bb) {
            addTopShape(wire.layer, bb.minX, bb.minY, bb.maxX, bb.maxY, wire.widthDb);
          }
        }
      }
    }

    for (const via of routing.vias) {
      addTopShape(via.viaLayer, via.xDb - 100, via.yDb - 100, via.xDb + 100, via.yDb + 100, 200);
    }

    // 4. Hash SREF cell bboxes, fillers, and IO pads into intersecting tiles and check unique macro structures
    const usedMacros = new Map<string, GdsiiStructure>();
    const macroHash32Map = new Map<string, number>();
    const fnv32Name = (name: string): number => {
      let h = 0x811c9dc5;
      for (let i = 0; i < name.length; i++) {
        h = Math.imul(h ^ name.charCodeAt(i), 0x01000193) >>> 0;
      }
      return h;
    };
    const getMacroHash32 = (name: string): number => {
      let h = macroHash32Map.get(name);
      if (h === undefined) {
        h = fnv32Name(name);
        macroHash32Map.set(name, h);
      }
      return h;
    };

    const ioPadMacro = options?.cellMacros?.[ioPadName] ?? CLEANROOM_STDCELLS.IO_PAD;
    usedMacros.set(ioPadName, ioPadMacro.structure);
    const ioPadHash32 = getMacroHash32(ioPadName);

    for (const io of placement.ioPins) {
      const ix = (io.padXDb * 2) | 0;
      const iy = (io.padYDb * 2) | 0;
      const rawA = Math.imul(0x9e3779b1 ^ 2, 0x01000193) ^ ioPadHash32;
      const rawB = Math.imul(0xc2b2ae35 ^ ix, 0x27d4eb2f) ^ iy;
      accumHaloTiles(io.padXDb, io.padYDb, io.padXDb + ioPadMacro.widthDb, io.padYDb + ioPadMacro.heightDb, rawA, rawB);
    }

    for (const cell of placement.cells) {
      const macroStruct = options?.cellMacros?.[cell.macro.name]?.structure ?? cell.macro.structure;
      usedMacros.set(cell.macro.name, macroStruct);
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
    }

    if (placement.fillers.length > 0) {
      const fillerMacro = options?.cellMacros?.[fillerName] ?? CLEANROOM_STDCELLS.FILL_X1;
      usedMacros.set(fillerName, fillerMacro.structure);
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
            runSweepLineDrcForShapes(topName, layer, shapes, rule, entries, true);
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

    this.prevDieWidthDb = dieWidthDb;
    this.prevDieHeightDb = dieHeightDb;
    this.prevDrcRulesHash = drcRulesHash;
    this.initialized = true;

    // 7. Deduplicate across halo boundaries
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
