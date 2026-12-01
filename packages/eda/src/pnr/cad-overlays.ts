// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  resolveOpticalLayerMaterial,
  type GdsiiElement,
  type GdsiiLibrary,
  type GdsiiPoint,
  type GdsiiStructure,
} from "@modelscript/gdsii";
import {
  expandPathToPolygon,
  inferTopStructure,
  polygonSignedArea,
  type GdsiiBBox,
  type GdsiiCadComponent,
  type GdsiiCadExtractOptions,
  type GdsiiCadScene,
  type GdsiiCameraTour,
  type GdsiiCameraTourStop,
} from "@modelscript/gdsii/cad";
import { Hasher64 } from "../incremental/hash.js";
import type { ElectroThermalResult } from "../signoff/electro-thermal.js";
import type { AffineStaResult } from "../sta/affine-sta.js";
import { getPlacedPinPosition, type PlacedCellInstance } from "./floorplan-place.js";
import type { TapeoutResult } from "./tapeout.js";

export interface TapeoutCadOverlayOptions extends GdsiiCadExtractOptions {
  /** Include elevated 3D thermal heatmap surface above die stack when `thermal` is provided (default: true). */
  includeThermal?: boolean | undefined;
  /** Include glowing critical timing path pillars and spans when `sta` is provided (default: true). */
  includeCriticalPath?: boolean | undefined;
  /** Optional pre-extracted base 3D die scene from `extractFastTapeoutBaseScene` to skip re-extruding GDSII layers on STA/overlay updates. */
  precomputedBaseScene?: GdsiiCadScene | undefined;
}

interface MeshAccumulator {
  vertices: number[];
  indices: number[];
  normals: number[];
  vertexColors?: number[] | undefined;
}

const THERMAL_RAMP_STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [0.08, 0.28, 0.95], // cool blue
  [0.05, 0.78, 0.92], // cyan
  [0.15, 0.85, 0.35], // emerald
  [0.98, 0.88, 0.12], // amber-yellow
  [0.98, 0.16, 0.1], // hotspot red
];

/** Maps normalized thermal intensity `t in [0, 1]` to a continuous blue -> cyan -> green -> yellow -> red RGB ramp. */
export function thermalRampRgb(t: number): [number, number, number] {
  const u = Math.max(0, Math.min(1, t));
  const scaled = u * (THERMAL_RAMP_STOPS.length - 1);
  const i0 = Math.min(THERMAL_RAMP_STOPS.length - 2, Math.floor(scaled));
  const frac = scaled - i0;
  const c0 = THERMAL_RAMP_STOPS[i0]!;
  const c1 = THERMAL_RAMP_STOPS[i0 + 1]!;
  return [c0[0] + (c1[0] - c0[0]) * frac, c0[1] + (c1[1] - c0[1]) * frac, c0[2] + (c1[2] - c0[2]) * frac];
}

function writeThermalBoxColors(colors: Float32Array, vStart: number, t: number): void {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const scaled = u * (THERMAL_RAMP_STOPS.length - 1);
  const i0 = Math.min(THERMAL_RAMP_STOPS.length - 2, Math.floor(scaled));
  const frac = scaled - i0;
  const c0 = THERMAL_RAMP_STOPS[i0]!;
  const c1 = THERMAL_RAMP_STOPS[i0 + 1]!;
  const r = c0[0] + (c1[0] - c0[0]) * frac;
  const g = c0[1] + (c1[1] - c0[1]) * frac;
  const b = c0[2] + (c1[2] - c0[2]) * frac;
  let off = vStart * 3;
  for (let k = 0; k < 24; k++) {
    colors[off] = r;
    colors[off + 1] = g;
    colors[off + 2] = b;
    off += 3;
  }
}

function appendBoxMesh(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  rgb?: [number, number, number],
): void {
  const lx = Math.min(x0, x1);
  const hx = Math.max(x0, x1);
  const ly = Math.min(y0, y1);
  const hy = Math.max(y0, y1);
  const lz = Math.min(z0, z1);
  const hz = Math.max(z0, z1);
  const b = acc.vertices.length / 3;

  // +Y top
  acc.vertices.push(lx, hy, lz, lx, hy, hz, hx, hy, hz, hx, hy, lz);
  acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
  acc.indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  // -Y bottom
  const b1 = b + 4;
  acc.vertices.push(lx, ly, lz, hx, ly, lz, hx, ly, hz, lx, ly, hz);
  acc.normals.push(0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0);
  acc.indices.push(b1, b1 + 1, b1 + 2, b1, b1 + 2, b1 + 3);
  // +Z front
  const b2 = b + 8;
  acc.vertices.push(lx, ly, hz, hx, ly, hz, hx, hy, hz, lx, hy, hz);
  acc.normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
  acc.indices.push(b2, b2 + 1, b2 + 2, b2, b2 + 2, b2 + 3);
  // -Z back
  const b3 = b + 12;
  acc.vertices.push(hx, ly, lz, lx, ly, lz, lx, hy, lz, hx, hy, lz);
  acc.normals.push(0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1);
  acc.indices.push(b3, b3 + 1, b3 + 2, b3, b3 + 2, b3 + 3);
  // +X right
  const b4 = b + 16;
  acc.vertices.push(hx, ly, hz, hx, ly, lz, hx, hy, lz, hx, hy, hz);
  acc.normals.push(1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0);
  acc.indices.push(b4, b4 + 1, b4 + 2, b4, b4 + 2, b4 + 3);
  // -X left
  const b5 = b + 20;
  acc.vertices.push(lx, ly, lz, lx, ly, hz, lx, hy, hz, lx, hy, lz);
  acc.normals.push(-1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0);
  acc.indices.push(b5, b5 + 1, b5 + 2, b5, b5 + 2, b5 + 3);

  if (rgb && acc.vertexColors) {
    for (let k = 0; k < 24; k++) {
      acc.vertexColors.push(rgb[0], rgb[1], rgb[2]);
    }
  }
}

// ============================================================================
// Fast Pre-Triangulated / Zero-Allocation Typed-Array 3D Scene Extraction
// ============================================================================

