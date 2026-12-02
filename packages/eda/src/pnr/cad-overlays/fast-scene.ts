// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  resolveOpticalLayerMaterial,
  type GdsiiLibrary,
  type GdsiiPoint,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import { inferTopStructure, type GdsiiCadComponent, type GdsiiCadScene } from "@modelscript/gdsii/cad";
import type { TapeoutResult } from "../tapeout.js";
import { emitFairlyBudgetedTopElements } from "./budget-emit.js";
import {
  buildStructureLayerTemplates,
  cleanSimpleRingLocal,
  computeTopStructBBoxDb,
  recordCorridorMetrics,
  triangulateCcwRing,
  writeBoxToBuffers,
  writeRingToBuffers,
} from "./geometry.js";
import { buildBaseGdsiiCameraTour } from "./tour.js";
import {
  CORRIDOR_BINS,
  type LayerAccumStats,
  type LayerOutputBuffers,
  type LocalLayerTemplate,
  type StructureTemplatePair,
  type TapeoutCadOverlayOptions,
  type TopPolyItem,
} from "./types.js";

/**
 * High-speed pre-triangulated and typed-array-backed 3D base scene extractor for cleanroom tapeout GDSII.
 * Pre-triangulates each unique GDSII structure once per layer, pre-counts per-layer geometry across
 * cells/fillers/IO pads/routing, and stamps directly into pre-allocated Float32Array/Uint32Array buffers.
 */
const fastStructTemplateCache = new WeakMap<GdsiiStructure, StructureTemplatePair>();

