// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiPoint, resolveOpticalLayerMaterial } from "@modelscript/gdsii";
import type { GdsiiCadExtractOptions, GdsiiCadScene } from "@modelscript/gdsii/cad";

export interface TapeoutCadOverlayOptions extends GdsiiCadExtractOptions {
  /** Include elevated 3D thermal heatmap surface above die stack when `thermal` is provided (default: true). */
  includeThermal?: boolean | undefined;
  /** Include glowing critical timing path pillars and spans when `sta` is provided (default: true). */
  includeCriticalPath?: boolean | undefined;
  /** Optional pre-extracted base 3D die scene from `extractFastTapeoutBaseScene` to skip re-extruding GDSII layers on STA/overlay updates. */
  precomputedBaseScene?: GdsiiCadScene | undefined;
}

export interface MeshAccumulator {
  vertices: number[];
  indices: number[];
  normals: number[];
  vertexColors?: number[] | undefined;
}

export interface LocalLayerTemplate {
  layer: number;
  verts: Float32Array; // (xDb, yFrac in {0, 1}, -yDb)
  normals: Float32Array;
  indices: Uint32Array;
  vertCount: number;
  indexCount: number;
  polyCount: number;
  minXDb: number;
  maxXDb: number;
  minYDb: number;
  maxYDb: number;
}

export interface StructureTemplatePair {
  normal: Map<number, LocalLayerTemplate>;
  reflected: Map<number, LocalLayerTemplate>;
}

export interface TopPolyItem {
  layer: number;
  ring: GdsiiPoint[];
  tris: number[];
  sideCount: number;
}

export interface LayerAccumStats {
  layer: number;
  vertCount: number;
  indexCount: number;
  polyCount: number;
  xScore: number;
  zScore: number;
  crossBinsX: Float64Array; // world Z distribution for X-axis corridors
  crossBinsZ: Float64Array; // world X distribution for Z-axis corridors
}

export interface LayerOutputBuffers {
  layer: number;
  componentName: string;
  mat: ReturnType<typeof resolveOpticalLayerMaterial>;
  yBot: number;
  yTop: number;
  verts: Float32Array;
  norms: Float32Array;
  indices: Uint32Array;
  vCursor: number;
  iCursor: number;
}

export interface OrderedLayerTourMeta {
  layer: number;
  componentName: string;
  mat: ReturnType<typeof resolveOpticalLayerMaterial>;
  yBot: number;
  yTop: number;
}

export interface CachedTileLayerMesh {
  layer: number;
  verts: Float32Array;
  norms: Float32Array;
  indices: Uint32Array;
  vertCount: number;
  indexCount: number;
  polyCount: number;
  xScore: number;
  zScore: number;
  crossBinsX: Float64Array;
  crossBinsZ: Float64Array;
}

export const CORRIDOR_BINS = 32;