interface LocalLayerTemplate {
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

interface StructureTemplatePair {
  normal: Map<number, LocalLayerTemplate>;
  reflected: Map<number, LocalLayerTemplate>;
}

interface TopPolyItem {
  layer: number;
  ring: GdsiiPoint[];
  tris: number[];
  sideCount: number;
}

interface LayerAccumStats {
  layer: number;
  vertCount: number;
  indexCount: number;
  polyCount: number;
  xScore: number;
  zScore: number;
  crossBinsX: Float64Array; // world Z distribution for X-axis corridors
  crossBinsZ: Float64Array; // world X distribution for Z-axis corridors
}

interface LayerOutputBuffers {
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

const CORRIDOR_BINS = 32;

function cleanSimpleRingLocal(pts: readonly GdsiiPoint[]): GdsiiPoint[] {
  const dedup: GdsiiPoint[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.abs(p.x - prev.x) > 1e-9 || Math.abs(p.y - prev.y) > 1e-9) {
      dedup.push({ x: p.x, y: p.y });
    }
  }
  if (dedup.length > 1) {
    const first = dedup[0]!;
    const last = dedup[dedup.length - 1]!;
    if (Math.abs(first.x - last.x) <= 1e-9 && Math.abs(first.y - last.y) <= 1e-9) {
      dedup.pop();
    }
  }
  if (dedup.length < 3) return [];
  if (polygonSignedArea(dedup) < 0) {
    dedup.reverse();
  }
  return dedup;
}

function cross2DLocal(a: GdsiiPoint, b: GdsiiPoint, c: GdsiiPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function pointInTriangle2DLocal(p: GdsiiPoint, a: GdsiiPoint, b: GdsiiPoint, c: GdsiiPoint): boolean {
  const c1 = cross2DLocal(a, b, p);
  const c2 = cross2DLocal(b, c, p);
  const c3 = cross2DLocal(c, a, p);
  return c1 >= -1e-10 && c2 >= -1e-10 && c3 >= -1e-10;
}

function triangulateCcwRing(ring: readonly GdsiiPoint[]): number[] {
  const n = ring.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];
  if (n === 4) {
    const p0 = ring[0]!;
    const p1 = ring[1]!;
    const p2 = ring[2]!;
    const p3 = ring[3]!;
    const c0 = cross2DLocal(p3, p0, p1);
    const c1 = cross2DLocal(p0, p1, p2);
    const c2 = cross2DLocal(p1, p2, p3);
    const c3 = cross2DLocal(p2, p3, p0);
    if (c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0) {
      return [0, 1, 2, 0, 2, 3];
    }
    if (c1 < 0 || c3 < 0) {
      return [1, 2, 3, 1, 3, 0];
    }
    return [0, 1, 2, 0, 2, 3];
  }

  const remaining: number[] = [];
  for (let i = 0; i < n; i++) remaining.push(i);
  const tris: number[] = [];
  let guard = n * n;

  while (remaining.length > 3 && guard-- > 0) {
    let clipped = false;
    const m = remaining.length;
    for (let i = 0; i < m; i++) {
      const iPrev = remaining[(i + m - 1) % m]!;
      const iCurr = remaining[i]!;
      const iNext = remaining[(i + 1) % m]!;
      const a = ring[iPrev]!;
      const b = ring[iCurr]!;
      const c = ring[iNext]!;
      if (cross2DLocal(a, b, c) <= 1e-12) continue;

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const idx = remaining[j]!;
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        if (pointInTriangle2DLocal(ring[idx]!, a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push(iPrev, iCurr, iNext);
        remaining.splice(i, 1);
        clipped = true;
        break;
      }
    }
    if (!clipped) break;
  }

  if (remaining.length === 3) {
    tris.push(remaining[0]!, remaining[1]!, remaining[2]!);
  } else if (tris.length === 0) {
    for (let i = 1; i + 1 < n; i++) {
      tris.push(0, i, i + 1);
    }
  }
  return tris;
}

function tryExtractAxisAlignedRect(
  pts: readonly GdsiiPoint[],
): { minX: number; maxX: number; minY: number; maxY: number } | null {
  const n = pts.length;
  if (n !== 4 && n !== 5) return null;
  if (n === 5 && (Math.abs(pts[0]!.x - pts[4]!.x) > 1e-9 || Math.abs(pts[0]!.y - pts[4]!.y) > 1e-9)) {
    return null;
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < 4; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % 4]!;
    if (Math.abs(a.x - b.x) > 1e-9 && Math.abs(a.y - b.y) > 1e-9) return null;
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
  }
  if (maxX <= minX || maxY <= minY) return null;
  return { minX, maxX, minY, maxY };
}

function tryExtractOrthogonalPathBox(
  pts: readonly GdsiiPoint[],
  width: number,
  pathtype: number,
): { minX: number; maxX: number; minY: number; maxY: number } | null {
  if (pts.length !== 2 || width <= 0) return null;
  const p0 = pts[0]!;
  const p1 = pts[1]!;
  const halfW = width * 0.5;
  const ext = pathtype === 1 || pathtype === 2 ? halfW : 0;
  if (Math.abs(p0.y - p1.y) <= 1e-9 && Math.abs(p0.x - p1.x) > 1e-9) {
    return {
      minX: Math.min(p0.x, p1.x) - ext,
      maxX: Math.max(p0.x, p1.x) + ext,
      minY: p0.y - halfW,
      maxY: p0.y + halfW,
    };
  }
  if (Math.abs(p0.x - p1.x) <= 1e-9 && Math.abs(p0.y - p1.y) > 1e-9) {
    return {
      minX: p0.x - halfW,
      maxX: p0.x + halfW,
      minY: Math.min(p0.y, p1.y) - ext,
      maxY: Math.max(p0.y, p1.y) + ext,
    };
  }
  return null;
}

function writeBoxToBuffers(
  verts: Float32Array,
  norms: Float32Array,
  indices: Uint32Array,
  vStart: number,
  iStart: number,
  lx: number,
  hx: number,
  ly: number,
  hy: number,
  lz: number,
  hz: number,
): void {
  let vo = vStart * 3;
  let io = iStart;
  const b = vStart;

  // +Y top
  verts[vo] = lx;
  verts[vo + 1] = hy;
  verts[vo + 2] = lz;
  verts[vo + 3] = lx;
  verts[vo + 4] = hy;
  verts[vo + 5] = hz;
  verts[vo + 6] = hx;
  verts[vo + 7] = hy;
  verts[vo + 8] = hz;
  verts[vo + 9] = hx;
  verts[vo + 10] = hy;
  verts[vo + 11] = lz;
  norms[vo] = 0;
  norms[vo + 1] = 1;
  norms[vo + 2] = 0;
  norms[vo + 3] = 0;
  norms[vo + 4] = 1;
  norms[vo + 5] = 0;
  norms[vo + 6] = 0;
  norms[vo + 7] = 1;
  norms[vo + 8] = 0;
  norms[vo + 9] = 0;
  norms[vo + 10] = 1;
  norms[vo + 11] = 0;
  indices[io++] = b;
  indices[io++] = b + 1;
  indices[io++] = b + 2;
  indices[io++] = b;
  indices[io++] = b + 2;
  indices[io++] = b + 3;
  vo += 12;

  // -Y bottom
  const b1 = b + 4;
  verts[vo] = lx;
  verts[vo + 1] = ly;
  verts[vo + 2] = lz;
  verts[vo + 3] = hx;
  verts[vo + 4] = ly;
  verts[vo + 5] = lz;
  verts[vo + 6] = hx;
  verts[vo + 7] = ly;
  verts[vo + 8] = hz;
  verts[vo + 9] = lx;
  verts[vo + 10] = ly;
  verts[vo + 11] = hz;
  norms[vo] = 0;
  norms[vo + 1] = -1;
  norms[vo + 2] = 0;
  norms[vo + 3] = 0;
  norms[vo + 4] = -1;
  norms[vo + 5] = 0;
  norms[vo + 6] = 0;
  norms[vo + 7] = -1;
  norms[vo + 8] = 0;
  norms[vo + 9] = 0;
  norms[vo + 10] = -1;
  norms[vo + 11] = 0;
  indices[io++] = b1;
  indices[io++] = b1 + 1;
  indices[io++] = b1 + 2;
  indices[io++] = b1;
  indices[io++] = b1 + 2;
  indices[io++] = b1 + 3;
  vo += 12;

  // +Z front
  const b2 = b + 8;
  verts[vo] = lx;
  verts[vo + 1] = ly;
  verts[vo + 2] = hz;
  verts[vo + 3] = hx;
  verts[vo + 4] = ly;
  verts[vo + 5] = hz;
  verts[vo + 6] = hx;
  verts[vo + 7] = hy;
  verts[vo + 8] = hz;
  verts[vo + 9] = lx;
  verts[vo + 10] = hy;
  verts[vo + 11] = hz;
  norms[vo] = 0;
  norms[vo + 1] = 0;
  norms[vo + 2] = 1;
  norms[vo + 3] = 0;
  norms[vo + 4] = 0;
  norms[vo + 5] = 1;
  norms[vo + 6] = 0;
  norms[vo + 7] = 0;
  norms[vo + 8] = 1;
  norms[vo + 9] = 0;
  norms[vo + 10] = 0;
  norms[vo + 11] = 1;
  indices[io++] = b2;
  indices[io++] = b2 + 1;
  indices[io++] = b2 + 2;
  indices[io++] = b2;
  indices[io++] = b2 + 2;
  indices[io++] = b2 + 3;
  vo += 12;

  // -Z back
  const b3 = b + 12;
  verts[vo] = hx;
  verts[vo + 1] = ly;
  verts[vo + 2] = lz;
  verts[vo + 3] = lx;
  verts[vo + 4] = ly;
  verts[vo + 5] = lz;
  verts[vo + 6] = lx;
  verts[vo + 7] = hy;
  verts[vo + 8] = lz;
  verts[vo + 9] = hx;
  verts[vo + 10] = hy;
  verts[vo + 11] = lz;
  norms[vo] = 0;
  norms[vo + 1] = 0;
  norms[vo + 2] = -1;
  norms[vo + 3] = 0;
  norms[vo + 4] = 0;
  norms[vo + 5] = -1;
  norms[vo + 6] = 0;
  norms[vo + 7] = 0;
  norms[vo + 8] = -1;
  norms[vo + 9] = 0;
  norms[vo + 10] = 0;
  norms[vo + 11] = -1;
  indices[io++] = b3;
  indices[io++] = b3 + 1;
  indices[io++] = b3 + 2;
  indices[io++] = b3;
  indices[io++] = b3 + 2;
  indices[io++] = b3 + 3;
  vo += 12;

  // +X right
  const b4 = b + 16;
  verts[vo] = hx;
  verts[vo + 1] = ly;
  verts[vo + 2] = hz;
  verts[vo + 3] = hx;
  verts[vo + 4] = ly;
  verts[vo + 5] = lz;
  verts[vo + 6] = hx;
  verts[vo + 7] = hy;
  verts[vo + 8] = lz;
  verts[vo + 9] = hx;
  verts[vo + 10] = hy;
  verts[vo + 11] = hz;
  norms[vo] = 1;
  norms[vo + 1] = 0;
  norms[vo + 2] = 0;
  norms[vo + 3] = 1;
  norms[vo + 4] = 0;
  norms[vo + 5] = 0;
  norms[vo + 6] = 1;
  norms[vo + 7] = 0;
  norms[vo + 8] = 0;
  norms[vo + 9] = 1;
  norms[vo + 10] = 0;
  norms[vo + 11] = 0;
  indices[io++] = b4;
  indices[io++] = b4 + 1;
  indices[io++] = b4 + 2;
  indices[io++] = b4;
  indices[io++] = b4 + 2;
  indices[io++] = b4 + 3;
  vo += 12;

  // -X left
  const b5 = b + 20;
  verts[vo] = lx;
  verts[vo + 1] = ly;
  verts[vo + 2] = lz;
  verts[vo + 3] = lx;
  verts[vo + 4] = ly;
  verts[vo + 5] = hz;
  verts[vo + 6] = lx;
  verts[vo + 7] = hy;
  verts[vo + 8] = hz;
  verts[vo + 9] = lx;
  verts[vo + 10] = hy;
  verts[vo + 11] = lz;
  norms[vo] = -1;
  norms[vo + 1] = 0;
  norms[vo + 2] = 0;
  norms[vo + 3] = -1;
  norms[vo + 4] = 0;
  norms[vo + 5] = 0;
  norms[vo + 6] = -1;
  norms[vo + 7] = 0;
  norms[vo + 8] = 0;
  norms[vo + 9] = -1;
  norms[vo + 10] = 0;
  norms[vo + 11] = 0;
  indices[io++] = b5;
  indices[io++] = b5 + 1;
  indices[io++] = b5 + 2;
  indices[io++] = b5;
  indices[io++] = b5 + 2;
  indices[io++] = b5 + 3;
}

function writeRingToBuffers(
  verts: Float32Array,
  norms: Float32Array,
  indices: Uint32Array,
  vStart: number,
  iStart: number,
  ring: readonly GdsiiPoint[],
  tris: readonly number[],
  yBot: number,
  yTop: number,
): void {
  const n = ring.length;
  let vCursor = vStart;
  let iCursor = iStart;

  // Top cap (+Y)
  const topBase = vCursor;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    const vo = vCursor * 3;
    verts[vo] = p.x;
    verts[vo + 1] = yTop;
    verts[vo + 2] = -p.y;
    norms[vo] = 0;
    norms[vo + 1] = 1;
    norms[vo + 2] = 0;
    vCursor++;
  }
  for (let i = 0; i < tris.length; i += 3) {
    indices[iCursor++] = topBase + tris[i]!;
    indices[iCursor++] = topBase + tris[i + 1]!;
    indices[iCursor++] = topBase + tris[i + 2]!;
  }

  // Bottom cap (-Y, reversed winding)
  const botBase = vCursor;
  for (let i = 0; i < n; i++) {
    const p = ring[i]!;
    const vo = vCursor * 3;
    verts[vo] = p.x;
    verts[vo + 1] = yBot;
    verts[vo + 2] = -p.y;
    norms[vo] = 0;
    norms[vo + 1] = -1;
    norms[vo + 2] = 0;
    vCursor++;
  }
  for (let i = 0; i < tris.length; i += 3) {
    indices[iCursor++] = botBase + tris[i]!;
    indices[iCursor++] = botBase + tris[i + 2]!;
    indices[iCursor++] = botBase + tris[i + 1]!;
  }

