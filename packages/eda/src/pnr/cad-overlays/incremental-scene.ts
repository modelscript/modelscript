// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  resolveOpticalLayerMaterial,
  type GdsiiLibrary,
  type GdsiiPoint,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import { inferTopStructure, type GdsiiCadComponent, type GdsiiCadScene } from "@modelscript/gdsii/cad";
import { Hasher64 } from "../../incremental/hash.js";
import { fnv1a32 } from "../../utils/hash.js";
import type { TapeoutResult } from "../tapeout.js";
import { emitFairlyBudgetedTopElements } from "./budget-emit.js";
import {
  buildStructureLayerTemplates,
  cleanSimpleRingLocal,
  computeTopStructBBoxDb,
  hashStructureElements,
  recordCorridorMetrics,
  triangulateCcwRing,
  writeBoxToBuffers,
  writeRingToBuffers,
} from "./geometry.js";
import { buildBaseGdsiiCameraTour } from "./tour.js";
import {
  CORRIDOR_BINS,
  type CachedTileLayerMesh,
  type LayerAccumStats,
  type LocalLayerTemplate,
  type OrderedLayerTourMeta,
  type StructureTemplatePair,
  type TapeoutCadOverlayOptions,
  type TopPolyItem,
} from "./types.js";

/**
 * Tile-dirty (`16 x 16 = 256` tiles) and structure-template cache for incremental 3D silicon
 * scene extraction across ECO PnR updates.
 */
export class Incremental3dSceneCache {
  public readonly gridCols = 16;
  public readonly gridRows = 16;
  public readonly totalTiles = 256;

  private structTemplatesCache = new Map<string, { hash64: string; pair: StructureTemplatePair }>();
  private prevGlobalKey = "";
  private prevTileHashes: string[] = [];
  private cachedTileLayers: Array<Map<number, CachedTileLayerMesh>> = [];
  private cachedSubstrate: GdsiiCadComponent | null = null;

  /** Clears all cached structure templates and per-tile mesh buffers. */
  public reset(): void {
    this.structTemplatesCache.clear();
    this.prevGlobalKey = "";
    this.prevTileHashes = [];
    this.cachedTileLayers = [];
    this.cachedSubstrate = null;
  }

  public getOrBuildStructTemplates(
    structMap: ReadonlyMap<string, GdsiiStructure>,
    topName: string,
  ): { templates: Map<string, StructureTemplatePair>; hashes: Map<string, string> } {
    const templates = new Map<string, StructureTemplatePair>();
    const hashes = new Map<string, string>();
    for (const [name, s] of structMap) {
      if (name === topName) continue;
      const hash64 = hashStructureElements(s);
      hashes.set(name, hash64);
      const cached = this.structTemplatesCache.get(name);
      if (cached && cached.hash64 === hash64) {
        templates.set(name, cached.pair);
      } else {
        const pair: StructureTemplatePair = {
          normal: buildStructureLayerTemplates(s, false),
          reflected: buildStructureLayerTemplates(s, true),
        };
        this.structTemplatesCache.set(name, { hash64, pair });
        templates.set(name, pair);
      }
    }
    return { templates, hashes };
  }

  public isGlobalMatch(key: string): boolean {
    return this.prevGlobalKey === key && this.prevTileHashes.length === this.totalTiles;
  }

  public setGlobalKey(key: string, substrate: GdsiiCadComponent | null): void {
    if (this.prevGlobalKey !== key || this.prevTileHashes.length !== this.totalTiles) {
      this.prevTileHashes = new Array<string>(this.totalTiles).fill("");
      this.cachedTileLayers = Array.from({ length: this.totalTiles }, () => new Map());
    }
    this.prevGlobalKey = key;
    this.cachedSubstrate = substrate;
  }

  public getSubstrate(): GdsiiCadComponent | null {
    return this.cachedSubstrate;
  }

  public getTileHash(tileIdx: number): string {
    return this.prevTileHashes[tileIdx] ?? "";
  }

  public getTileLayers(tileIdx: number): Map<number, CachedTileLayerMesh> {
    return this.cachedTileLayers[tileIdx]!;
  }

