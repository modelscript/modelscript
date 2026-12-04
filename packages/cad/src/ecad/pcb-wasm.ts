// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Isomorphic (Node + Browser + WebWorker) WebAssembly wrapper for `pcb_kernel.wasm`.
 * Exposes ONLY the 5 pure SE(3) 3D CAD primitives + linear-memory ECAD batch kernels
 * backed directly by WebAssembly linear memory (`PcbWasmSceneArena`).
 */

import { QUAT_IDENTITY, quatFromYaw, type Quat4 } from "../math/transform.js";
import type { Vec3 } from "../types.js";
import type { PcbCadComponent } from "./pcb-3d-scene.js";
import { PCB_KERNEL_WASM_BASE64 } from "./pcb-wasm-bytes.generated.js";

export type { Quat4, Vec3 };

export const IDENTITY_QUAT: Quat4 = QUAT_IDENTITY;

export { quatFromYaw };

export const enum PcbBucket {
  Substrate = 0,
  CoreEdge = 1,
  TopTrace = 2,
  BotTrace = 3,
  GoldPad = 4,
  SilverMetal = 5,
  IcBody = 6,
  Silkscreen = 7,
  Shield = 8,
  Heatsink = 9,
  CapAxialBlue = 10,
  CapRadialBlue = 11,
  CeramicOrange = 12,
  FilmYellow = 13,
  FilmRed = 14,
  ResistorTan = 15,
  BandBrown = 16,
  BandRed = 17,
  BandOrange = 18,
  BandGreen = 19,
  ConnectorHousing = 20,
  LedGreen = 21,
  LedRed = 22,
}