  // Side walls
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-12) continue;
    const nx = dy / len;
    const nz = dx / len;
    const base = vCursor;
    const vo = vCursor * 3;

    verts[vo] = a.x;
    verts[vo + 1] = yBot;
    verts[vo + 2] = -a.y;
    verts[vo + 3] = b.x;
    verts[vo + 4] = yBot;
    verts[vo + 5] = -b.y;
    verts[vo + 6] = b.x;
    verts[vo + 7] = yTop;
    verts[vo + 8] = -b.y;
    verts[vo + 9] = a.x;
    verts[vo + 10] = yTop;
    verts[vo + 11] = -a.y;

    norms[vo] = nx;
    norms[vo + 1] = 0;
    norms[vo + 2] = nz;
    norms[vo + 3] = nx;
    norms[vo + 4] = 0;
    norms[vo + 5] = nz;
    norms[vo + 6] = nx;
    norms[vo + 7] = 0;
    norms[vo + 8] = nz;
    norms[vo + 9] = nx;
    norms[vo + 10] = 0;
    norms[vo + 11] = nz;

    indices[iCursor++] = base;
    indices[iCursor++] = base + 1;
    indices[iCursor++] = base + 2;
    indices[iCursor++] = base;
    indices[iCursor++] = base + 2;
    indices[iCursor++] = base + 3;
    vCursor += 4;
  }
}

function buildStructureLayerTemplates(struct: GdsiiStructure, reflectX: boolean): Map<number, LocalLayerTemplate> {
  type LocalItem =
    | { kind: "box"; minX: number; maxX: number; minY: number; maxY: number }
    | { kind: "poly"; ring: GdsiiPoint[]; tris: number[]; sideCount: number };

  const itemsByLayer = new Map<number, LocalItem[]>();
  const countsByLayer = new Map<
    number,
    { vertCount: number; indexCount: number; polyCount: number; minX: number; maxX: number; minY: number; maxY: number }
  >();

  const mapPt = (p: GdsiiPoint): GdsiiPoint => (reflectX ? { x: p.x, y: -p.y } : { x: p.x, y: p.y });

  const addStats = (layer: number, vc: number, ic: number, minX: number, maxX: number, minY: number, maxY: number) => {
    let st = countsByLayer.get(layer);
    if (!st) {
      st = { vertCount: 0, indexCount: 0, polyCount: 0, minX, maxX, minY, maxY };
      countsByLayer.set(layer, st);
    }
    st.vertCount += vc;
    st.indexCount += ic;
    st.polyCount += 1;
    if (minX < st.minX) st.minX = minX;
    if (maxX > st.maxX) st.maxX = maxX;
    if (minY < st.minY) st.minY = minY;
    if (maxY > st.maxY) st.maxY = maxY;
  };

  const pushBox = (layer: number, minX: number, maxX: number, minY: number, maxY: number) => {
    const rMinY = reflectX ? -maxY : minY;
    const rMaxY = reflectX ? -minY : maxY;
    let list = itemsByLayer.get(layer);
    if (!list) {
      list = [];
      itemsByLayer.set(layer, list);
    }
    list.push({ kind: "box", minX, maxX, minY: rMinY, maxY: rMaxY });
    addStats(layer, 24, 36, minX, maxX, rMinY, rMaxY);
  };

  const pushGeneralPoly = (layer: number, rawPts: readonly GdsiiPoint[]) => {
    const mapped = reflectX ? rawPts.map(mapPt) : rawPts;
    const ring = cleanSimpleRingLocal(mapped);
    if (ring.length < 3) return;
    const tris = triangulateCcwRing(ring);
    if (tris.length < 3) return;
    let sideCount = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % ring.length]!;
      if (a.x < minX) minX = a.x;
      if (a.x > maxX) maxX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.y > maxY) maxY = a.y;
      if (Math.hypot(b.x - a.x, b.y - a.y) > 1e-12) sideCount++;
    }
    let list = itemsByLayer.get(layer);
    if (!list) {
      list = [];
      itemsByLayer.set(layer, list);
    }
    list.push({ kind: "poly", ring, tris, sideCount });
    addStats(layer, ring.length * 2 + sideCount * 4, tris.length * 2 + sideCount * 6, minX, maxX, minY, maxY);
  };

  for (const el of struct.elements) {
    if (el.kind === "boundary") {
      if (el.xy.length < 3) continue;
      const box = tryExtractAxisAlignedRect(el.xy);
      if (box) {
        pushBox(el.layer, box.minX, box.maxX, box.minY, box.maxY);
      } else {
        pushGeneralPoly(el.layer, el.xy);
      }
    } else if (el.kind === "path") {
      const w = Math.abs(el.width ?? 0);
      if (el.xy.length < 2 || w <= 0) continue;
      const box = tryExtractOrthogonalPathBox(el.xy, w, el.pathtype ?? 0);
      if (box) {
        pushBox(el.layer, box.minX, box.maxX, box.minY, box.maxY);
      } else {
        const ribbon = expandPathToPolygon(el.xy, w, el.pathtype ?? 0);
        if (ribbon.length >= 3) pushGeneralPoly(el.layer, ribbon);
      }
    }
  }

  const out = new Map<number, LocalLayerTemplate>();
  for (const [layer, items] of itemsByLayer) {
    const st = countsByLayer.get(layer)!;
    const verts = new Float32Array(st.vertCount * 3);
    const normals = new Float32Array(st.vertCount * 3);
    const indices = new Uint32Array(st.indexCount);
    let vCursor = 0;
    let iCursor = 0;

    for (const item of items) {
      if (item.kind === "box") {
        // Local coords in (xDb, yFrac in {0, 1}, -yDb); z in Three.js is -yDb, so lz = -maxY, hz = -minY
        writeBoxToBuffers(
          verts,
          normals,
          indices,
          vCursor,
          iCursor,
          item.minX,
          item.maxX,
          0,
          1,
          -item.maxY,
          -item.minY,
        );
        vCursor += 24;
        iCursor += 36;
      } else {
        writeRingToBuffers(verts, normals, indices, vCursor, iCursor, item.ring, item.tris, 0, 1);
        vCursor += item.ring.length * 2 + item.sideCount * 4;
        iCursor += item.tris.length * 2 + item.sideCount * 6;
      }
    }

    out.set(layer, {
      layer,
      verts,
      normals,
      indices,
      vertCount: st.vertCount,
      indexCount: st.indexCount,
      polyCount: st.polyCount,
      minXDb: st.minX,
      maxXDb: st.maxX,
      minYDb: st.minY,
      maxYDb: st.maxY,
    });
  }

  return out;
}

const structElementsHashCache = new WeakMap<GdsiiStructure, string>();

function computeTopStructBBoxDb(structMap: ReadonlyMap<string, GdsiiStructure>, topName: string): GdsiiBBox | null {
  const cache = new Map<string, GdsiiBBox | null>();
  const visiting = new Set<string>();

  const getBBox = (name: string): GdsiiBBox | null => {
    if (cache.has(name)) return cache.get(name) ?? null;
    if (visiting.has(name)) return null;
    const struct = structMap.get(name);
    if (!struct) return null;
    visiting.add(name);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const expand = (x0: number, y0: number, x1: number, y1: number): void => {
      if (x0 < minX) minX = x0;
      if (y0 < minY) minY = y0;
      if (x1 > maxX) maxX = x1;
      if (y1 > maxY) maxY = y1;
    };
    const elements = struct.elements;
    for (let ei = 0; ei < elements.length; ei++) {
      const el = elements[ei]!;
      if (el.kind === "boundary") {
        const xy = el.xy;
        for (let pi = 0; pi < xy.length; pi++) {
          const p = xy[pi]!;
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      } else if (el.kind === "path") {
        const w = Math.abs(el.width ?? 0);
        const pts = el.xy;
        if (pts.length >= 2 && w > 0) {
          const halfW = w * 0.5;
          const pt = el.pathtype ?? 0;
          const ext = pt === 1 || pt === 2 ? halfW : 0;
          if (pts.length === 2) {
            const p0 = pts[0]!;
            const p1 = pts[1]!;
            if (Math.abs(p0.y - p1.y) <= 1e-9 && Math.abs(p0.x - p1.x) > 1e-9) {
              expand(Math.min(p0.x, p1.x) - ext, p0.y - halfW, Math.max(p0.x, p1.x) + ext, p0.y + halfW);
              continue;
            }
            if (Math.abs(p0.x - p1.x) <= 1e-9 && Math.abs(p0.y - p1.y) > 1e-9) {
              expand(p0.x - halfW, Math.min(p0.y, p1.y) - ext, p0.x + halfW, Math.max(p0.y, p1.y) + ext);
              continue;
            }
          }
          const poly = expandPathToPolygon(pts, w, pt);
          for (let pi = 0; pi < poly.length; pi++) {
            const p = poly[pi]!;
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
        }
      } else if (el.kind === "sref") {
        const child = getBBox(el.sname);
        if (child) {
          const ry = el.strans?.reflectX ? -1 : 1;
          const x0 = el.xy.x + child.minX;
          const x1 = el.xy.x + child.maxX;
          const y0 = el.xy.y + ry * child.minY;
          const y1 = el.xy.y + ry * child.maxY;
          expand(Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1));
        }
      } else if (el.kind === "aref") {
        const child = getBBox(el.sname);
        if (child && el.columns > 0 && el.rows > 0) {
          const p0 = el.xy[0];
          const pCol = el.xy[1];
          const pRow = el.xy[2];
          const ry = el.strans?.reflectX ? -1 : 1;
          const maxXOff = pCol.x - p0.x;
          const maxYOff = pRow.y - p0.y;
          const cMinX = p0.x + Math.min(0, maxXOff) + child.minX;
          const cMaxX = p0.x + Math.max(0, maxXOff) + child.maxX;
          const cMinY = p0.y + Math.min(0, maxYOff) + Math.min(ry * child.minY, ry * child.maxY);
          const cMaxY = p0.y + Math.max(0, maxYOff) + Math.max(ry * child.minY, ry * child.maxY);
          expand(cMinX, cMinY, cMaxX, cMaxY);
        }
      }
    }
    visiting.delete(name);
    const bb: GdsiiBBox | null =
      minX <= maxX && minY <= maxY ? { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY } : null;
    cache.set(name, bb);
    return bb;
  };

  return topName ? getBBox(topName) : null;
}

function hashStructureElements(struct: GdsiiStructure): string {
  const cached = structElementsHashCache.get(struct);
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
  structElementsHashCache.set(struct, digest);
  return digest;
}

function recordCorridorMetrics(
  st: LayerAccumStats,
  wx0: number,
  wx1: number,
  wz0: number,
  wz1: number,
  halfDieX: number,
  halfDieZ: number,
  countWeight = 1,
): void {
  const spanX = Math.max(0, wx1 - wx0);
  const spanZ = Math.max(0, wz1 - wz0);
  if (spanX > spanZ * 1.15) st.xScore += spanX;
  else if (spanZ > spanX * 1.15) st.zScore += spanZ;

  const spanWorldZ = Math.max(1e-6, halfDieZ * 2);
  const spanWorldX = Math.max(1e-6, halfDieX * 2);
  if (spanX < halfDieX * 0.25 && spanZ < halfDieZ * 0.25) {
    const zMid = (wz0 + wz1) * 0.5;
    const xMid = (wx0 + wx1) * 0.5;
    const bz = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((zMid + halfDieZ) / spanWorldZ) * CORRIDOR_BINS)));
    const bx = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((xMid + halfDieX) / spanWorldX) * CORRIDOR_BINS)));
    st.crossBinsX[bz] = st.crossBinsX[bz]! + countWeight;
    st.crossBinsZ[bx] = st.crossBinsZ[bx]! + countWeight;
    return;
  }

  const bz0 = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((wz0 + halfDieZ) / spanWorldZ) * CORRIDOR_BINS)));
  const bz1 = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((wz1 + halfDieZ) / spanWorldZ) * CORRIDOR_BINS)));
  for (let b = bz0; b <= bz1; b++) st.crossBinsX[b] = st.crossBinsX[b]! + countWeight;

  const bx0 = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((wx0 + halfDieX) / spanWorldX) * CORRIDOR_BINS)));
  const bx1 = Math.max(0, Math.min(CORRIDOR_BINS - 1, Math.floor(((wx1 + halfDieX) / spanWorldX) * CORRIDOR_BINS)));
  for (let b = bx0; b <= bx1; b++) st.crossBinsZ[b] = st.crossBinsZ[b]! + countWeight;
}