  public setTileCache(tileIdx: number, hash64: string, layers: Map<number, CachedTileLayerMesh>): void {
    this.prevTileHashes[tileIdx] = hash64;
    this.cachedTileLayers[tileIdx] = layers;
  }
}

interface TileBucket {
  boxLayers: number[];
  boxCoords: number[];
  polys: TopPolyItem[];
  stampTemplates: Array<Map<number, LocalLayerTemplate>>;
  stampCoords: number[];
  presentLayers: Set<number>;
}

interface LayerMeshTarget {
  yBot: number;
  yTop: number;
  vCursor: number;
  iCursor: number;
  verts: Float32Array;
  norms: Float32Array;
  indices: Uint32Array;
}

function getOrCreateAccumStats(statsMap: Map<number, LayerAccumStats>, layer: number): LayerAccumStats {
  let st = statsMap.get(layer);
  if (!st) {
    st = {
      layer,
      vertCount: 0,
      indexCount: 0,
      polyCount: 0,
      xScore: 0,
      zScore: 0,
      crossBinsX: new Float64Array(CORRIDOR_BINS),
      crossBinsZ: new Float64Array(CORRIDOR_BINS),
    };
    statsMap.set(layer, st);
  }
  return st;
}

function accumulateBucketStats(
  bucket: TileBucket,
  statsMap: Map<number, LayerAccumStats>,
  centerXDb: number,
  centerYDb: number,
  coordScale: number,
  halfDieX: number,
  halfDieZ: number,
): void {
  const bLayers = bucket.boxLayers;
  const bCoords = bucket.boxCoords;
  for (let bi = 0; bi < bLayers.length; bi++) {
    const cOff = bi * 4;
    const st = getOrCreateAccumStats(statsMap, bLayers[bi]!);
    st.vertCount += 24;
    st.indexCount += 36;
    st.polyCount += 1;
    recordCorridorMetrics(
      st,
      bCoords[cOff]!,
      bCoords[cOff + 1]!,
      bCoords[cOff + 2]!,
      bCoords[cOff + 3]!,
      halfDieX,
      halfDieZ,
    );
  }
  for (const p of bucket.polys) {
    const st = getOrCreateAccumStats(statsMap, p.layer);
    st.vertCount += p.ring.length * 2 + p.sideCount * 4;
    st.indexCount += p.tris.length * 2 + p.sideCount * 6;
    st.polyCount += 1;
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinZ = Infinity;
    let rMaxZ = -Infinity;
    for (const pt of p.ring) {
      const nz = -pt.y;
      if (pt.x < rMinX) rMinX = pt.x;
      if (pt.x > rMaxX) rMaxX = pt.x;
      if (nz < rMinZ) rMinZ = nz;
      if (nz > rMaxZ) rMaxZ = nz;
    }
    recordCorridorMetrics(st, rMinX, rMaxX, rMinZ, rMaxZ, halfDieX, halfDieZ);
  }
  const sTemplates = bucket.stampTemplates;
  const sCoords = bucket.stampCoords;
  for (let si = 0; si < sTemplates.length; si++) {
    const templates = sTemplates[si]!;
    const cOff = si * 4;
    const originXDb = sCoords[cOff + 2]!;
    const originYDb = sCoords[cOff + 3]!;
    for (const [layer, tpl] of templates) {
      const st = getOrCreateAccumStats(statsMap, layer);
      st.vertCount += tpl.vertCount;
      st.indexCount += tpl.indexCount;
      st.polyCount += tpl.polyCount;
      const wx0 = (originXDb + tpl.minXDb - centerXDb) * coordScale;
      const wx1 = (originXDb + tpl.maxXDb - centerXDb) * coordScale;
      const wz0 = -(originYDb + tpl.maxYDb - centerYDb) * coordScale;
      const wz1 = -(originYDb + tpl.minYDb - centerYDb) * coordScale;
      recordCorridorMetrics(st, wx0, wx1, wz0, wz1, halfDieX, halfDieZ, tpl.polyCount);
    }
  }
}