interface RawPcbWasmExports {
  readonly memory: WebAssembly.Memory;
  pcb_alloc_input(bytes: number): number;
  pcb_reset(): void;
  pcb_get_vertex_ptr(b: number): number;
  pcb_get_normal_ptr(b: number): number;
  pcb_get_vertex_len(b: number): number;
  pcb_get_index_ptr(b: number): number;
  pcb_get_index_len(b: number): number;
  cad_add_oriented_box(
    b: number,
    cx: number,
    cy: number,
    cz: number,
    hx: number,
    hy: number,
    hz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void;
  cad_add_frustum_segment(
    b: number,
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    r0: number,
    r1: number,
    segments: number,
    capsMask: number,
  ): void;
  cad_add_ellipsoid(
    b: number,
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    vMin: number,
    vMax: number,
    rings: number,
    segs: number,
  ): void;
  cad_sweep_polyline_tube(
    b: number,
    pts3DPtr: number,
    ptCount: number,
    radius: number,
    segments: number,
    caps: number,
  ): void;
  cad_extrude_polygon_3d(
    b: number,
    rawXYPtr: number,
    rawCount: number,
    ox: number,
    oy: number,
    oz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    depth: number,
    includeWalls: number,
    includeBottom: number,
    includeTop: number,
  ): void;
  cad_add_polygon_walls_3d(
    b: number,
    rawXYPtr: number,
    rawCount: number,
    ox: number,
    oy: number,
    oz: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
    depth: number,
  ): void;
  pcb_batch_traces(
    b: number,
    ptr: number,
    count: number,
    thickness: number,
    withEndcaps: number,
    capSegs: number,
  ): void;
  pcb_batch_lines(ptr: number, count: number, thickness: number, capSegs: number): void;
  pcb_batch_vias(
    goldBucket: number,
    holeBucket: number,
    ptr: number,
    count: number,
    botY: number,
    topY: number,
    padThick: number,
    outerSegs: number,
    holeSegs: number,
  ): void;
  pcb_batch_pads(
    goldBucket: number,
    holeBucket: number,
    solderBucket: number,
    ptr: number,
    count: number,
    botY: number,
    topY: number,
    padThick: number,
    padSegs: number,
    holeSegs: number,
    filletSegs: number,
  ): void;
}

const GLYPH_STROKES: Readonly<Record<string, ReadonlyArray<readonly [number, number, number, number]>>> = {
  "0": [
    [0, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 1],
    [0, 1, 0, 0],
  ],
  "1": [
    [0.5, 0, 0.5, 1],
    [0.2, 0.8, 0.5, 1],
    [0.2, 0, 0.8, 0],
  ],
  "2": [
    [0, 1, 1, 1],
    [1, 1, 1, 0.5],
    [1, 0.5, 0, 0.5],
    [0, 0.5, 0, 0],
    [0, 0, 1, 0],
  ],
  "3": [
    [0, 1, 1, 1],
    [1, 1, 1, 0],
    [0, 0, 1, 0],
    [0.2, 0.5, 1, 0.5],
  ],
  "4": [
    [0, 1, 0, 0.5],
    [0, 0.5, 1, 0.5],
    [0.8, 1, 0.8, 0],
  ],
  "5": [
    [1, 1, 0, 1],
    [0, 1, 0, 0.5],
    [0, 0.5, 1, 0.5],
    [1, 0.5, 1, 0],
    [1, 0, 0, 0],
  ],
  "6": [
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [1, 0, 1, 0.5],
    [1, 0.5, 0, 0.5],
  ],
  "7": [
    [0, 1, 1, 1],
    [1, 1, 0.3, 0],
  ],
  "8": [
    [0, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0.5, 1, 0.5],
  ],
  "9": [
    [0, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 1],
    [0, 1, 0, 0.5],
    [0, 0.5, 1, 0.5],
  ],
  A: [
    [0, 0, 0, 0.8],
    [0, 0.8, 0.5, 1],
    [0.5, 1, 1, 0.8],
    [1, 0.8, 1, 0],
    [0, 0.45, 1, 0.45],
  ],
  B: [
    [0, 0, 0, 1],
    [0, 1, 0.8, 1],
    [0.8, 1, 1, 0.75],
    [1, 0.75, 0.8, 0.5],
    [0, 0.5, 0.8, 0.5],
    [0.8, 0.5, 1, 0.25],
    [1, 0.25, 0.8, 0],
    [0.8, 0, 0, 0],
  ],
  C: [
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
  ],
  D: [
    [0, 0, 0, 1],
    [0, 1, 0.75, 1],
    [0.75, 1, 1, 0.5],
    [1, 0.5, 0.75, 0],
    [0.75, 0, 0, 0],
  ],
  E: [
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0.5, 0.8, 0.5],
  ],
  F: [
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0.5, 0.8, 0.5],
  ],
  G: [
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [1, 0, 1, 0.5],
    [0.5, 0.5, 1, 0.5],
  ],
  H: [
    [0, 0, 0, 1],
    [1, 0, 1, 1],
    [0, 0.5, 1, 0.5],
  ],
  I: [
    [0.2, 1, 0.8, 1],
    [0.5, 0, 0.5, 1],
    [0.2, 0, 0.8, 0],
  ],
  J: [
    [0.2, 1, 0.9, 1],
    [0.8, 1, 0.8, 0.2],
    [0.8, 0.2, 0.5, 0],
    [0.5, 0, 0.1, 0.2],
  ],
  K: [
    [0, 0, 0, 1],
    [1, 1, 0, 0.5],
    [0, 0.5, 1, 0],
  ],
  L: [
    [0, 1, 0, 0],
    [0, 0, 1, 0],
  ],
  M: [
    [0, 0, 0, 1],
    [0, 1, 0.5, 0.5],
    [0.5, 0.5, 1, 1],
    [1, 1, 1, 0],
  ],
  N: [
    [0, 0, 0, 1],
    [0, 1, 1, 0],
    [1, 0, 1, 1],
  ],
  O: [
    [0, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 1],
    [0, 1, 0, 0],
  ],
  P: [
    [0, 0, 0, 1],
    [0, 1, 1, 1],
    [1, 1, 1, 0.5],
    [1, 0.5, 0, 0.5],
  ],
  Q: [
    [0, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 0, 1],
    [0, 1, 0, 0],
    [0.55, 0.4, 1, 0],
  ],
  R: [
    [0, 0, 0, 1],
    [0, 1, 1, 1],
    [1, 1, 1, 0.5],
    [1, 0.5, 0, 0.5],
    [0.4, 0.5, 1, 0],
  ],
  S: [
    [1, 1, 0, 1],
    [0, 1, 0, 0.5],
    [0, 0.5, 1, 0.5],
    [1, 0.5, 1, 0],
    [1, 0, 0, 0],
  ],
  T: [
    [0, 1, 1, 1],
    [0.5, 0, 0.5, 1],
  ],
  U: [
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [1, 0, 1, 1],
  ],
  V: [
    [0, 1, 0.5, 0],
    [0.5, 0, 1, 1],
  ],
  W: [
    [0, 1, 0.25, 0],
    [0.25, 0, 0.5, 0.5],
    [0.5, 0.5, 0.75, 0],
    [0.75, 0, 1, 1],
  ],
  X: [
    [0, 0, 1, 1],
    [0, 1, 1, 0],
  ],
  Y: [
    [0, 1, 0.5, 0.5],
    [1, 1, 0.5, 0.5],
    [0.5, 0.5, 0.5, 0],
  ],
  Z: [
    [0, 1, 1, 1],
    [1, 1, 0, 0],
    [0, 0, 1, 0],
  ],
  "-": [[0.15, 0.5, 0.85, 0.5]],
  _: [[0, 0, 1, 0]],
  ".": [[0.4, 0, 0.6, 0.15]],
  ",": [[0.4, -0.05, 0.6, 0.15]],
  ":": [
    [0.42, 0.2, 0.58, 0.3],
    [0.42, 0.65, 0.58, 0.75],
  ],
  "(": [
    [0.7, 1, 0.3, 0.65],
    [0.3, 0.65, 0.3, 0.35],
    [0.3, 0.35, 0.7, 0],
  ],
  ")": [
    [0.3, 1, 0.7, 0.65],
    [0.7, 0.65, 0.7, 0.35],
    [0.7, 0.35, 0.3, 0],
  ],
  "&": [
    [0.85, 0.1, 0.15, 0.75],
    [0.15, 0.75, 0.35, 1],
    [0.35, 1, 0.65, 0.85],
    [0.65, 0.85, 0.1, 0.25],
    [0.1, 0.25, 0.4, 0],
    [0.4, 0, 0.85, 0.35],
  ],
  "'": [[0.5, 0.72, 0.5, 1]],
  "~": [
    [0, 0.5, 0.33, 0.7],
    [0.33, 0.7, 0.66, 0.3],
    [0.66, 0.3, 1, 0.5],
  ],
  "*": [
    [0.2, 0.2, 0.8, 0.8],
    [0.2, 0.8, 0.8, 0.2],
    [0.1, 0.5, 0.9, 0.5],
  ],
  "=": [
    [0.15, 0.68, 0.85, 0.68],
    [0.15, 0.32, 0.85, 0.32],
  ],
  "/": [[0.1, 0, 0.9, 1]],
  "+": [
    [0.15, 0.5, 0.85, 0.5],
    [0.5, 0.2, 0.5, 0.8],
  ],
};