interface OrderedLayerTourMeta {
  layer: number;
  componentName: string;
  mat: ReturnType<typeof resolveOpticalLayerMaterial>;
  yBot: number;
  yTop: number;
}

function buildBaseGdsiiCameraTour(
  topName: string,
  bboxDb: GdsiiBBox,
  dbUnitToUm: number,
  halfDieX: number,
  halfDieZ: number,
  stackMinY: number,
  stackMaxY: number,
  totalPolys: number,
  orderedOutputs: readonly OrderedLayerTourMeta[],
  layerStats: ReadonlyMap<number, LayerAccumStats>,
): GdsiiCameraTour {
  const stackMidY = (stackMinY + stackMaxY) * 0.5;
  const stackHeight = Math.max(0.25, stackMaxY - stackMinY);
  const dieWWorld = halfDieX * 2;
  const dieHWorld = halfDieZ * 2;
  const dieSpanWorld = Math.max(2, Math.hypot(dieWWorld, dieHWorld));
  const widthUmStr = (bboxDb.width * dbUnitToUm).toFixed(1);
  const heightUmStr = (bboxDb.height * dbUnitToUm).toFixed(1);

  const tourStops: GdsiiCameraTourStop[] = [
    {
      id: "gdsii-die-overview",
      label: `TOP: ${topName}`,
      subtitle: `${widthUmStr} × ${heightUmStr} µm · ${orderedOutputs.length} layers`,
      position: [dieSpanWorld * 0.66, dieSpanWorld * 0.48 + stackMaxY, dieSpanWorld * 0.72],
      target: [0, stackMidY * 0.5, 0],
      durationSec: 2.3,
      holdSec: 1.4,
    },
  ];

  const MAX_CORRIDOR_LAYERS = 5;
  let featuredLayers: OrderedLayerTourMeta[];
  if (orderedOutputs.length <= MAX_CORRIDOR_LAYERS) {
    featuredLayers = [...orderedOutputs];
  } else {
    const conductorLayers = orderedOutputs.filter((l) => !/^(VIA|CONT)/i.test(l.mat.name));
    const pool = conductorLayers.length >= MAX_CORRIDOR_LAYERS ? conductorLayers : orderedOutputs;
    featuredLayers = [];
    for (let i = 0; i < MAX_CORRIDOR_LAYERS; i++) {
      const idx = Math.round((i * (pool.length - 1)) / (MAX_CORRIDOR_LAYERS - 1));
      const candidate = pool[idx]!;
      if (!featuredLayers.includes(candidate)) {
        featuredLayers.push(candidate);
      }
    }
  }

  let prevAxis: "x" | "z" = "z";
  featuredLayers.forEach((layerItem, passIdx) => {
    const layerIdxInStack = orderedOutputs.findIndex((b) => b.componentName === layerItem.componentName);
    const partVisibility: Record<string, "visible" | "ghost" | "hidden"> = {};
    for (let j = layerIdxInStack + 1; j < orderedOutputs.length; j++) {
      partVisibility[orderedOutputs[j]!.componentName] = "hidden";
    }
    const hasVisibilityPeel = Object.keys(partVisibility).length > 0;

    const st = layerStats.get(layerItem.layer)!;
    const fallbackAxis: "x" | "z" = prevAxis === "x" ? "z" : "x";
    const totalScore = st.xScore + st.zScore;
    const axis: "x" | "z" =
      totalScore <= 1e-6 || Math.abs(st.xScore - st.zScore) <= totalScore * 0.12
        ? fallbackAxis
        : st.xScore >= st.zScore
          ? "x"
          : "z";
    prevAxis = axis;

    const dirSign = passIdx % 2 === 0 ? 1 : -1;
    const travelHalf = axis === "x" ? halfDieX : halfDieZ;
    const crossHalf = axis === "x" ? halfDieZ : halfDieX;
    const travelSpan = Math.max(2, travelHalf * 2);

    const bins = axis === "x" ? st.crossBinsX : st.crossBinsZ;
    let bestBin = Math.floor(CORRIDOR_BINS / 2);
    let bestScore = -1;
    for (let b = 0; b < CORRIDOR_BINS; b++) {
      const count = bins[b] ?? 0;
      if (count <= 0) continue;
      const normCenterDist = Math.abs((b + 0.5) / CORRIDOR_BINS - 0.5) * 2;
      const score = count * (1 - normCenterDist * 0.18);
      if (score > bestScore) {
        bestScore = score;
        bestBin = b;
      }
    }
    const rawOffset = -crossHalf + ((bestBin + 0.5) / CORRIDOR_BINS) * (crossHalf * 2);
    const safeLimit = crossHalf * 0.72;
    const corridorOffset = Math.max(-safeLimit, Math.min(safeLimit, rawOffset));

    const layerH = Math.max(0.04, layerItem.yTop - layerItem.yBot);
    const layerMidY = (layerItem.yBot + layerItem.yTop) * 0.5;
    const clearanceY = Math.max(0.18, layerH * 1.45, stackHeight * 0.26);
    const midAltY = layerItem.yTop + clearanceY;
    const edgeAltY = layerItem.yTop + clearanceY * 1.75;
    const lookAhead = Math.max(2.0, travelSpan * 0.36);
    const crossSway = Math.min(crossHalf * 0.12, travelSpan * 0.05) * (passIdx % 2 === 0 ? 1 : -1);

    const makePos = (travelCoord: number, altY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, altY, crossOffset] : [crossOffset, altY, travelCoord];
    const makeTgt = (travelCoord: number, tgtY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, tgtY, crossOffset] : [crossOffset, tgtY, travelCoord];

    const startCoord = -dirSign * (travelHalf * 1.06);
    const exitCoord = dirSign * (travelHalf * 1.06);
    const axisLabel = axis === "x" ? "X" : "Z";
    const passLabel = `Layer L${layerItem.layer}: ${layerItem.mat.name}`;
    const passSub = `${layerItem.mat.zMinUm.toFixed(2)} µm · End-to-end ${axisLabel}-corridor (${st.polyCount} shapes)`;

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-entry`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(startCoord, edgeAltY, corridorOffset + crossSway * 0.45),
      target: makeTgt(startCoord + dirSign * lookAhead, layerMidY, corridorOffset),
      durationSec: passIdx === 0 ? 2.1 : 1.65,
      holdSec: 0,
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-mid`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(0, midAltY, corridorOffset),
      target: makeTgt(dirSign * lookAhead * 0.85, layerMidY, corridorOffset - crossSway * 0.25),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-exit`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(exitCoord, edgeAltY, corridorOffset - crossSway * 0.45),
      target: makeTgt(exitCoord + dirSign * travelSpan * 0.22, layerItem.yTop, corridorOffset),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });
  });

  tourStops.push({
    id: "gdsii-reverse-orbit",
    label: `Die Reverse Orbit: ${topName}`,
    subtitle: `${totalPolys} polygons across ${orderedOutputs.length} layers`,
    position: [-dieSpanWorld * 0.62, dieSpanWorld * 0.42 + stackMaxY, -dieSpanWorld * 0.66],
    target: [0, stackMidY * 0.5, 0],
    durationSec: 2.5,
    holdSec: 1.4,
  });

  return {
    id: `gdsii:${topName}:${orderedOutputs.length}:${totalPolys}:${featuredLayers.length}`,
    title: `${topName} Layout Flythrough`,
    sourceFormat: "gdsii",
    stops: tourStops,
    loop: true,
  };
}

interface CachedTileLayerMesh {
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

interface FairBudgetCallbacks {
  getTotalPolys: () => number;
  pushTopBoxDb: (layer: number, minXDb: number, maxXDb: number, minYDb: number, maxYDb: number) => void;
  pushTopGeneralPolyDb: (layer: number, pts: readonly GdsiiPoint[]) => void;
  addSrefStamp: (sname: string, originXDb: number, originYDb: number, reflectX: boolean) => void;
}

/**
 * Emits top-level GDSII geometries and hierarchy instances with fair per-category
 * polygon budgeting when `maxPolygons` is smaller than the full layout, ensuring all
 * CMOS front-end/back-end layers and global routing render uniformly across the die.
 */
function emitFairlyBudgetedTopElements(
  topStruct: GdsiiStructure,
  structMap: Map<string, GdsiiStructure>,
  tapeout: TapeoutResult,
  maxPolygons: number,
  getSrefPolyCount: (sname: string, reflectX: boolean) => number,
  cb: FairBudgetCallbacks,
): void {
  const emitBoundary = (el: Extract<GdsiiElement, { kind: "boundary" }>): void => {
    const pts = el.xy;
    const n = pts.length;
    if (n < 3) return;
    if (n === 5) {
      const p0 = pts[0]!;
      const p4 = pts[4]!;
      if (Math.abs(p0.x - p4.x) <= 1e-9 && Math.abs(p0.y - p4.y) <= 1e-9) {
        const p1 = pts[1]!;
        const p2 = pts[2]!;
        const p3 = pts[3]!;
        if (
          (Math.abs(p0.x - p1.x) <= 1e-9 || Math.abs(p0.y - p1.y) <= 1e-9) &&
          (Math.abs(p1.x - p2.x) <= 1e-9 || Math.abs(p1.y - p2.y) <= 1e-9) &&
          (Math.abs(p2.x - p3.x) <= 1e-9 || Math.abs(p2.y - p3.y) <= 1e-9) &&
          (Math.abs(p3.x - p0.x) <= 1e-9 || Math.abs(p3.y - p0.y) <= 1e-9)
        ) {
          const minX = Math.min(p0.x, p1.x, p2.x, p3.x);
          const maxX = Math.max(p0.x, p1.x, p2.x, p3.x);
          const minY = Math.min(p0.y, p1.y, p2.y, p3.y);
          const maxY = Math.max(p0.y, p1.y, p2.y, p3.y);
          if (maxX > minX && maxY > minY) {
            cb.pushTopBoxDb(el.layer, minX, maxX, minY, maxY);
            return;
          }
        }
      }
    }
    const box = tryExtractAxisAlignedRect(pts);
    if (box) cb.pushTopBoxDb(el.layer, box.minX, box.maxX, box.minY, box.maxY);
    else cb.pushTopGeneralPolyDb(el.layer, pts);
  };

  const emitPath = (el: Extract<GdsiiElement, { kind: "path" }>): void => {
    const w = Math.abs(el.width ?? 0);
    const pts = el.xy;
    if (pts.length < 2 || w <= 0) return;
    let allOrthogonal = true;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (Math.abs(a.x - b.x) > 1e-9 && Math.abs(a.y - b.y) > 1e-9) {
        allOrthogonal = false;
        break;
      }
    }
    if (allOrthogonal) {
      const halfW = w * 0.5;
      const pt = el.pathtype ?? 0;
      const endExt = pt === 1 || pt === 2 ? halfW : 0;
      const isClosed =
        pts.length >= 3 &&
        Math.abs(pts[0]!.x - pts[pts.length - 1]!.x) <= 1e-9 &&
        Math.abs(pts[0]!.y - pts[pts.length - 1]!.y) <= 1e-9;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i]!;
        const p1 = pts[i + 1]!;
        if (Math.abs(p0.x - p1.x) <= 1e-9 && Math.abs(p0.y - p1.y) <= 1e-9) continue;
        const ext0 = i > 0 || isClosed ? halfW : endExt;
        const ext1 = i < pts.length - 2 || isClosed ? halfW : endExt;
        if (Math.abs(p0.y - p1.y) <= 1e-9) {
          const lo = p0.x < p1.x ? p0.x - ext0 : p1.x - ext1;
          const hi = p0.x < p1.x ? p1.x + ext1 : p0.x + ext0;
          cb.pushTopBoxDb(el.layer, lo, hi, p0.y - halfW, p0.y + halfW);
        } else {
          const lo = p0.y < p1.y ? p0.y - ext0 : p1.y - ext1;
          const hi = p0.y < p1.y ? p1.y + ext1 : p0.y + ext0;
          cb.pushTopBoxDb(el.layer, p0.x - halfW, p0.x + halfW, lo, hi);
        }
      }
      return;
    }
    const box = tryExtractOrthogonalPathBox(pts, w, el.pathtype ?? 0);
    if (box) {
      cb.pushTopBoxDb(el.layer, box.minX, box.maxX, box.minY, box.maxY);
    } else {
      const ribbon = expandPathToPolygon(pts, w, el.pathtype ?? 0);
      if (ribbon.length >= 3) cb.pushTopGeneralPolyDb(el.layer, ribbon);
    }
  };

  const emitAref = (el: Extract<GdsiiElement, { kind: "aref" }>): void => {
    const cols = Math.max(0, Math.floor(el.columns));
    const rows = Math.max(0, Math.floor(el.rows));
    if (cols === 0 || rows === 0) return;
    const p0 = el.xy[0];
    const pCol = el.xy[1];
    const pRow = el.xy[2];
    const colStepX = (pCol.x - p0.x) / cols;
    const colStepY = (pCol.y - p0.y) / cols;
    const rowStepX = (pRow.x - p0.x) / rows;
    const rowStepY = (pRow.y - p0.y) / rows;
    const isFillerAref =
      rows === 1 && cols >= 2 && Math.abs(colStepY) < 1e-6 && el.sname === "FILL_X1" && structMap.has(el.sname);
    if (isFillerAref) {
      const fillerStruct = structMap.get(el.sname)!;
      const ry = el.strans?.reflectX ? -1 : 1;
      const spanWDb = cols * colStepX;
      for (const fEl of fillerStruct.elements) {
        if (fEl.kind !== "boundary" || fEl.xy.length < 3) continue;
        const box = tryExtractAxisAlignedRect(fEl.xy);
        if (!box) continue;
        const yA = p0.y + ry * box.minY;
        const yB = p0.y + ry * box.maxY;
        cb.pushTopBoxDb(
          fEl.layer,
          p0.x + box.minX,
          p0.x + spanWDb - (colStepX - box.maxX),
          Math.min(yA, yB),
          Math.max(yA, yB),
        );
      }
      return;
    }
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        if (cb.getTotalPolys() >= maxPolygons) return;
        cb.addSrefStamp(
          el.sname,
          p0.x + c * colStepX + r * rowStepX,
          p0.y + c * colStepY + r * rowStepY,
          Boolean(el.strans?.reflectX),
        );
      }
    }
  };

  const powerAndSealPaths: Array<Extract<GdsiiElement, { kind: "path" }>> = [];
  const signalPaths: Array<Extract<GdsiiElement, { kind: "path" }>> = [];
  const boundaries: Array<Extract<GdsiiElement, { kind: "boundary" }>> = [];
  const padSrefs: Array<{ sname: string; x: number; y: number; reflectX: boolean }> = [];
  const cellSrefs: Array<{ sname: string; x: number; y: number; reflectX: boolean }> = [];
  const arefs: Array<Extract<GdsiiElement, { kind: "aref" }>> = [];

  let estTotalPolys = 0;
  let estCellPolys = 0;
  let topHadSrefs = false;

  for (let i = 0; i < topStruct.elements.length; i++) {
    const el = topStruct.elements[i]!;
    if (el.kind === "boundary") {
      if (el.xy.length >= 3) {
        boundaries.push(el);
        estTotalPolys += 1;
      }
    } else if (el.kind === "path") {
      const w = Math.abs(el.width ?? 0);
      if (el.xy.length >= 2 && w > 0) {
        if (w >= 260) powerAndSealPaths.push(el);
        else signalPaths.push(el);
        estTotalPolys += 1;
      }
    } else if (el.kind === "sref") {
      topHadSrefs = true;
      const reflectX = Boolean(el.strans?.reflectX);
      const sname = el.sname;
      const pc = getSrefPolyCount(sname, reflectX);
      estTotalPolys += pc;
      if (
        sname === "IO_PAD" ||
        sname.startsWith("SRAM_") ||
        sname.startsWith("PLA_") ||
        sname.includes("PAD") ||
        sname.includes("pad") ||
        sname.includes("Pad")
      ) {
        padSrefs.push({ sname, x: el.xy.x, y: el.xy.y, reflectX });
      } else {
        cellSrefs.push({ sname, x: el.xy.x, y: el.xy.y, reflectX });
        estCellPolys += pc;
      }
    } else if (el.kind === "aref") {
      topHadSrefs = true;
      arefs.push(el);
      if (el.sname === "FILL_X1" && el.rows === 1 && el.columns >= 2 && structMap.has(el.sname)) {
        estTotalPolys += structMap.get(el.sname)!.elements.length;
      } else {
        estTotalPolys +=
          Math.max(1, el.columns) * Math.max(1, el.rows) * getSrefPolyCount(el.sname, Boolean(el.strans?.reflectX));
      }
    }
  }

  if (!topHadSrefs) {
    for (const io of tapeout.placement.ioPins) {
      padSrefs.push({ sname: "IO_PAD", x: io.padXDb, y: io.padYDb, reflectX: false });
      estTotalPolys += getSrefPolyCount("IO_PAD", false);
    }
    for (const cell of tapeout.placement.cells) {
      const pc = getSrefPolyCount(cell.macro.name, cell.reflectX);
      cellSrefs.push({ sname: cell.macro.name, x: cell.xDb, y: cell.yDb, reflectX: cell.reflectX });
      estCellPolys += pc;
      estTotalPolys += pc;
    }
  }

  // Fast lossless path when full layout fits inside `maxPolygons`
  if (estTotalPolys <= maxPolygons) {
    for (let i = 0; i < topStruct.elements.length; i++) {
      if (cb.getTotalPolys() >= maxPolygons) break;
      const el = topStruct.elements[i]!;
      if (el.kind === "boundary") emitBoundary(el);
      else if (el.kind === "path") emitPath(el);
      else if (el.kind === "sref") cb.addSrefStamp(el.sname, el.xy.x, el.xy.y, Boolean(el.strans?.reflectX));
      else if (el.kind === "aref") emitAref(el);
    }
    if (!topHadSrefs) {
      for (const s of padSrefs) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
      for (const s of cellSrefs) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
      for (const f of tapeout.placement.fillers) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp("FILL_X1", f.xDb, f.yDb, f.reflectX);
      }
    }
    return;
  }

  // Budget-constrained path: always preserve IO pads, M4 power straps/ring, and continuous CMOS row rails
  for (const s of padSrefs) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
  }
  for (const p of powerAndSealPaths) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    emitPath(p);
  }

  const rowMap = new Map<number, { minX: number; maxX: number; heightDb: number; reflectX: boolean }>();
  for (const cell of tapeout.placement.cells) {
    const ry = Math.round(cell.yDb);
    const x1 = cell.xDb + cell.macro.widthDb;
    const prev = rowMap.get(ry);
    if (!prev) {
      rowMap.set(ry, { minX: cell.xDb, maxX: x1, heightDb: cell.macro.heightDb || 2800, reflectX: cell.reflectX });
    } else {
      if (cell.xDb < prev.minX) prev.minX = cell.xDb;
      if (x1 > prev.maxX) prev.maxX = x1;
    }
  }
  for (const f of tapeout.placement.fillers) {
    const ry = Math.round(f.yDb);
    const prev = rowMap.get(ry);
    if (!prev) {
      rowMap.set(ry, { minX: f.xDb, maxX: f.xDb + 400, heightDb: 2800, reflectX: f.reflectX });
    } else {
      if (f.xDb < prev.minX) prev.minX = f.xDb;
      if (f.xDb + 400 > prev.maxX) prev.maxX = f.xDb + 400;
    }
  }
  for (const [rowY, span] of rowMap) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    const h = span.heightDb;
    const halfH = Math.round(h * 0.5);
    cb.pushTopBoxDb(
      1,
      span.minX,
      span.maxX,
      span.reflectX ? rowY : rowY + halfH,
      span.reflectX ? rowY + halfH : rowY + h,
    );
    cb.pushTopBoxDb(5, span.minX, span.maxX, rowY, rowY + 300);
    cb.pushTopBoxDb(5, span.minX, span.maxX, rowY + h - 300, rowY + h);
  }

  const spatialHash256 = (xDb: number, yDb: number, salt: number): number => {
    let h = Math.imul((xDb | 0) ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h = Math.imul((h ^ (yDb | 0)) >>> 0, 0xc2b2ae35) >>> 0;
    h = Math.imul((h ^ salt ^ (h >>> 15)) >>> 0, 0x27d4eb2f) >>> 0;
    return (h ^ (h >>> 16)) & 255;
  };

  // Reserve ~42% of remaining budget for spatially stable sampled standard cells across all rows
  const remAfterBase = Math.max(0, maxPolygons - cb.getTotalPolys());
  const cellBudget = Math.floor(remAfterBase * 0.42);
  if (cellSrefs.length > 0 && cellBudget > 0) {
    const avgCellPolys = Math.max(1, estCellPolys / cellSrefs.length);
    const targetCells = Math.max(1, Math.floor(cellBudget / avgCellPolys));
    const cellStopAt = Math.min(maxPolygons, cb.getTotalPolys() + cellBudget);
    if (targetCells >= cellSrefs.length) {
      for (let i = 0; i < cellSrefs.length && cb.getTotalPolys() < cellStopAt; i++) {
        const s = cellSrefs[i]!;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
    } else if (cellSrefs.length <= 64) {
      const cellStep = Math.max(1, cellSrefs.length / targetCells);
      for (let pos = 0; Math.floor(pos) < cellSrefs.length && cb.getTotalPolys() < cellStopAt; pos += cellStep) {
        const s = cellSrefs[Math.floor(pos)]!;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
    } else {
      const keep256 = Math.max(1, Math.min(255, Math.floor(((targetCells * 0.92) / cellSrefs.length) * 256)));
      for (let i = 0; i < cellSrefs.length && cb.getTotalPolys() < cellStopAt; i++) {
        const s = cellSrefs[i]!;
        if (spatialHash256(s.x, s.y, 0x11) < keep256) {
          cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
        }
      }
    }
  }

  // Reserve remaining ~58% budget evenly across routed wires (75%) and vias (25%) per metal layer
  const routeRem = Math.max(0, maxPolygons - cb.getTotalPolys());
  const viaTarget = Math.min(boundaries.length, Math.floor(routeRem * 0.25));
  const wireBudget = Math.max(0, routeRem - viaTarget);
  if (signalPaths.length > 0 && wireBudget > 0) {
    const wiresByLayer = new Map<number, Array<Extract<GdsiiElement, { kind: "path" }>>>();
    for (const p of signalPaths) {
      let arr = wiresByLayer.get(p.layer);
      if (!arr) {
        arr = [];
        wiresByLayer.set(p.layer, arr);
      }
      arr.push(p);
    }
    const totalSignals = Math.max(1, signalPaths.length);
    let wiresRemaining = wireBudget;
    for (const [layer, arr] of wiresByLayer) {
      const share = Math.max(1, Math.min(arr.length, Math.round((wireBudget * arr.length) / totalSignals)));
      if (share >= arr.length) {
        for (let i = 0; i < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons; i++) {
          emitPath(arr[i]!);
          wiresRemaining -= 1;
        }
      } else if (arr.length <= 64) {
        const step = Math.max(1, arr.length / share);
        for (
          let pos = 0;
          Math.floor(pos) < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons;
          pos += step
        ) {
          emitPath(arr[Math.floor(pos)]!);
          wiresRemaining -= 1;
        }
      } else {
        const keep256 = Math.max(1, Math.min(255, Math.floor(((share * 0.92) / arr.length) * 256)));
        const salt = layer * 37;
        for (let i = 0; i < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons; i++) {
          const p = arr[i]!;
          const pFirst = p.xy[0]!;
          const pLast = p.xy[p.xy.length - 1]!;
          if (spatialHash256(pFirst.x + pLast.x, pFirst.y + pLast.y, salt) < keep256) {
            emitPath(p);
            wiresRemaining -= 1;
          }
        }
      }
    }
  }

  const viaRem = Math.max(0, maxPolygons - cb.getTotalPolys());
  if (boundaries.length > 0 && viaRem > 0) {
    const viasByLayer = new Map<number, Array<Extract<GdsiiElement, { kind: "boundary" }>>>();
    for (const b of boundaries) {
      let arr = viasByLayer.get(b.layer);
      if (!arr) {
        arr = [];
        viasByLayer.set(b.layer, arr);
      }
      arr.push(b);
    }
    const layerCount = viasByLayer.size;
    for (const [layer, arr] of viasByLayer) {
      const share = Math.max(1, Math.min(arr.length, Math.ceil(viaRem / layerCount)));
      if (share >= arr.length) {
        for (let i = 0; i < arr.length && cb.getTotalPolys() < maxPolygons; i++) {
          emitBoundary(arr[i]!);
        }
      } else if (arr.length <= 64) {
        const step = Math.max(1, arr.length / share);
        for (let pos = 0; Math.floor(pos) < arr.length && cb.getTotalPolys() < maxPolygons; pos += step) {
          emitBoundary(arr[Math.floor(pos)]!);
        }
      } else {
        const keep256 = Math.max(1, Math.min(255, Math.floor(((share * 0.9) / arr.length) * 256)));
        const salt = layer * 73;
        for (let i = 0; i < arr.length && cb.getTotalPolys() < maxPolygons; i++) {
          const b = arr[i]!;
          const pt = b.xy[0]!;
          if (spatialHash256(pt.x, pt.y, salt) < keep256) {
            emitBoundary(b);
          }
        }
      }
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
  const fnv32Name = (s: string): number => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    }
    return h;
  };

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

  interface TileBucket {
    boxLayers: number[];
    boxCoords: number[];
    polys: TopPolyItem[];
    stampTemplates: Array<Map<number, LocalLayerTemplate>>;
    stampCoords: number[];
    presentLayers: Set<number>;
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
  let maxZUm = -Infinity;
  for (const entry of orderedMeta) {
    if (entry.mat.zMinUm < minZUm) minZUm = entry.mat.zMinUm;
    const topZ = entry.mat.zMinUm + entry.mat.thicknessUm;
    if (topZ > maxZUm) maxZUm = topZ;
  }
  const zScale = options?.zExaggeration !== undefined ? xyScale * options.zExaggeration : xyScale;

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
    const getDirectSt = (layer: number): LayerAccumStats => {
      let st = directStats.get(layer);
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
        directStats.set(layer, st);
      }
      return st;
    };

    for (let t = 0; t < totalTiles; t++) {
      const bucket = tileBuckets[t]!;
      const bLayers = bucket.boxLayers;
      const bCoords = bucket.boxCoords;
      for (let bi = 0; bi < bLayers.length; bi++) {
        const layer = bLayers[bi]!;
        const cOff = bi * 4;
        const wx0 = bCoords[cOff]!;
        const wx1 = bCoords[cOff + 1]!;
        const wz0 = bCoords[cOff + 2]!;
        const wz1 = bCoords[cOff + 3]!;
        const st = getDirectSt(layer);
        st.vertCount += 24;
        st.indexCount += 36;
        st.polyCount += 1;
        recordCorridorMetrics(st, wx0, wx1, wz0, wz1, halfDieX, halfDieZ);
      }
      for (const p of bucket.polys) {
        const st = getDirectSt(p.layer);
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
          const st = getDirectSt(layer);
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

    const components: GdsiiCadComponent[] = [];
    if (includeSubstrate && sub) {
      components.push(sub);
    }

    const directOutByLayer = new Map<
      number,
      {
        yBot: number;
        yTop: number;
        vCursor: number;
        iCursor: number;
        verts: Float32Array;
        norms: Float32Array;
        indices: Uint32Array;
        entry: (typeof orderedMeta)[number];
      }
    >();
    const orderedOutputs: OrderedLayerTourMeta[] = [];
    let directTotalPolys = 0;

    for (const entry of orderedMeta) {
      const st = directStats.get(entry.layer);
      if (!st || st.indexCount === 0) continue;
      directTotalPolys += st.polyCount;
      const yb = layerYBounds.get(entry.layer)!;
      const verts = new Float32Array(st.vertCount * 3);
      const norms = new Float32Array(st.vertCount * 3);
      const indices = new Uint32Array(st.indexCount);
      directOutByLayer.set(entry.layer, {
        yBot: yb.yBot,
        yTop: yb.yTop,
        vCursor: 0,
        iCursor: 0,
        verts,
        norms,
        indices,
        entry,
      });
    }

    for (let t = 0; t < totalTiles; t++) {
      const bucket = tileBuckets[t]!;
      const bLayers = bucket.boxLayers;
      const bCoords = bucket.boxCoords;
      for (let bi = 0; bi < bLayers.length; bi++) {
        const tb = directOutByLayer.get(bLayers[bi]!);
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
        const tb = directOutByLayer.get(p.layer);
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
          const tb = directOutByLayer.get(layer);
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
    const getTileSt = (layer: number): LayerAccumStats => {
      let st = tileStats.get(layer);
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
        tileStats.set(layer, st);
      }
      return st;
    };

    const bLayers = bucket.boxLayers;
    const bCoords = bucket.boxCoords;
    for (let bi = 0; bi < bLayers.length; bi++) {
      const layer = bLayers[bi]!;
      const cOff = bi * 4;
      const wx0 = bCoords[cOff]!;
      const wx1 = bCoords[cOff + 1]!;
      const wz0 = bCoords[cOff + 2]!;
      const wz1 = bCoords[cOff + 3]!;
      const st = getTileSt(layer);
      st.vertCount += 24;
      st.indexCount += 36;
      st.polyCount += 1;
      recordCorridorMetrics(st, wx0, wx1, wz0, wz1, halfDieX, halfDieZ);
    }
    for (const p of bucket.polys) {
      const st = getTileSt(p.layer);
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
        const st = getTileSt(layer);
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

    const tileBuffers = new Map<
      number,
      {
        mesh: CachedTileLayerMesh;
        yBot: number;
        yTop: number;
        vCursor: number;
        iCursor: number;
      }
    >();
    for (const [layer, st] of tileStats) {
      if (st.indexCount === 0) continue;
      const yb = layerYBounds.get(layer)!;
      tileBuffers.set(layer, {
        yBot: yb.yBot,
        yTop: yb.yTop,
        vCursor: 0,
        iCursor: 0,
        mesh: {
          layer,
          verts: new Float32Array(st.vertCount * 3),
          norms: new Float32Array(st.vertCount * 3),
          indices: new Uint32Array(st.indexCount),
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

    for (let bi = 0; bi < bLayers.length; bi++) {
      const tb = tileBuffers.get(bLayers[bi]!);
      if (!tb) continue;
      const cOff = bi * 4;
      writeBoxToBuffers(
        tb.mesh.verts,
        tb.mesh.norms,
        tb.mesh.indices,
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
      const tb = tileBuffers.get(p.layer);
      if (!tb) continue;
      writeRingToBuffers(
        tb.mesh.verts,
        tb.mesh.norms,
        tb.mesh.indices,
        tb.vCursor,
        tb.iCursor,
        p.ring,
        p.tris,
        tb.yBot,
        tb.yTop,
      );
      tb.vCursor += p.ring.length * 2 + p.sideCount * 4;
      tb.iCursor += p.tris.length * 2 + p.sideCount * 6;
    }
    for (let si = 0; si < sTemplates.length; si++) {
      const templates = sTemplates[si]!;
      const cOff = si * 4;
      const tx = sCoords[cOff]!;
      const tz = sCoords[cOff + 1]!;
      for (const [layer, tpl] of templates) {
        const tb = tileBuffers.get(layer);
        if (!tb || tb.vCursor + tpl.vertCount > tb.mesh.vertCount) continue;
        const vBase = tb.vCursor;
        const dstVerts = tb.mesh.verts;
        const dstNorms = tb.mesh.norms;
        const dstIndices = tb.mesh.indices;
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

    const cachedMap = new Map<number, CachedTileLayerMesh>();
    for (const [layer, tb] of tileBuffers) {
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
      let st = mergedStats.get(layer);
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
        mergedStats.set(layer, st);
      }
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
  let maxZUm = -Infinity;
  for (const entry of layerEntries) {
    if (entry.mat.zMinUm < minZUm) minZUm = entry.mat.zMinUm;
    const topZ = entry.mat.zMinUm + entry.mat.thicknessUm;
    if (topZ > maxZUm) maxZUm = topZ;
  }
  const zScale = options?.zExaggeration !== undefined ? xyScale * options.zExaggeration : xyScale;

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

function appendTapeoutOverlays(
  baseComponents: GdsiiCadComponent[],
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCadComponent[] {
  if (baseComponents.length === 0) return baseComponents;

  const targetSpan = options?.targetSpanUnits ?? 20;
  const { placement } = tapeout;
  const maxDieDimDb = Math.max(placement.dieWidthDb, placement.dieHeightDb, 1);
  const coordScale = targetSpan / maxDieDimDb;
  const centerXDb = placement.dieWidthDb * 0.5;
  const centerYDb = placement.dieHeightDb * 0.5;

  // Recover exact top Y elevation of existing die geometry (layer & substrate meshes have constant per-layer yTop)
  let stackTopY = 0.6;
  for (const comp of baseComponents) {
    const verts = comp.proceduralMesh.vertices;
    const scanLimit =
      comp.shapeType === "gdsii_layer" || comp.shapeType === "gdsii_substrate"
        ? Math.min(verts.length, 72)
        : verts.length;
    for (let i = 1; i < scanLimit; i += 3) {
      const y = verts[i]!;
      if (y > stackTopY) stackTopY = y;
    }
  }

  const dbToWorldX = (xDb: number): number => (xDb - centerXDb) * coordScale;
  const dbToWorldZ = (yDb: number): number => -(yDb - centerYDb) * coordScale;

  const out: GdsiiCadComponent[] = [...baseComponents];

  if (options?.includeThermal !== false && thermal && thermal.gridNx > 0 && thermal.gridNy > 0) {
    const { gridNx, gridNy, tempGridC } = thermal;
    const totalGridTiles = gridNx * gridNy;
    const thermVerts = new Float32Array(totalGridTiles * 72);
    const thermNorms = new Float32Array(totalGridTiles * 72);
    const thermColors = new Float32Array(totalGridTiles * 72);
    const thermIndices = new Uint32Array(totalGridTiles * 36);
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let i = 0; i < tempGridC.length; i++) {
      const t = tempGridC[i]!;
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
    }
    const tSpan = Math.max(1e-3, tMax - tMin);
    const tileWDb = placement.dieWidthDb / gridNx;
    const tileHDb = placement.dieHeightDb / gridNy;
    const baseY = stackTopY + 0.04;
    const hScale = Math.max(0.18, targetSpan * 0.018);

    let vCursor = 0;
    let iCursor = 0;
    for (let gy = 0; gy < gridNy; gy++) {
      const wzA = dbToWorldZ(gy * tileHDb + tileHDb * 0.06);
      const wzB = dbToWorldZ((gy + 1) * tileHDb - tileHDb * 0.06);
      const lz = wzA < wzB ? wzA : wzB;
      const hz = wzA < wzB ? wzB : wzA;
      const rowOff = gy * gridNx;
      for (let gx = 0; gx < gridNx; gx++) {
        const normT = Math.max(0.05, (tempGridC[rowOff + gx]! - tMin) / tSpan);
        const wx0 = dbToWorldX(gx * tileWDb + tileWDb * 0.06);
        const wx1 = dbToWorldX((gx + 1) * tileWDb - tileWDb * 0.06);
        const lx = wx0 < wx1 ? wx0 : wx1;
        const hx = wx0 < wx1 ? wx1 : wx0;
        const tileH = 0.025 + normT * hScale;
        writeBoxToBuffers(thermVerts, thermNorms, thermIndices, vCursor, iCursor, lx, hx, baseY, baseY + tileH, lz, hz);
        writeThermalBoxColors(thermColors, vCursor, normT);
        vCursor += 24;
        iCursor += 36;
      }
    }

    if (iCursor > 0) {
      out.push({
        name: "Overlay_Thermal_Heatmap",
        cad: {
          uri: `gdsii://${tapeout.moduleName}/overlay/thermal`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: thermVerts as unknown as number[],
          indices: thermIndices as unknown as number[],
          normals: thermNorms as unknown as number[],
          vertexColors: thermColors as unknown as number[],
          color: [1.0, 1.0, 1.0, 0.62],
          material: "Thermal_Heatmap_Overlay",
        },
        shapeType: "gdsii_thermal_overlay",
      });
    }
  }

  if (options?.includeCriticalPath !== false && sta && sta.criticalPathCells.length > 0) {
    const critMesh: MeshAccumulator = { vertices: [], indices: [], normals: [] };
    const cellById = new Map<string, PlacedCellInstance>();
    for (const c of placement.cells) {
      cellById.set(c.id, c);
    }

    const baseY = stackTopY * 0.25;
    const pillarTopY = stackTopY + Math.max(0.18, targetSpan * 0.02);
    const traceHalfW = Math.max(0.06, 220 * coordScale);

    const pathPoints: Array<{ x: number; z: number }> = [];
    for (const cellId of sta.criticalPathCells) {
      const pc = cellById.get(cellId);
      if (!pc) continue;
      const outPin = Object.keys(pc.outputs)[0] ?? "Y";
      const pos = getPlacedPinPosition(pc, outPin);
      const wx = dbToWorldX(pos.xDb);
      const wz = dbToWorldZ(pos.yDb);
      pathPoints.push({ x: wx, z: wz });
      const hw = Math.max(0.08, pc.macro.widthDb * coordScale * 0.45);
      const hh = Math.max(0.08, pc.macro.heightDb * coordScale * 0.45);
      appendBoxMesh(critMesh, wx - hw, baseY, wz - hh, wx + hw, pillarTopY, wz + hh);
    }

    // Manhattan glowing ribbon linking consecutive critical-path stages
    for (let i = 0; i + 1 < pathPoints.length; i++) {
      const p0 = pathPoints[i]!;
      const p1 = pathPoints[i + 1]!;
      const yBot = pillarTopY - traceHalfW;
      const yTop = pillarTopY + traceHalfW * 0.6;
      appendBoxMesh(
        critMesh,
        Math.min(p0.x, p1.x) - traceHalfW,
        yBot,
        p0.z - traceHalfW,
        Math.max(p0.x, p1.x) + traceHalfW,
        yTop,
        p0.z + traceHalfW,
      );
      appendBoxMesh(
        critMesh,
        p1.x - traceHalfW,
        yBot,
        Math.min(p0.z, p1.z) - traceHalfW,
        p1.x + traceHalfW,
        yTop,
        Math.max(p0.z, p1.z) + traceHalfW,
      );
    }

    if (critMesh.indices.length > 0) {
      out.push({
        name: "Overlay_Critical_Path",
        cad: {
          uri: `gdsii://${tapeout.moduleName}/overlay/critical-path`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: critMesh.vertices,
          indices: critMesh.indices,
          normals: critMesh.normals,
          color: [1.0, 0.82, 0.1, 0.88],
          material: "Critical_Path_Overlay",
        },
        shapeType: "gdsii_critical_path_overlay",
      });
    }
  }

  return out;
}