function writeBucketToLayerTargets(
  bucket: TileBucket,
  targets: Map<number, LayerMeshTarget>,
  coordScale: number,
): void {
  const bLayers = bucket.boxLayers;
  const bCoords = bucket.boxCoords;
  for (let bi = 0; bi < bLayers.length; bi++) {
    const tb = targets.get(bLayers[bi]!);
    if (!tb) continue;
    const cOff = bi * 4;
    writeBoxToBuffers(
      tb.verts,
      tb.norms,
      tb.indices,
      tb.vCursor,
      tb.iCursor,
      bCoords[cOff]!,
      bCoords[cOff + 1]!,
      tb.yBot,
      tb.yTop,
      bCoords[cOff + 2]!,
      bCoords[cOff + 3]!,
    );
    tb.vCursor += 24;
    tb.iCursor += 36;
  }
  for (const p of bucket.polys) {
    const tb = targets.get(p.layer);
    if (!tb) continue;
    writeRingToBuffers(tb.verts, tb.norms, tb.indices, tb.vCursor, tb.iCursor, p.ring, p.tris, tb.yBot, tb.yTop);
    tb.vCursor += p.ring.length * 2 + p.sideCount * 4;
    tb.iCursor += p.tris.length * 2 + p.sideCount * 6;
  }
  const sTemplates = bucket.stampTemplates;
  const sCoords = bucket.stampCoords;
  for (let si = 0; si < sTemplates.length; si++) {
    const templates = sTemplates[si]!;
    const cOff = si * 4;
    const tx = sCoords[cOff]!;
    const tz = sCoords[cOff + 1]!;
    for (const [layer, tpl] of templates) {
      const tb = targets.get(layer);
      if (!tb || tb.vCursor + tpl.vertCount > tb.verts.length / 3) continue;
      const vBase = tb.vCursor;
      const dstVerts = tb.verts;
      const dstNorms = tb.norms;
      const dstIndices = tb.indices;
      const srcVerts = tpl.verts;
      const srcNorms = tpl.normals;
      const srcIndices = tpl.indices;
      const yBot = tb.yBot;
      const yScale = tb.yTop - yBot;

      let vo = vBase * 3;
      for (let k = 0; k < srcVerts.length; k += 3) {
        dstVerts[vo] = srcVerts[k]! * coordScale + tx;
        dstVerts[vo + 1] = yBot + srcVerts[k + 1]! * yScale;
        dstVerts[vo + 2] = srcVerts[k + 2]! * coordScale + tz;
        vo += 3;
      }
      dstNorms.set(srcNorms, vBase * 3);

      let io = tb.iCursor;
      for (let k = 0; k < srcIndices.length; k++) {
        dstIndices[io++] = vBase + srcIndices[k]!;
      }
      tb.vCursor += tpl.vertCount;
      tb.iCursor = io;
    }
  }
}

/**
 * Extracts a 3D GDSII base scene incrementally across a `16 x 16 = 256` tile grid using
 * `Incremental3dSceneCache`, re-extruding only tiles whose geometric hash changed and concatenating
 * cached per-tile typed-array buffers with rebased vertex indices.
 */