function signedAreaXZ(pts: readonly (readonly [number, number])[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, z0] = pts[i]!;
    const [x1, z1] = pts[(i + 1) % pts.length]!;
    area += x0 * z1 - x1 * z0;
  }
  return area * 0.5;
}

function area2XZ(a: readonly [number, number], b: readonly [number, number], c: readonly [number, number]): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function samePtXZ(a: readonly [number, number], b: readonly [number, number]): boolean {
  return Math.abs(a[0] - b[0]) < 1e-5 && Math.abs(a[1] - b[1]) < 1e-5;
}

/**
 * Returns true if point `q` lies inside (or on the boundary of) the local interior
 * angular sector of vertex `p` in a CCW polygon (`prev -> p -> next`).
 */
function locallyInsideXZ(
  prev: readonly [number, number],
  p: readonly [number, number],
  next: readonly [number, number],
  q: readonly [number, number],
): boolean {
  const turn = area2XZ(prev, p, next);
  if (turn >= 0) {
    return area2XZ(p, next, q) >= -1e-9 && area2XZ(prev, p, q) >= -1e-9;
  }
  return area2XZ(p, next, q) >= -1e-9 || area2XZ(prev, p, q) >= -1e-9;
}

function pointInTriInclusiveXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const c1 = (bx - ax) * (pz - az) - (bz - az) * (px - ax);
  const c2 = (cx - bx) * (pz - bz) - (cz - bz) * (px - bx);
  const c3 = (ax - cx) * (pz - cz) - (az - cz) * (px - cx);
  const eps = 1e-9;
  const hasNeg = c1 < -eps || c2 < -eps || c3 < -eps;
  const hasPos = c1 > eps || c2 > eps || c3 > eps;
  return !(hasNeg && hasPos);
}

