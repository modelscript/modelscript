// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiPoint, GdsiiStructure } from "@modelscript/gdsii";
import { expandPathToPolygon, polygonSignedArea, type GdsiiBBox } from "@modelscript/gdsii/cad";
import { Hasher64 } from "../../incremental/hash.js";
import { CORRIDOR_BINS, type LayerAccumStats, type LocalLayerTemplate, type MeshAccumulator } from "./types.js";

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

export function writeThermalBoxColors(colors: Float32Array, vStart: number, t: number): void {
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

export function appendBoxMesh(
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

export function cleanSimpleRingLocal(pts: readonly GdsiiPoint[]): GdsiiPoint[] {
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

export function triangulateCcwRing(ring: readonly GdsiiPoint[]): number[] {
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

export function tryExtractAxisAlignedRect(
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

export function tryExtractOrthogonalPathBox(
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

export function writeBoxToBuffers(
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

export function writeRingToBuffers(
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

export function buildStructureLayerTemplates(
  struct: GdsiiStructure,
  reflectX: boolean,
): Map<number, LocalLayerTemplate> {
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

export function computeTopStructBBoxDb(
  structMap: ReadonlyMap<string, GdsiiStructure>,
  topName: string,
): GdsiiBBox | null {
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

export function hashStructureElements(struct: GdsiiStructure): string {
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

export function recordCorridorMetrics(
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