export function extractFastTapeoutBaseScene(tapeout: TapeoutResult, options?: TapeoutCadOverlayOptions): GdsiiCadScene {
  const library: GdsiiLibrary = tapeout.library;
  if (library.structures.length === 0) return { components: [], tour: null };

  const structMap = new Map<string, GdsiiStructure>();
  for (const s of library.structures) {
    structMap.set(s.name, s);
  }

  const topName = options?.topStructure ?? inferTopStructure(library) ?? tapeout.moduleName ?? "TOP";
  const topStruct = structMap.get(topName);
  if (!topStruct) return { components: [], tour: null };

  const bboxDb = computeTopStructBBoxDb(structMap, topName);
  if (!bboxDb || bboxDb.width <= 0 || bboxDb.height <= 0) return { components: [], tour: null };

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

  // Pre-triangulate each unique child structure once per layer (both normal and reflectX variants)
  const structTemplates = new Map<string, StructureTemplatePair>();
  for (const s of library.structures) {
    if (s.name === topName) continue;
    let pair = fastStructTemplateCache.get(s);
    if (!pair) {
      pair = {
        normal: buildStructureLayerTemplates(s, false),
        reflected: buildStructureLayerTemplates(s, true),
      };
      fastStructTemplateCache.set(s, pair);
    }
    structTemplates.set(s.name, pair);
  }

  const layerStats = new Map<number, LayerAccumStats>();
  const fastLayerStats: Array<LayerAccumStats | undefined> = new Array(32);
  const getOrCreateLayerStats = (layer: number): LayerAccumStats => {
    if (layer >= 0 && layer < 32) {
      const hit = fastLayerStats[layer];
      if (hit) return hit;
    }
    let st = layerStats.get(layer);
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
      layerStats.set(layer, st);
      if (layer >= 0 && layer < 32) fastLayerStats[layer] = st;
    }
    return st;
  };

  const recordBoundsForCorridor = (
    st: LayerAccumStats,
    wx0: number,
    wx1: number,
    wz0: number,
    wz1: number,
    countWeight = 1,
  ): void => {
    recordCorridorMetrics(st, wx0, wx1, wz0, wz1, halfDieX, halfDieZ, countWeight);
  };

  // Pass 1: Pre-count total vertices and indices across top-level elements & placed instances
  const topBoxLayers: number[] = [];
  const topBoxCoords: number[] = [];
  const topPolys: TopPolyItem[] = [];
  const srefTemplates: Array<Map<number, LocalLayerTemplate>> = [];
  const srefCoords: number[] = [];
  let totalPolys = 0;

  const pushTopBoxDb = (layer: number, minXDb: number, maxXDb: number, minYDb: number, maxYDb: number) => {
    if (totalPolys >= maxPolygons) return;
    totalPolys += 1;
    const wx0 = (minXDb - centerXDb) * coordScale;
    const wx1 = (maxXDb - centerXDb) * coordScale;
    const wz0 = -(maxYDb - centerYDb) * coordScale;
    const wz1 = -(minYDb - centerYDb) * coordScale;
    topBoxLayers.push(layer);
    topBoxCoords.push(wx0, wx1, wz0, wz1);
    const st = getOrCreateLayerStats(layer);
    st.vertCount += 24;
    st.indexCount += 36;
    st.polyCount += 1;
    recordBoundsForCorridor(st, wx0, wx1, wz0, wz1);
  };

  const pushTopGeneralPolyDb = (layer: number, pts: readonly GdsiiPoint[]) => {
    if (totalPolys >= maxPolygons) return;
    const mapped: GdsiiPoint[] = new Array(pts.length);
    let rMinX = Infinity;
    let rMaxX = -Infinity;
    let rMinZ = Infinity;
    let rMaxZ = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!;
      const nx = (p.x - centerXDb) * coordScale;
      const ny = (p.y - centerYDb) * coordScale;
      const nz = -ny;
      mapped[i] = { x: nx, y: ny };
      if (nx < rMinX) rMinX = nx;
      if (nx > rMaxX) rMaxX = nx;
      if (nz < rMinZ) rMinZ = nz;
      if (nz > rMaxZ) rMaxZ = nz;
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
    topPolys.push({ layer, ring, tris, sideCount });
    const st = getOrCreateLayerStats(layer);
    st.vertCount += ring.length * 2 + sideCount * 4;
    st.indexCount += tris.length * 2 + sideCount * 6;
    st.polyCount += 1;
    recordBoundsForCorridor(st, rMinX, rMaxX, rMinZ, rMaxZ);
  };

  const addSrefStamp = (sname: string, originXDb: number, originYDb: number, reflectX: boolean) => {
    const pair = structTemplates.get(sname);
    if (!pair) return;
    const tplMap = reflectX ? pair.reflected : pair.normal;
    if (tplMap.size === 0) return;
    const tx = (originXDb - centerXDb) * coordScale;
    const tz = -(originYDb - centerYDb) * coordScale;
    let addedAny = false;
    for (const [layer, tpl] of tplMap) {
      if (totalPolys >= maxPolygons) break;
      totalPolys += tpl.polyCount;
      const st = getOrCreateLayerStats(layer);
      st.vertCount += tpl.vertCount;
      st.indexCount += tpl.indexCount;
      st.polyCount += tpl.polyCount;
      const wx0 = (originXDb + tpl.minXDb - centerXDb) * coordScale;
      const wx1 = (originXDb + tpl.maxXDb - centerXDb) * coordScale;
      const wz0 = -(originYDb + tpl.maxYDb - centerYDb) * coordScale;
      const wz1 = -(originYDb + tpl.minYDb - centerYDb) * coordScale;
      recordBoundsForCorridor(st, wx0, wx1, wz0, wz1, tpl.polyCount);
      addedAny = true;
    }
    if (addedAny) {
      srefTemplates.push(tplMap);
      srefCoords.push(tx, tz);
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

  if (layerStats.size === 0) return { components: [], tour: null };

  const layerEntries = [...layerStats.values()]
    .filter((st) => st.indexCount > 0)
    .map((st) => ({
      stats: st,
      mat: resolveOpticalLayerMaterial(st.layer),
    }))
    .sort((a, b) => a.mat.zMinUm - b.mat.zMinUm || a.stats.layer - b.stats.layer);

  if (layerEntries.length === 0) return { components: [], tour: null };

  let minZUm = Infinity;
  for (const entry of layerEntries) {
    if (entry.mat.zMinUm < minZUm) minZUm = entry.mat.zMinUm;
  }
  const defaultZExaggeration = Math.max(1, Math.min(3.5, maxSpanUm / 70));
  const zScale = xyScale * (options?.zExaggeration ?? defaultZExaggeration);

  const components: GdsiiCadComponent[] = [];

  if (options?.includeSubstrate !== false) {
    const halfW = bboxDb.width * coordScale * 0.53;
    const halfH = bboxDb.height * coordScale * 0.53;
    const subTop = minZUm * zScale - 0.02;
    const subBot = subTop - Math.max(0.25, targetSpan * 0.02);
    const subVerts = new Float32Array(24 * 3);
    const subNorms = new Float32Array(24 * 3);
    const subIndices = new Uint32Array(36);
    writeBoxToBuffers(subVerts, subNorms, subIndices, 0, 0, -halfW, halfW, subBot, subTop, -halfH, halfH);
    components.push({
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
    });
  }

  // Pre-allocate exact typed-array buffers per layer
  const outByLayer = new Map<number, LayerOutputBuffers>();
  const fastOutByLayer: Array<LayerOutputBuffers | undefined> = new Array(32);
  const orderedOutputs: LayerOutputBuffers[] = [];
  let stackMinY = Infinity;
  let stackMaxY = -Infinity;

  for (const entry of layerEntries) {
    const { stats, mat } = entry;
    const yBot = mat.zMinUm * zScale;
    const yTop = yBot + Math.max(0.008, mat.thicknessUm * zScale);
    if (yBot < stackMinY) stackMinY = yBot;
    if (yTop > stackMaxY) stackMaxY = yTop;

    const buf: LayerOutputBuffers = {
      layer: stats.layer,
      componentName: `L${stats.layer}_${mat.name}`,
      mat,
      yBot,
      yTop,
      verts: new Float32Array(stats.vertCount * 3),
      norms: new Float32Array(stats.vertCount * 3),
      indices: new Uint32Array(stats.indexCount),
      vCursor: 0,
      iCursor: 0,
    };
    outByLayer.set(stats.layer, buf);
    if (stats.layer >= 0 && stats.layer < 32) fastOutByLayer[stats.layer] = buf;
    orderedOutputs.push(buf);
  }

  // Pass 2: Stamp directly into pre-allocated typed arrays
  for (let i = 0; i < topBoxLayers.length; i++) {
    const lyr = topBoxLayers[i]!;
    const out = lyr >= 0 && lyr < 32 ? fastOutByLayer[lyr] : outByLayer.get(lyr);
    if (!out) continue;
    const cOff = i * 4;
    writeBoxToBuffers(
      out.verts,
      out.norms,
      out.indices,
      out.vCursor,
      out.iCursor,
      topBoxCoords[cOff]!,
      topBoxCoords[cOff + 1]!,
      out.yBot,
      out.yTop,
      topBoxCoords[cOff + 2]!,
      topBoxCoords[cOff + 3]!,
    );
    out.vCursor += 24;
    out.iCursor += 36;
  }

  for (let i = 0; i < topPolys.length; i++) {
    const p = topPolys[i]!;
    const out = p.layer >= 0 && p.layer < 32 ? fastOutByLayer[p.layer] : outByLayer.get(p.layer);
    if (!out) continue;
    writeRingToBuffers(out.verts, out.norms, out.indices, out.vCursor, out.iCursor, p.ring, p.tris, out.yBot, out.yTop);
    out.vCursor += p.ring.length * 2 + p.sideCount * 4;
    out.iCursor += p.tris.length * 2 + p.sideCount * 6;
  }

  for (let s = 0; s < srefTemplates.length; s++) {
    const templates = srefTemplates[s]!;
    const tx = srefCoords[s * 2]!;
    const tz = srefCoords[s * 2 + 1]!;
    for (const [layer, tpl] of templates) {
      const out = layer >= 0 && layer < 32 ? fastOutByLayer[layer] : outByLayer.get(layer);
      if (!out || out.vCursor + tpl.vertCount > out.verts.length / 3) continue;

      const vBase = out.vCursor;
      const dstVerts = out.verts;
      const dstNorms = out.norms;
      const dstIndices = out.indices;
      const srcVerts = tpl.verts;
      const srcNorms = tpl.normals;
      const srcIndices = tpl.indices;
      const yBot = out.yBot;
      const yScale = out.yTop - yBot;

      let vo = vBase * 3;
      const srcVertLen = srcVerts.length;
      for (let k = 0; k < srcVertLen; k += 3) {
        dstVerts[vo] = srcVerts[k]! * coordScale + tx;
        dstVerts[vo + 1] = yBot + srcVerts[k + 1]! * yScale;
        dstVerts[vo + 2] = srcVerts[k + 2]! * coordScale + tz;
        vo += 3;
      }

      dstNorms.set(srcNorms, vBase * 3);

      let io = out.iCursor;
      const idxLen = srcIndices.length;
      for (let k = 0; k < idxLen; k++) {
        dstIndices[io++] = vBase + srcIndices[k]!;
      }

      out.vCursor += tpl.vertCount;
      out.iCursor = io;
    }
  }

  for (const out of orderedOutputs) {
    if (out.iCursor === 0) continue;
    const verts = out.vCursor * 3 === out.verts.length ? out.verts : out.verts.subarray(0, out.vCursor * 3);
    const norms = out.vCursor * 3 === out.norms.length ? out.norms : out.norms.subarray(0, out.vCursor * 3);
    const indices = out.iCursor === out.indices.length ? out.indices : out.indices.subarray(0, out.iCursor);

    components.push({
      name: out.componentName,
      cad: {
        uri: `gdsii://${topName}/layer/${out.layer}`,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      proceduralMesh: {
        vertices: verts as unknown as number[],
        indices: indices as unknown as number[],
        normals: norms as unknown as number[],
        color: [out.mat.baseRgb[0], out.mat.baseRgb[1], out.mat.baseRgb[2], out.mat.opacity],
        material: out.mat.name,
      },
      shapeType: "gdsii_layer",
    });
  }

  if (!Number.isFinite(stackMinY) || !Number.isFinite(stackMaxY) || orderedOutputs.length === 0) {
    return { components, tour: null };
  }

  const tour = buildBaseGdsiiCameraTour(
    topName,
    bboxDb,
    dbUnitToUm,
    halfDieX,
    halfDieZ,
    stackMinY,
    stackMaxY,
    totalPolys,
    orderedOutputs,
    layerStats,
  );

  return { components, tour };
}