/**
 * Extracts merged 3D silicon die components from a cleanroom tapeout result alongside
 * optional 3D `Overlay_Thermal_Heatmap` and `Overlay_Critical_Path` signoff visualization meshes.
 */
export function extractTapeout3dCadWithOverlays(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCadComponent[] {
  const baseScene = options?.precomputedBaseScene ?? extractFastTapeoutBaseScene(tapeout, options);
  return appendTapeoutOverlays(baseScene.components, tapeout, sta, thermal, options);
}

function buildTapeoutCameraTourFromScene(
  scene: GdsiiCadScene,
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCameraTour | null {
  if (scene.components.length === 0) return null;

  const targetSpan = options?.targetSpanUnits ?? 20;
  const { placement } = tapeout;
  const maxDieDimDb = Math.max(placement.dieWidthDb, placement.dieHeightDb, 1);
  const coordScale = targetSpan / maxDieDimDb;
  const centerXDb = placement.dieWidthDb * 0.5;
  const centerYDb = placement.dieHeightDb * 0.5;

  let stackTopY = 0.6;
  for (const comp of scene.components) {
    const verts = comp.proceduralMesh.vertices;
    const scanLimit =
      comp.shapeType === "gdsii_layer" || comp.shapeType === "gdsii_substrate"
        ? Math.min(verts.length, 72)
        : verts.length;
    for (let i = 1; i < scanLimit; i += 3) {
      const y = verts[i]!;
      if (y > stackTopY) stackTopY = y;
    }
  }

  const dbToWorldX = (xDb: number): number => (xDb - centerXDb) * coordScale;
  const dbToWorldZ = (yDb: number): number => -(yDb - centerYDb) * coordScale;

  const extraStops: GdsiiCameraTourStop[] = [];

  // Dedicated flyover stop for inferred Decode PLA ROM hard macros (e.g., MOS 6502 top decode array)
  const plaCells = placement.cells.filter((pc) => pc.cellType === "PLA_ROM");
  if (plaCells.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let totalOuts = 0;
    for (const pc of plaCells) {
      totalOuts += Object.keys(pc.outputs).length;
      const x0 = dbToWorldX(pc.xDb);
      const x1 = dbToWorldX(pc.xDb + pc.macro.widthDb);
      const z0 = dbToWorldZ(pc.yDb);
      const z1 = dbToWorldZ(pc.yDb + pc.macro.heightDb);
      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minZ = Math.min(minZ, z0, z1);
      maxZ = Math.max(maxZ, z0, z1);
    }
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const span = Math.max(2.6, Math.hypot(maxX - minX, maxZ - minZ));
    extraStops.push({
      id: "tapeout-decode-pla-rom",
      label: "Decode PLA ROM",
      subtitle: `${plaCells.length} AND/OR-plane macro (${totalOuts} decoded control lines)`,
      position: [cx, stackTopY + Math.max(2.6, span * 0.55), cz + span * 0.72],
      target: [cx, stackTopY * 0.45, cz],
      durationSec: 2.4,
      holdSec: 1.4,
    });
  }

  // Identify hierarchical submodule clusters (e.g., "alu.") from cell output nets
  const clusterBounds = new Map<string, { count: number; minX: number; maxX: number; minZ: number; maxZ: number }>();
  for (const pc of placement.cells) {
    let clusterPrefix: string | undefined;
    let firstOutPin: string | undefined;
    for (const outKey in pc.outputs) {
      if (firstOutPin === undefined) firstOutPin = outKey;
      const net = pc.outputs[outKey]!;
      const dotIdx = net.indexOf(".");
      if (dotIdx > 0 && !net.startsWith("__")) {
        clusterPrefix = net.slice(0, dotIdx);
        break;
      }
    }
    if (!clusterPrefix) continue;
    const outPin = firstOutPin ?? "Y";
    const pos = getPlacedPinPosition(pc, outPin);
    const wx = dbToWorldX(pos.xDb);
    const wz = dbToWorldZ(pos.yDb);
    const cur = clusterBounds.get(clusterPrefix);
    if (!cur) {
      clusterBounds.set(clusterPrefix, { count: 1, minX: wx, maxX: wx, minZ: wz, maxZ: wz });
    } else {
      cur.count += 1;
      if (wx < cur.minX) cur.minX = wx;
      if (wx > cur.maxX) cur.maxX = wx;
      if (wz < cur.minZ) cur.minZ = wz;
      if (wz > cur.maxZ) cur.maxZ = wz;
    }
  }
  const topClusters = [...clusterBounds.entries()]
    .filter(([, b]) => b.count >= 8)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 2);
  for (const [subName, b] of topClusters) {
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    const span = Math.max(2.4, Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ));
    extraStops.push({
      id: `tapeout-submodule-${subName}`,
      label: `Submodule: ${subName}`,
      subtitle: `${b.count} registered macro cells`,
      position: [cx - span * 0.55, stackTopY + Math.max(2.6, span * 0.6), cz + span * 0.72],
      target: [cx, stackTopY * 0.55, cz],
      durationSec: 2.3,
      holdSec: 1.3,
    });
  }

  if (options?.includeCriticalPath !== false && sta && sta.criticalPathCells.length > 0) {
    const cellById = new Map<string, PlacedCellInstance>();
    for (const c of placement.cells) {
      cellById.set(c.id, c);
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const cellId of sta.criticalPathCells) {
      const pc = cellById.get(cellId);
      if (!pc) continue;
      const outPin = Object.keys(pc.outputs)[0] ?? "Y";
      const pos = getPlacedPinPosition(pc, outPin);
      const wx = dbToWorldX(pos.xDb);
      const wz = dbToWorldZ(pos.yDb);
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
    }
    if (Number.isFinite(minX)) {
      const cx = (minX + maxX) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const pathSpan = Math.max(2.5, Math.hypot(maxX - minX, maxZ - minZ));
      extraStops.push({
        id: "tapeout-critical-path",
        label: "STA Critical Path",
        subtitle: `${sta.criticalPathCells.length} stages · ${sta.maxFreqMHz.toFixed(0)} MHz`,
        position: [cx + pathSpan * 0.55, stackTopY + Math.max(2.6, pathSpan * 0.55), cz + pathSpan * 0.72],
        target: [cx, stackTopY * 0.75, cz],
        durationSec: 2.5,
        holdSec: 1.4,
        highlightComponent: "Overlay_Critical_Path",
      });
    }
  }

  if (options?.includeThermal !== false && thermal && thermal.gridNx > 0 && thermal.gridNy > 0) {
    const { gridNx, gridNy, tempGridC } = thermal;
    let bestGx = 0;
    let bestGy = 0;
    let peakTempC = -Infinity;
    for (let gy = 0; gy < gridNy; gy++) {
      for (let gx = 0; gx < gridNx; gx++) {
        const temp = tempGridC[gy * gridNx + gx] ?? -Infinity;
        if (temp > peakTempC) {
          peakTempC = temp;
          bestGx = gx;
          bestGy = gy;
        }
      }
    }
    if (Number.isFinite(peakTempC)) {
      const tileWDb = placement.dieWidthDb / gridNx;
      const tileHDb = placement.dieHeightDb / gridNy;
      const hx = dbToWorldX((bestGx + 0.5) * tileWDb);
      const hz = dbToWorldZ((bestGy + 0.5) * tileHDb);
      const zoomDist = Math.max(3.0, targetSpan * 0.28);
      extraStops.push({
        id: "tapeout-thermal-hotspot",
        label: "Thermal Hotspot",
        subtitle: `Peak ${peakTempC.toFixed(1)} °C`,
        position: [hx - zoomDist * 0.68, stackTopY + Math.max(2.4, zoomDist * 0.65), hz + zoomDist * 0.72],
        target: [hx, stackTopY + 0.35, hz],
        durationSec: 2.4,
        holdSec: 1.4,
        highlightComponent: "Overlay_Thermal_Heatmap",
      });
    }
  }

  const baseStops = scene.tour?.stops ? [...scene.tour.stops] : [];
  if (baseStops.length === 0) {
    baseStops.push({
      id: "tapeout-die-overview",
      label: `TOP: ${tapeout.moduleName}`,
      subtitle: `${placement.cells.length} placed cells`,
      position: [targetSpan * 0.7, targetSpan * 0.55 + stackTopY, targetSpan * 0.75],
      target: [0, stackTopY * 0.4, 0],
      durationSec: 2.4,
      holdSec: 1.3,
    });
  }

  // Insert signoff stops just before the closing reverse-orbit stop if present
  const reverseIdx = baseStops.findIndex((s) => s.id === "gdsii-reverse-orbit");
  if (extraStops.length > 0) {
    if (reverseIdx >= 0) {
      baseStops.splice(reverseIdx, 0, ...extraStops);
    } else {
      baseStops.push(...extraStops);
    }
  }

  return {
    id: `tapeout:${tapeout.moduleName}:${baseStops.length}:${sta?.criticalPathCells.length ?? 0}`,
    title: `${tapeout.moduleName} Tapeout Flythrough`,
    sourceFormat: "eda-tapeout",
    stops: baseStops,
    loop: true,
  };
}

/**
 * Extracts a structure-driven 3D camera flythrough tour for an RTL-to-GDSII tapeout,
 * augmenting the base GDSII layout stops with STA critical-path and thermal hotspot stops.
 */
export function extractTapeoutCameraTour(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCameraTour | null {
  const scene = extractFastTapeoutBaseScene(tapeout, options);
  return buildTapeoutCameraTourFromScene(scene, tapeout, sta, thermal, options);
}

/**
 * Extracts both the 3D silicon die components (with thermal & critical-path overlays)
 * and the structure-driven camera flythrough tour in a single fast typed-array pass.
 */
export function extractTapeout3dSceneWithOverlays(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): { components: GdsiiCadComponent[]; tour: GdsiiCameraTour | null } {
  const scene = options?.precomputedBaseScene ?? extractFastTapeoutBaseScene(tapeout, options);
  const components = appendTapeoutOverlays(scene.components, tapeout, sta, thermal, options);
  const tour = buildTapeoutCameraTourFromScene(scene, tapeout, sta, thermal, options);
  return { components, tour };
}