function splicePolygonHoles(
  outerInput: readonly (readonly [number, number])[],
  holesInput: readonly (readonly (readonly [number, number])[])[],
): {
  outerCcw: [number, number][];
  holesCw: [number, number][][];
  merged: [number, number][];
} {
  const outerCcw: [number, number][] = outerInput.map(([x, z]) => [x, z]);
  if (signedAreaXZ(outerCcw) < 0) outerCcw.reverse();

  const holeEntries: { ring: [number, number][]; hIdx: number; maxX: number }[] = [];
  for (const hRaw of holesInput) {
    if (hRaw.length < 3) continue;
    const ring: [number, number][] = hRaw.map(([x, z]) => [x, z]);
    if (signedAreaXZ(ring) > 0) ring.reverse();
    let hIdx = 0;
    for (let i = 1; i < ring.length; i++) {
      if (ring[i]![0] > ring[hIdx]![0] || (ring[i]![0] === ring[hIdx]![0] && ring[i]![1] > ring[hIdx]![1])) {
        hIdx = i;
      }
    }
    holeEntries.push({ ring, hIdx, maxX: ring[hIdx]![0] });
  }
  holeEntries.sort((a, b) => b.maxX - a.maxX);

  let merged: [number, number][] = outerCcw.slice();
  for (const entry of holeEntries) {
    const { ring, hIdx } = entry;
    const hPt = ring[hIdx]!;
    const hx = hPt[0];
    const hz = hPt[1];
    const n = merged.length;
    let bestIx = Infinity;
    let pIdx = -1;
    let hitVertexDirectly = false;

    // Cast +X ray from H; for a CCW polygon, an interior ray exits only through upward-going edges (b[1] > a[1]).
    for (let i = 0; i < n; i++) {
      const a = merged[i]!;
      const nextI = (i + 1) % n;
      const b = merged[nextI]!;
      if (!(a[1] <= hz && b[1] >= hz && b[1] > a[1])) continue;
      const t = (hz - a[1]) / (b[1] - a[1]);
      const ix = a[0] + t * (b[0] - a[0]);
      if (ix < hx - 1e-6) continue;
      if (ix < bestIx - 1e-9) {
        bestIx = ix;
        if (Math.abs(a[1] - hz) < 1e-7) {
          pIdx = i;
          hitVertexDirectly = true;
        } else if (Math.abs(b[1] - hz) < 1e-7) {
          pIdx = nextI;
          hitVertexDirectly = true;
        } else {
          pIdx = a[0] >= b[0] ? i : nextI;
          hitVertexDirectly = false;
        }
      }
    }
    if (pIdx < 0) {
      let bestDist = Infinity;
      for (let i = 0; i < n; i++) {
        if (!locallyInsideXZ(merged[(i - 1 + n) % n]!, merged[i]!, merged[(i + 1) % n]!, hPt)) continue;
        const d = Math.hypot(merged[i]![0] - hx, merged[i]![1] - hz);
        if (d < bestDist) {
          bestDist = d;
          pIdx = i;
        }
      }
      if (pIdx < 0) pIdx = 0;
    }

    let mIdx = pIdx;
    if (!hitVertexDirectly) {
      const pPt = merged[pIdx]!;
      const px = pPt[0];
      const pz = pPt[1];
      let minTan = Infinity;
      let minDist = Infinity;
      for (let i = 0; i < n; i++) {
        const r = merged[i]!;
        if (samePtXZ(r, pPt)) continue;
        if (r[0] < hx - 1e-6 || r[0] > Math.max(bestIx, px) + 1e-6) continue;
        if (!pointInTriInclusiveXZ(r[0], r[1], hx, hz, bestIx, hz, px, pz)) continue;
        const prev = merged[(i - 1 + n) % n]!;
        const next = merged[(i + 1) % n]!;
        // Only reflex (or flat) vertices whose local interior sector faces H can block visibility
        if (area2XZ(prev, r, next) > 1e-9) continue;
        if (!locallyInsideXZ(prev, r, next, hPt)) continue;
        const dx = r[0] - hx;
        const dz = Math.abs(r[1] - hz);
        const tan = dx > 1e-9 ? dz / dx : Infinity;
        const dist = Math.hypot(dx, dz);
        if (tan < minTan - 1e-9 || (Math.abs(tan - minTan) <= 1e-9 && dist < minDist)) {
          minTan = tan;
          minDist = dist;
          mIdx = i;
        }
      }
    }

    // If the anchor vertex appears multiple times (from previous bridges), pick the occurrence facing H
    const chosenPt = merged[mIdx]!;
    if (!locallyInsideXZ(merged[(mIdx - 1 + n) % n]!, chosenPt, merged[(mIdx + 1) % n]!, hPt)) {
      for (let i = 0; i < n; i++) {
        if (i === mIdx || !samePtXZ(merged[i]!, chosenPt)) continue;
        if (locallyInsideXZ(merged[(i - 1 + n) % n]!, merged[i]!, merged[(i + 1) % n]!, hPt)) {
          mIdx = i;
          break;
        }
      }
    }

    const rotatedHole: [number, number][] = [];
    for (let k = 0; k <= ring.length; k++) {
      rotatedHole.push(ring[(hIdx + k) % ring.length]!);
    }
    const anchor = merged[mIdx]!;
    merged = [...merged.slice(0, mIdx + 1), ...rotatedHole, [anchor[0], anchor[1]], ...merged.slice(mIdx + 1)];
  }

  return { outerCcw, holesCw: holeEntries.map((e) => e.ring), merged };
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedModule: WebAssembly.Module | null = null;
let cachedArena: PcbWasmSceneArena | null = null;

/**
 * Reusable linear-memory WebAssembly SE(3) 3D geometry arena.
 */
export class PcbWasmSceneArena {
  private readonly raw: RawPcbWasmExports;
  private scratchF32 = new Float32Array(256);

  constructor(raw: RawPcbWasmExports) {
    this.raw = raw;
  }

  reset(): void {
    this.raw.pcb_reset();
  }

  private ensureScratch(floatCount: number): Float32Array {
    if (this.scratchF32.length < floatCount) {
      let next = this.scratchF32.length;
      while (next < floatCount) next <<= 1;
      this.scratchF32 = new Float32Array(next);
    }
    return this.scratchF32;
  }

  private uploadF32(data: Float32Array, floatCount = data.length): number {
    const ptr = this.raw.pcb_alloc_input(floatCount << 2) >>> 0;
    const view = new Float32Array(this.raw.memory.buffer, ptr, floatCount);
    view.set(data.subarray(0, floatCount));
    return ptr;
  }

  addOrientedBox(bucket: PcbBucket, center: Vec3, size: Vec3, quat: Quat4 = IDENTITY_QUAT): void {
    this.raw.cad_add_oriented_box(
      bucket,
      center[0],
      center[1],
      center[2],
      size[0] * 0.5,
      size[1] * 0.5,
      size[2] * 0.5,
      quat[0],
      quat[1],
      quat[2],
      quat[3],
    );
  }

  addFrustumSegment(bucket: PcbBucket, p0: Vec3, p1: Vec3, r0: number, r1: number, segments = 16, capsMask = 3): void {
    this.raw.cad_add_frustum_segment(bucket, p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], r0, r1, segments, capsMask);
  }

  addEllipsoid(
    bucket: PcbBucket,
    center: Vec3,
    radii: Vec3,
    quat: Quat4 = IDENTITY_QUAT,
    vMin = -Math.PI * 0.5,
    vMax = Math.PI * 0.5,
    rings = 10,
    segs = 18,
  ): void {
    this.raw.cad_add_ellipsoid(
      bucket,
      center[0],
      center[1],
      center[2],
      radii[0],
      radii[1],
      radii[2],
      quat[0],
      quat[1],
      quat[2],
      quat[3],
      vMin,
      vMax,
      rings,
      segs,
    );
  }

  sweepPolylineTube(bucket: PcbBucket, points3d: readonly Vec3[], radius: number, segments = 10, caps = true): void {
    const n = points3d.length;
    if (n < 2) return;
    const buf = this.ensureScratch(n * 3);
    for (let i = 0; i < n; i++) {
      const p = points3d[i]!;
      buf[i * 3] = p[0];
      buf[i * 3 + 1] = p[1];
      buf[i * 3 + 2] = p[2];
    }
    const ptr = this.uploadF32(buf, n * 3);
    this.raw.cad_sweep_polyline_tube(bucket, ptr, n, radius, segments, caps ? 1 : 0);
  }

  extrudePolygon3d(
    bucket: PcbBucket,
    outer2d: readonly (readonly [number, number])[],
    holes2d: readonly (readonly (readonly [number, number])[])[] | undefined,
    origin: Vec3,
    depth: number,
    quat: Quat4 = IDENTITY_QUAT,
    opts?: { walls?: boolean; bottom?: boolean; top?: boolean },
  ): void {
    const walls = opts?.walls ?? true;
    const bottom = opts?.bottom ?? true;
    const top = opts?.top ?? true;

    const runExtrude = (pts: readonly (readonly [number, number])[], w: boolean, b: boolean, t: boolean) => {
      const n = pts.length;
      if (n < 3) return;
      const buf = this.ensureScratch(n * 2);
      for (let i = 0; i < n; i++) {
        buf[i * 2] = pts[i]![0];
        buf[i * 2 + 1] = pts[i]![1];
      }
      const ptr = this.uploadF32(buf, n * 2);
      this.raw.cad_extrude_polygon_3d(
        bucket,
        ptr,
        n,
        origin[0],
        origin[1],
        origin[2],
        quat[0],
        quat[1],
        quat[2],
        quat[3],
        depth,
        w ? 1 : 0,
        b ? 1 : 0,
        t ? 1 : 0,
      );
    };

    const runWalls = (pts: readonly (readonly [number, number])[]) => {
      const n = pts.length;
      if (n < 3) return;
      const buf = this.ensureScratch(n * 2);
      for (let i = 0; i < n; i++) {
        buf[i * 2] = pts[i]![0];
        buf[i * 2 + 1] = pts[i]![1];
      }
      const ptr = this.uploadF32(buf, n * 2);
      this.raw.cad_add_polygon_walls_3d(
        bucket,
        ptr,
        n,
        origin[0],
        origin[1],
        origin[2],
        quat[0],
        quat[1],
        quat[2],
        quat[3],
        depth,
      );
    };

    if (!holes2d || holes2d.length === 0) {
      runExtrude(outer2d, walls, bottom, top);
      return;
    }

    const { outerCcw, holesCw, merged } = splicePolygonHoles(outer2d, holes2d);
    if (bottom || top) runExtrude(merged, false, bottom, top);
    if (walls) {
      runWalls(outerCcw);
      for (const h of holesCw) runWalls(h);
    }
  }

  batchTraces(
    bucket: PcbBucket,
    packedF32: Float32Array,
    count: number,
    thickness: number,
    withEndcaps: boolean,
    capSegs: number,
  ): void {
    if (count <= 0) return;
    const ptr = this.uploadF32(packedF32, count * 6);
    this.raw.pcb_batch_traces(bucket, ptr, count, thickness, withEndcaps ? 1 : 0, capSegs);
  }

  batchLines(packedF32: Float32Array, count: number, thickness: number, capSegs: number): void {
    if (count <= 0) return;
    const ptr = this.uploadF32(packedF32, count * 7);
    this.raw.pcb_batch_lines(ptr, count, thickness, capSegs);
  }

  batchVias(
    goldBucket: PcbBucket,
    holeBucket: PcbBucket,
    packedF32: Float32Array,
    count: number,
    botY: number,
    topY: number,
    padThick: number,
    outerSegs: number,
    holeSegs: number,
  ): void {
    if (count <= 0) return;
    const ptr = this.uploadF32(packedF32, count * 4);
    this.raw.pcb_batch_vias(goldBucket, holeBucket, ptr, count, botY, topY, padThick, outerSegs, holeSegs);
  }

  batchPads(
    goldBucket: PcbBucket,
    holeBucket: PcbBucket,
    solderBucket: PcbBucket,
    packedF32: Float32Array,
    count: number,
    botY: number,
    topY: number,
    padThick: number,
    padSegs: number,
    holeSegs: number,
    filletSegs: number,
  ): void {
    if (count <= 0) return;
    const ptr = this.uploadF32(packedF32, count * 10);
    this.raw.pcb_batch_pads(
      goldBucket,
      holeBucket,
      solderBucket,
      ptr,
      count,
      botY,
      topY,
      padThick,
      padSegs,
      holeSegs,
      filletSegs,
    );
  }

  addVectorText(
    bucket: PcbBucket,
    text: string,
    cx: number,
    y: number,
    cz: number,
    charHeight: number,
    strokeWidth: number,
    rotRad = 0,
    opts?: { maxChars?: number; mirrored?: boolean; justify?: "left" | "center" | "right" },
  ): void {
    const rawLines = text.toUpperCase().split(/\r?\n/);
    if (rawLines.length === 0) return;
    const maxChars = opts?.maxChars ?? 48;
    const charW = charHeight * 0.62;
    const advance = charHeight * 0.84;
    const lineStep = charHeight * 1.38;
    const mirrorSign = opts?.mirrored ? -1 : 1;
    const justify = opts?.justify ?? "center";
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    const startLineZ = -((rawLines.length - 1) * lineStep) * 0.5;
    const q = quatFromYaw(rotRad);
    const thickness = strokeWidth * 0.45;

    for (let li = 0; li < rawLines.length; li++) {
      const lineStr = rawLines[li]!.slice(0, maxChars);
      if (!lineStr.trim()) continue;
      const totalW = Math.max(charW, (lineStr.length - 1) * advance + charW);
      const startX = justify === "left" ? 0 : justify === "right" ? -totalW : -totalW * 0.5;
      const lineZ = startLineZ + li * lineStep;

      for (let i = 0; i < lineStr.length; i++) {
        const ch = lineStr[i]!;
        const strokes = GLYPH_STROKES[ch];
        if (!strokes) continue;
        const ox = startX + i * advance;
        for (const [x0, y0, x1, y1] of strokes) {
          const lx0 = (ox + x0 * charW) * mirrorSign;
          const lz0 = lineZ + (0.5 - y0) * charHeight;
          const lx1 = (ox + x1 * charW) * mirrorSign;
          const lz1 = lineZ + (0.5 - y1) * charHeight;
          const wx0 = cx + lx0 * cos - lz0 * sin;
          const wz0 = cz + lx0 * sin + lz0 * cos;
          const wx1 = cx + lx1 * cos - lz1 * sin;
          const wz1 = cz + lx1 * sin + lz1 * cos;
          const len = Math.hypot(wx1 - wx0, wz1 - wz0);
          if (len < 1e-6) continue;
          const segAngle = Math.atan2(wz1 - wz0, wx1 - wx0);
          const qSeg = len > 0 ? quatFromYaw(segAngle) : q;
          this.addOrientedBox(bucket, [(wx0 + wx1) * 0.5, y, (wz0 + wz1) * 0.5], [len, thickness, strokeWidth], qSeg);
        }
      }
    }
  }

  toComponent(
    bucket: PcbBucket,
    name: string,
    color: [number, number, number, number],
    opts?: { metallic?: number; roughness?: number; material?: string },
  ): PcbCadComponent | null {
    const vLen = this.raw.pcb_get_vertex_len(bucket);
    const iLen = this.raw.pcb_get_index_len(bucket);
    if (vLen <= 0 || iLen <= 0) return null;

    const vPtr = this.raw.pcb_get_vertex_ptr(bucket) >>> 0;
    const nPtr = this.raw.pcb_get_normal_ptr(bucket) >>> 0;
    const iPtr = this.raw.pcb_get_index_ptr(bucket) >>> 0;
    const buf = this.raw.memory.buffer;

    return {
      name,
      cad: { uri: `procedural://pcb/${name}` },
      proceduralMesh: {
        vertices: new Float32Array(buf, vPtr, vLen).slice(),
        normals: new Float32Array(buf, nPtr, vLen).slice(),
        indices: new Uint32Array(buf, iPtr, iLen).slice(),
        color,
        metallic: opts?.metallic ?? 0.15,
        roughness: opts?.roughness ?? 0.55,
        material: opts?.material,
      },
    };
  }
}