export function extractIncrementalTapeoutBaseScene(
  tapeout: TapeoutResult,
  cache: Incremental3dSceneCache,
  options?: TapeoutCadOverlayOptions,
): { scene: GdsiiCadScene; dirtyTiles: number; totalTiles: number } {
  const totalTiles = cache.totalTiles;
  const library: GdsiiLibrary = tapeout.library;
  if (library.structures.length === 0) {
    return { scene: { components: [], tour: null }, dirtyTiles: 0, totalTiles };
  }

  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }

  const topName = options?.topStructure ?? inferTopStructure(library) ?? tapeout.moduleName ?? "TOP";
  const topStruct = structMap.get(topName);
  if (!topStruct) {
    return { scene: { components: [], tour: null }, dirtyTiles: 0, totalTiles };
  }

  const bboxDb = computeTopStructBBoxDb(structMap, topName);
  if (!bboxDb || bboxDb.width <= 0 || bboxDb.height <= 0) {
    return { scene: { components: [], tour: null }, dirtyTiles: 0, totalTiles };
  }

  const dbUnitToUm = library.units.dbUnitInMeters > 0 ? library.units.dbUnitInMeters * 1e6 : 1e-3;
  const maxSpanUm = Math.max(bboxDb.width * dbUnitToUm, bboxDb.height * dbUnitToUm, 1e-6);
  const targetSpan = options?.targetSpanUnits ?? 20;
  const xyScale = targetSpan / maxSpanUm;
  const centerXDb = (bboxDb.minX + bboxDb.maxX) * 0.5;
  const centerYDb = (bboxDb.minY + bboxDb.maxY) * 0.5;
  const coordScale = dbUnitToUm * xyScale;
  const halfDieX = Math.max(1e-3, bboxDb.width * coordScale * 0.5);
  const halfDieZ = Math.max(1e-3, bboxDb.height * coordScale * 0.5);
  const maxPolygons = options?.maxPolygons ?? 55000;
  const includeSubstrate = options?.includeSubstrate !== false;

  const { templates: structTemplates, hashes: structHashes } = cache.getOrBuildStructTemplates(structMap, topName);
  const structHashInts = new Map<string, [number, number]>();
  for (const [sName, hHex] of structHashes) {
    const hi = parseInt(hHex.slice(0, 8), 16) >>> 0;
    const lo = parseInt(hHex.slice(8, 16), 16) >>> 0;
    structHashInts.set(sName, [hi, lo]);
  }
  const fnv32Name = fnv1a32;

  const dieSpanXDb = Math.max(1, bboxDb.width);
  const dieSpanYDb = Math.max(1, bboxDb.height);
  const tileIdxForDb = (cxDb: number, cyDb: number): number => {
    const tx = Math.max(
      0,
      Math.min(cache.gridCols - 1, Math.floor(((cxDb - bboxDb.minX) / dieSpanXDb) * cache.gridCols)),
    );
    const ty = Math.max(
      0,
      Math.min(cache.gridRows - 1, Math.floor(((cyDb - bboxDb.minY) / dieSpanYDb) * cache.gridRows)),
    );
    return ty * cache.gridCols + tx;
  };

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

  const tileBuckets: TileBucket[] = Array.from({ length: totalTiles }, () => ({
    boxLayers: [],
    boxCoords: [],
    polys: [],
    stampTemplates: [],
    stampCoords: [],
    presentLayers: new Set<number>(),
  }));
  const presentLayers = new Set<number>();
  let totalPolys = 0;

  const pushTopBoxDb = (layer: number, minXDb: number, maxXDb: number, minYDb: number, maxYDb: number) => {
    if (totalPolys >= maxPolygons) return;
    totalPolys += 1;
    const wx0 = (minXDb - centerXDb) * coordScale;
    const wx1 = (maxXDb - centerXDb) * coordScale;
    const wz0 = -(maxYDb - centerYDb) * coordScale;
    const wz1 = -(minYDb - centerYDb) * coordScale;
    const t = tileIdxForDb((minXDb + maxXDb) * 0.5, (minYDb + maxYDb) * 0.5);
    const b = tileBuckets[t]!;
    b.boxLayers.push(layer);
    b.boxCoords.push(wx0, wx1, wz0, wz1);
    b.presentLayers.add(layer);
    presentLayers.add(layer);
    const rawA = Math.imul(Math.imul(0x9e3779b1 ^ 1, 0x01000193) ^ (layer | 0), 0x01000193) ^ ((minXDb * 2) | 0);
    const rawB =
      Math.imul(Math.imul(0xc2b2ae35 ^ ((maxXDb * 2) | 0), 0x27d4eb2f) ^ ((minYDb * 2) | 0), 0x01000193) ^
      ((maxYDb * 2) | 0);
    accumTileHash(t, rawA, rawB);
  };

  const pushTopGeneralPolyDb = (layer: number, pts: readonly GdsiiPoint[]) => {
    if (totalPolys >= maxPolygons) return;
    const mapped: GdsiiPoint[] = new Array(pts.length);
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinY = Infinity;
    let rMaxY = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      const nx = (p.x - centerXDb) * coordScale;
      const ny = (p.y - centerYDb) * coordScale;
      mapped[i] = { x: nx, y: ny };
      if (p.x < rMinX) rMinX = p.x;
      if (p.x > rMaxX) rMaxX = p.x;
      if (p.y < rMinY) rMinY = p.y;
      if (p.y > rMaxY) rMaxY = p.y;
    }
    const ring = cleanSimpleRingLocal(mapped);
    if (ring.length < 3) return;
    const tris = triangulateCcwRing(ring);
    if (tris.length < 3) return;
    let sideCount = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-12) sideCount++;
    }
    totalPolys += 1;
    const t = tileIdxForDb((rMinX + rMaxX) * 0.5, (rMinY + rMaxY) * 0.5);
    const b = tileBuckets[t]!;
    b.polys.push({ layer, ring, tris, sideCount });
    b.presentLayers.add(layer);
    presentLayers.add(layer);
    let rawA = Math.imul(Math.imul(0x9e3779b1 ^ 2, 0x01000193) ^ (layer | 0), 0x01000193) ^ ring.length;
    let rawB = 0xc2b2ae35;
    for (let i = 0; i < ring.length; i++) {
      const pt = ring[i]!;
      rawA = Math.imul(rawA, 0x01000193) ^ ((pt.x * 1e4) | 0);
      rawB = Math.imul(rawB, 0x27d4eb2f) ^ ((pt.y * 1e4) | 0);
    }
    accumTileHash(t, rawA, rawB);
  };

  const addSrefStamp = (sname: string, originXDb: number, originYDb: number, reflectX: boolean) => {
    const pair = structTemplates.get(sname);
    if (!pair) return;
    const tplMap = reflectX ? pair.reflected : pair.normal;
    if (tplMap.size === 0) return;
    const tx = (originXDb - centerXDb) * coordScale;
    const tz = -(originYDb - centerYDb) * coordScale;
    let addedAny = false;
    let minCx = originXDb;
    let maxCx = originXDb;
    let minCy = originYDb;
    let maxCy = originYDb;
    let first = true;
    for (const [layer, tpl] of tplMap) {
      if (totalPolys >= maxPolygons) break;
      totalPolys += tpl.polyCount;
      presentLayers.add(layer);
      const x0 = originXDb + tpl.minXDb;
      const x1 = originXDb + tpl.maxXDb;
      const y0 = originYDb + tpl.minYDb;
      const y1 = originYDb + tpl.maxYDb;
      if (first) {
        minCx = x0;
        maxCx = x1;
        minCy = y0;
        maxCy = y1;
        first = false;
      } else {
        if (x0 < minCx) minCx = x0;
        if (x1 > maxCx) maxCx = x1;
        if (y0 < minCy) minCy = y0;
        if (y1 > maxCy) maxCy = y1;
      }
      addedAny = true;
    }
    if (addedAny) {
      const t = tileIdxForDb((minCx + maxCx) * 0.5, (minCy + maxCy) * 0.5);
      const b = tileBuckets[t]!;
      b.stampTemplates.push(tplMap);
      b.stampCoords.push(tx, tz, originXDb, originYDb);
      for (const layer of tplMap.keys()) b.presentLayers.add(layer);
      let hPair = structHashInts.get(sname);
      if (!hPair) {
        hPair = [fnv32Name(sname), 0x9e3779b9];
        structHashInts.set(sname, hPair);
      }
      const rawA =
        Math.imul(Math.imul(Math.imul(0x9e3779b1 ^ 3, 0x01000193) ^ hPair[0], 0x01000193) ^ hPair[1], 0x01000193) ^
        (reflectX ? 1 : 0);
      const rawB = Math.imul(0xc2b2ae35 ^ ((originXDb * 2) | 0), 0x27d4eb2f) ^ ((originYDb * 2) | 0);
      accumTileHash(t, rawA, rawB);
    }
  };

  const srefPolyCountCache = new Map<string, [number, number]>();
  const getSrefPolyCount = (sname: string, reflectX: boolean): number => {
    let counts = srefPolyCountCache.get(sname);
    if (!counts) {
      const pair = structTemplates.get(sname);
      let normCount = 0;
      let refCount = 0;
      if (pair) {
        for (const tpl of pair.normal.values()) normCount += tpl.polyCount;
        for (const tpl of pair.reflected.values()) refCount += tpl.polyCount;
      }
      counts = [normCount, refCount];
      srefPolyCountCache.set(sname, counts);
    }
    return reflectX ? counts[1] : counts[0];
  };

  emitFairlyBudgetedTopElements(topStruct, structMap, tapeout, maxPolygons, getSrefPolyCount, {
    getTotalPolys: () => totalPolys,
    pushTopBoxDb,
    pushTopGeneralPolyDb,
    addSrefStamp,
  });

  if (presentLayers.size === 0) {
    return { scene: { components: [], tour: null }, dirtyTiles: 0, totalTiles };
  }

  const orderedMeta = [...presentLayers]
    .map((layer) => ({ layer, mat: resolveOpticalLayerMaterial(layer) }))
    .sort((a, b) => a.mat.zMinUm - b.mat.zMinUm || a.layer - b.layer);

  let minZUm = Infinity;
  for (const entry of orderedMeta) {
    if (entry.mat.zMinUm < minZUm) minZUm = entry.mat.zMinUm;
  }
  const defaultZExaggeration = Math.max(1, Math.min(3.5, maxSpanUm / 70));
  const zScale = xyScale * (options?.zExaggeration ?? defaultZExaggeration);

  const layerYBounds = new Map<
    number,
    { yBot: number; yTop: number; mat: ReturnType<typeof resolveOpticalLayerMaterial> }
  >();
  let stackMinY = Infinity;
  let stackMaxY = -Infinity;
  for (const entry of orderedMeta) {
    const yBot = entry.mat.zMinUm * zScale;
    const yTop = yBot + Math.max(0.008, entry.mat.thicknessUm * zScale);
    if (yBot < stackMinY) stackMinY = yBot;
    if (yTop > stackMaxY) stackMaxY = yTop;
    layerYBounds.set(entry.layer, { yBot, yTop, mat: entry.mat });
  }

  const globalKey = new Hasher64()
    .mixString(topName)
    .mixNumber(tapeout.placement.dieWidthDb)
    .mixNumber(tapeout.placement.dieHeightDb)
    .mixNumber(bboxDb.minX)
    .mixNumber(bboxDb.maxX)
    .mixNumber(bboxDb.minY)
    .mixNumber(bboxDb.maxY)
    .mixNumber(maxPolygons)
    .mixNumber(targetSpan)
    .mixNumber(zScale)
    .mixNumber(coordScale)
    .mixBoolean(includeSubstrate)
    .digestHex();

  const globalMismatch = !cache.isGlobalMatch(globalKey);
  if (globalMismatch) {
    let substrateComp: GdsiiCadComponent | null = null;
    if (includeSubstrate) {
      const halfW = bboxDb.width * coordScale * 0.53;
      const halfH = bboxDb.height * coordScale * 0.53;
      const subTop = minZUm * zScale - 0.02;
      const subBot = subTop - Math.max(0.25, targetSpan * 0.02);
      const subVerts = new Float32Array(24 * 3);
      const subNorms = new Float32Array(24 * 3);
      const subIndices = new Uint32Array(36);
      writeBoxToBuffers(subVerts, subNorms, subIndices, 0, 0, -halfW, halfW, subBot, subTop, -halfH, halfH);
      substrateComp = {
        name: "Silicon_Substrate",
        cad: { uri: `gdsii://${topName}/substrate`, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        proceduralMesh: {
          vertices: subVerts as unknown as number[],
          indices: subIndices as unknown as number[],
          normals: subNorms as unknown as number[],
          color: [0.06, 0.09, 0.16, 1.0],
          material: "Silicon_Wafer",
        },
        shapeType: "gdsii_substrate",
      };
    }
    cache.setGlobalKey(globalKey, substrateComp);
  }

  const tileHashes = new Array<string>(totalTiles);
  const dirtyMask = new Uint8Array(totalTiles);
  let dirtyTiles = 0;
  for (let t = 0; t < totalTiles; t++) {
    const tileHash = `${tileCount[t]!.toString(16)}:${tileXor1[t]!.toString(16)}:${tileXor2[t]!.toString(16)}:${tileSum1[t]!.toString(16)}:${tileSum2[t]!.toString(16)}`;
    tileHashes[t] = tileHash;
    if (globalMismatch || cache.getTileHash(t) !== tileHash) {
      dirtyMask[t] = 1;
      dirtyTiles++;
    }
  }

  // Direct single-buffer fast path only when an already-populated cache dirties a massive fraction of tiles
  if (!globalMismatch && totalPolys > 25000 && dirtyTiles > 160) {
    const sub = cache.getSubstrate();
    cache.reset();

    const directStats = new Map<number, LayerAccumStats>();
    for (let t = 0; t < totalTiles; t++) {
      accumulateBucketStats(tileBuckets[t]!, directStats, centerXDb, centerYDb, coordScale, halfDieX, halfDieZ);
    }

    const components: GdsiiCadComponent[] = [];
    if (includeSubstrate && sub) {
      components.push(sub);
    }

    const directOutByLayer = new Map<number, LayerMeshTarget>();
    const orderedOutputs: OrderedLayerTourMeta[] = [];
    let directTotalPolys = 0;

    for (const entry of orderedMeta) {
      const st = directStats.get(entry.layer);
      if (!st || st.indexCount === 0) continue;
      directTotalPolys += st.polyCount;
      const yb = layerYBounds.get(entry.layer)!;
      directOutByLayer.set(entry.layer, {
        yBot: yb.yBot,
        yTop: yb.yTop,
        vCursor: 0,
        iCursor: 0,
        verts: new Float32Array(st.vertCount * 3),
        norms: new Float32Array(st.vertCount * 3),
        indices: new Uint32Array(st.indexCount),
      });
    }

    for (let t = 0; t < totalTiles; t++) {
      writeBucketToLayerTargets(tileBuckets[t]!, directOutByLayer, coordScale);
    }

    for (const entry of orderedMeta) {
      const tb = directOutByLayer.get(entry.layer);
      if (!tb) continue;
      const componentName = `L${entry.layer}_${entry.mat.name}`;
      orderedOutputs.push({
        layer: entry.layer,
        componentName,
        mat: entry.mat,
        yBot: tb.yBot,
        yTop: tb.yTop,
      });
      components.push({
        name: componentName,
        cad: {
          uri: `gdsii://${topName}/layer/${entry.layer}`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: tb.verts as unknown as number[],
          indices: tb.indices as unknown as number[],
          normals: tb.norms as unknown as number[],
          color: [entry.mat.baseRgb[0], entry.mat.baseRgb[1], entry.mat.baseRgb[2], entry.mat.opacity],
          material: entry.mat.name,
        },
        shapeType: "gdsii_layer",
      });
    }

    if (!Number.isFinite(stackMinY) || !Number.isFinite(stackMaxY) || orderedOutputs.length === 0) {
      return { scene: { components, tour: null }, dirtyTiles, totalTiles };
    }

    const tour = buildBaseGdsiiCameraTour(
      topName,
      bboxDb,
      dbUnitToUm,
      halfDieX,
      halfDieZ,
      stackMinY,
      stackMaxY,
      directTotalPolys,
      orderedOutputs,
      directStats,
    );

    return { scene: { components, tour }, dirtyTiles, totalTiles };
  }

  for (let t = 0; t < totalTiles; t++) {
    if (dirtyMask[t] !== 1) continue;
    const bucket = tileBuckets[t]!;
    const tileHash = tileHashes[t]!;
    if (bucket.boxLayers.length === 0 && bucket.polys.length === 0 && bucket.stampTemplates.length === 0) {
      cache.setTileCache(t, tileHash, new Map());
      continue;
    }

    const tileStats = new Map<number, LayerAccumStats>();
    accumulateBucketStats(bucket, tileStats, centerXDb, centerYDb, coordScale, halfDieX, halfDieZ);

    const tileTargets = new Map<number, LayerMeshTarget & { mesh: CachedTileLayerMesh }>();
    for (const [layer, st] of tileStats) {
      if (st.indexCount === 0) continue;
      const yb = layerYBounds.get(layer)!;
      const verts = new Float32Array(st.vertCount * 3);
      const norms = new Float32Array(st.vertCount * 3);
      const indices = new Uint32Array(st.indexCount);
      tileTargets.set(layer, {
        yBot: yb.yBot,
        yTop: yb.yTop,
        vCursor: 0,
        iCursor: 0,
        verts,
        norms,
        indices,
        mesh: {
          layer,
          verts,
          norms,
          indices,
          vertCount: st.vertCount,
          indexCount: st.indexCount,
          polyCount: st.polyCount,
          xScore: st.xScore,
          zScore: st.zScore,
          crossBinsX: st.crossBinsX,
          crossBinsZ: st.crossBinsZ,
        },
      });
    }

    writeBucketToLayerTargets(bucket, tileTargets, coordScale);

    const cachedMap = new Map<number, CachedTileLayerMesh>();
    for (const [layer, tb] of tileTargets) {
      cachedMap.set(layer, tb.mesh);
    }
    cache.setTileCache(t, tileHash, cachedMap);
  }

  // Merge clean + dirty cached tile buffers per layer
  const components: GdsiiCadComponent[] = [];
  const sub = cache.getSubstrate();
  if (includeSubstrate && sub) {
    components.push(sub);
  }

  const mergedStats = new Map<number, LayerAccumStats>();
  const tileMeshesByLayer = new Map<number, CachedTileLayerMesh[]>();

  for (let t = 0; t < totalTiles; t++) {
    const tLayers = cache.getTileLayers(t);
    for (const [layer, tm] of tLayers) {
      if (tm.indexCount === 0) continue;
      const st = getOrCreateAccumStats(mergedStats, layer);
      st.vertCount += tm.vertCount;
      st.indexCount += tm.indexCount;
      st.polyCount += tm.polyCount;
      st.xScore += tm.xScore;
      st.zScore += tm.zScore;
      for (let b = 0; b < CORRIDOR_BINS; b++) {
        st.crossBinsX[b] = st.crossBinsX[b]! + tm.crossBinsX[b]!;
        st.crossBinsZ[b] = st.crossBinsZ[b]! + tm.crossBinsZ[b]!;
      }
      let arr = tileMeshesByLayer.get(layer);
      if (!arr) {
        arr = [];
        tileMeshesByLayer.set(layer, arr);
      }
      arr.push(tm);
    }
  }

  const orderedOutputs: OrderedLayerTourMeta[] = [];
  let mergedTotalPolys = 0;

  for (const entry of orderedMeta) {
    const tilesForLayer = tileMeshesByLayer.get(entry.layer);
    const st = mergedStats.get(entry.layer);
    if (!tilesForLayer || !st || st.indexCount === 0) continue;

    mergedTotalPolys += st.polyCount;
    const verts = new Float32Array(st.vertCount * 3);
    const norms = new Float32Array(st.vertCount * 3);
    const indices = new Uint32Array(st.indexCount);

    let vCursor = 0;
    let iCursor = 0;
    for (let ti = 0; ti < tilesForLayer.length; ti++) {
      const tm = tilesForLayer[ti]!;
      verts.set(tm.verts, vCursor * 3);
      norms.set(tm.norms, vCursor * 3);
      const srcIdx = tm.indices;
      for (let k = 0; k < srcIdx.length; k++) {
        indices[iCursor++] = vCursor + srcIdx[k]!;
      }
      vCursor += tm.vertCount;
    }

    const yb = layerYBounds.get(entry.layer)!;
    const componentName = `L${entry.layer}_${entry.mat.name}`;
    orderedOutputs.push({
      layer: entry.layer,
      componentName,
      mat: entry.mat,
      yBot: yb.yBot,
      yTop: yb.yTop,
    });

    components.push({
      name: componentName,
      cad: {
        uri: `gdsii://${topName}/layer/${entry.layer}`,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      proceduralMesh: {
        vertices: verts as unknown as number[],
        indices: indices as unknown as number[],
        normals: norms as unknown as number[],
        color: [entry.mat.baseRgb[0], entry.mat.baseRgb[1], entry.mat.baseRgb[2], entry.mat.opacity],
        material: entry.mat.name,
      },
      shapeType: "gdsii_layer",
    });
  }

  if (!Number.isFinite(stackMinY) || !Number.isFinite(stackMaxY) || orderedOutputs.length === 0) {
    return { scene: { components, tour: null }, dirtyTiles, totalTiles };
  }

  const tour = buildBaseGdsiiCameraTour(
    topName,
    bboxDb,
    dbUnitToUm,
    halfDieX,
    halfDieZ,
    stackMinY,
    stackMaxY,
    mergedTotalPolys,
    orderedOutputs,
    mergedStats,
  );

  return { scene: { components, tour }, dirtyTiles, totalTiles };
}