export function getPcbWasmArena(): PcbWasmSceneArena {
  if (cachedArena) return cachedArena;
  const g = globalThis as Record<string, unknown>;
  let shared = g["__msKernelCoreExports"] as RawPcbWasmExports | undefined;
  if (!shared && typeof process !== "undefined") {
    const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    const fs = proc.getBuiltinModule?.("node:fs") as typeof import("node:fs") | undefined;
    const path = proc.getBuiltinModule?.("node:path") as typeof import("node:path") | undefined;
    const url = proc.getBuiltinModule?.("node:url") as typeof import("node:url") | undefined;
    if (fs && path && url) {
      const here = path.dirname(url.fileURLToPath(import.meta.url));
      const candidates = [
        path.resolve(here, "../../../../packages/dsl/dist/modelscript-core.wasm"),
        path.resolve(here, "../../../../dsl/dist/modelscript-core.wasm"),
        path.resolve(here, "../../../dsl/dist/modelscript-core.wasm"),
        path.resolve(process.cwd(), "packages/dsl/dist/modelscript-core.wasm"),
      ];
      const found = candidates.find((p) => fs.existsSync(p));
      if (found) {
        const mod = new WebAssembly.Module(fs.readFileSync(found));
        const inst = new WebAssembly.Instance(mod, {
          env: {
            abort(_msg: number, _file: number, line: number, col: number) {
              throw new Error(`modelscript-core.wasm abort at ${line}:${col}`);
            },
            trace: () => {},
            seed: () => 0.5,
          },
          engine: { debugLog: () => {} },
        });
        shared = inst.exports as unknown as RawPcbWasmExports;
        g["__msKernelCoreExports"] = shared;
      }
    }
  }
  if (shared && typeof shared.pcb_alloc_input === "function") {
    cachedArena = new PcbWasmSceneArena(shared);
    return cachedArena;
  }
  if (!cachedModule) {
    const bytes = decodeBase64(PCB_KERNEL_WASM_BASE64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    cachedModule = new WebAssembly.Module(copy);
  }
  const instance = new WebAssembly.Instance(cachedModule, {
    env: {
      abort(_msg: number, _file: number, line: number, col: number) {
        throw new Error(`pcb_kernel.wasm abort at ${line}:${col}`);
      },
    },
  });
  cachedArena = new PcbWasmSceneArena(instance.exports as unknown as RawPcbWasmExports);
  return cachedArena;
}
