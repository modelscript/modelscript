// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dedicated, zero-DOM / zero-Three.js Web Worker for offloading CAD 3D buffer
 * geometry preparation: crease/feature edge extraction and planar cross-section
 * contour slicing. Transfers Float32Array results back via zero-copy postMessage.
 */

import { sliceSectionContoursAtPlane } from "@modelscript/cad";

export type GeometryPrepRequest =
  | {
      id: number;
      kind: "crease-edges";
      positions: Float32Array;
      indices: Uint32Array | null;
      thresholdDeg?: number | undefined;
    }
  | {
      id: number;
      kind: "slice-contours";
      positions: Float32Array;
      indices: Uint32Array | null;
      normal: readonly [number, number, number];
      constant: number;
    };

export interface GeometryPrepResponse {
  id: number;
  result?: Float32Array | undefined;
  error?: string | undefined;
}

interface PlaneTri {
  triIdx: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  cx: number;
  cy: number;
  cz: number;
  nx: number;
  ny: number;
  nz: number;
}

interface EdgeEntry {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  triIdx: number;
  outX: number;
  outY: number;
  outZ: number;
  planeNKey: string;
  planeDBin: number;
  normals: Array<[number, number, number]>;
}

function canonicalPlane(
  nx: number,
  ny: number,
  nz: number,
  px: number,
  py: number,
  pz: number,
  invPlane: number,
): { nKey: string; dBin: number } {
  let cx = nx;
  let cy = ny;
  let cz = nz;
  if (cx < -1e-4 || (Math.abs(cx) <= 1e-4 && (cy < -1e-4 || (Math.abs(cy) <= 1e-4 && cz < 0)))) {
    cx = -cx;
    cy = -cy;
    cz = -cz;
  }
  const d = cx * px + cy * py + cz * pz;
  return {
    nKey: `${Math.round(cx * 16)},${Math.round(cy * 16)},${Math.round(cz * 16)}`,
    dBin: Math.round(d * invPlane),
  };
}

function pointInCoplanarPlane(
  planeBuckets: Map<string, PlaneTri[]>,
  planeTol: number,
  px: number,
  py: number,
  pz: number,
  planeNKey: string,
  planeDBin: number,
  skipTriIdx: number,
): boolean {
  for (let db = -1; db <= 1; db++) {
    const bucket = planeBuckets.get(`${planeNKey}|${planeDBin + db}`);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i++) {
      const tri = bucket[i]!;
      if (tri.triIdx === skipTriIdx) continue;
      const dist = Math.abs((px - tri.ax) * tri.nx + (py - tri.ay) * tri.ny + (pz - tri.az) * tri.nz);
      if (dist > planeTol) continue;

      const v0x = tri.cx - tri.ax;
      const v0y = tri.cy - tri.ay;
      const v0z = tri.cz - tri.az;
      const v1x = tri.bx - tri.ax;
      const v1y = tri.by - tri.ay;
      const v1z = tri.bz - tri.az;
      const v2x = px - tri.ax;
      const v2y = py - tri.ay;
      const v2z = pz - tri.az;

      const dot00 = v0x * v0x + v0y * v0y + v0z * v0z;
      const dot01 = v0x * v1x + v0y * v1y + v0z * v1z;
      const dot02 = v0x * v2x + v0y * v2y + v0z * v2z;
      const dot11 = v1x * v1x + v1y * v1y + v1z * v1z;
      const dot12 = v1x * v2x + v1y * v2y + v1z * v2z;
      const denom = dot00 * dot11 - dot01 * dot01;
      if (denom <= 1e-18) continue;
      const invDenom = 1 / denom;
      const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
      const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
      if (u >= -2e-3 && v >= -2e-3 && u + v <= 1.002) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts crisp CAD crease/feature line segments `[x0, y0, z0, x1, y1, z1, ...]`
 * from raw vertex positions and optional triangle indices without Three.js or DOM dependencies.
 */
export function extractCreaseEdgesFromBuffers(
  positions: Float32Array,
  indices: Uint32Array | null,
  thresholdDeg = 32,
): Float32Array {
  const posCount = Math.floor(positions.length / 3);
  if (posCount < 3) {
    return new Float32Array(0);
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posCount * 3; i += 3) {
    const x = positions[i] ?? 0;
    const y = positions[i + 1] ?? 0;
    const z = positions[i + 2] ?? 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  const weldScale = Math.max(1e-4, diag * 5e-4);
  const invWeld = 1 / weldScale;
  const minAreaSq = weldScale * weldScale * 0.25;
  const planeTol = Math.max(weldScale * 3, diag * 1.5e-3);
  const invPlane = 1 / planeTol;
  const thresholdDot = Math.cos((thresholdDeg * Math.PI) / 180);

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(posCount / 3);
  const quantizeKey = (x: number, y: number, z: number): string =>
    `${Math.round(x * invWeld)},${Math.round(y * invWeld)},${Math.round(z * invWeld)}`;

  const planeBuckets = new Map<string, PlaneTri[]>();
  const edges = new Map<string, EdgeEntry>();

  const registerEdge = (
    t: number,
    k1: string,
    p1x: number,
    p1y: number,
    p1z: number,
    k2: string,
    p2x: number,
    p2y: number,
    p2z: number,
    oppx: number,
    oppy: number,
    oppz: number,
    nx: number,
    ny: number,
    nz: number,
    planeNKey: string,
    planeDBin: number,
  ): void => {
    if (k1 === k2) return;
    const edgeKey = k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`;
    const existing = edges.get(edgeKey);
    if (!existing) {
      const ex = p2x - p1x;
      const ey = p2y - p1y;
      const ez = p2z - p1z;
      let outX = ey * nz - ez * ny;
      let outY = ez * nx - ex * nz;
      let outZ = ex * ny - ey * nx;
      const outLen = Math.hypot(outX, outY, outZ);
      if (outLen > 1e-12) {
        const invOut = 1 / outLen;
        outX *= invOut;
        outY *= invOut;
        outZ *= invOut;
        const toOppDot = (oppx - p1x) * outX + (oppy - p1y) * outY + (oppz - p1z) * outZ;
        if (toOppDot > 0) {
          outX = -outX;
          outY = -outY;
          outZ = -outZ;
        }
      }
      edges.set(edgeKey, {
        ax: p1x,
        ay: p1y,
        az: p1z,
        bx: p2x,
        by: p2y,
        bz: p2z,
        triIdx: t,
        outX,
        outY,
        outZ,
        planeNKey,
        planeDBin,
        normals: [[nx, ny, nz]],
      });
    } else {
      existing.normals.push([nx, ny, nz]);
    }
  };

  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? (indices[t * 3] ?? 0) : t * 3;
    const i1 = indices ? (indices[t * 3 + 1] ?? 0) : t * 3 + 1;
    const i2 = indices ? (indices[t * 3 + 2] ?? 0) : t * 3 + 2;

    const b0 = i0 * 3;
    const b1 = i1 * 3;
    const b2 = i2 * 3;
    const ax = positions[b0] ?? 0;
    const ay = positions[b0 + 1] ?? 0;
    const az = positions[b0 + 2] ?? 0;
    const bx = positions[b1] ?? 0;
    const by = positions[b1 + 1] ?? 0;
    const bz = positions[b1 + 2] ?? 0;
    const cx = positions[b2] ?? 0;
    const cy = positions[b2 + 1] ?? 0;
    const cz = positions[b2 + 2] ?? 0;

    const abx = bx - ax;
    const aby = by - ay;
    const abz = bz - az;
    const acx = cx - ax;
    const acy = cy - ay;
    const acz = cz - az;
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq < minAreaSq) continue;
    const invLen = 1 / Math.sqrt(lenSq);
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;

    const plane = canonicalPlane(nx, ny, nz, ax, ay, az, invPlane);
    const pKey = `${plane.nKey}|${plane.dBin}`;
    let bucket = planeBuckets.get(pKey);
    if (!bucket) {
      bucket = [];
      planeBuckets.set(pKey, bucket);
    }
    bucket.push({ triIdx: t, ax, ay, az, bx, by, bz, cx, cy, cz, nx, ny, nz });

    const ka = quantizeKey(ax, ay, az);
    const kb = quantizeKey(bx, by, bz);
    const kc = quantizeKey(cx, cy, cz);

    registerEdge(t, ka, ax, ay, az, kb, bx, by, bz, cx, cy, cz, nx, ny, nz, plane.nKey, plane.dBin);
    registerEdge(t, kb, bx, by, bz, kc, cx, cy, cz, ax, ay, az, nx, ny, nz, plane.nKey, plane.dBin);
    registerEdge(t, kc, cx, cy, cz, ka, ax, ay, az, bx, by, bz, nx, ny, nz, plane.nKey, plane.dBin);
  }

  let pairedEdges = 0;
  let unpairedEdges = 0;
  for (const entry of edges.values()) {
    if (entry.normals.length >= 2) pairedEdges++;
    else unpairedEdges++;
  }
  const suppressStrayCracks = pairedEdges > unpairedEdges * 1.2;

  const outPositions: number[] = [];
  for (const entry of edges.values()) {
    const count = entry.normals.length;
    let keep = false;
    if (count === 1) {
      if (!suppressStrayCracks) {
        const dx = entry.bx - entry.ax;
        const dy = entry.by - entry.ay;
        const dz = entry.bz - entry.az;
        const edgeLen = Math.hypot(dx, dy, dz);
        const probeEps = Math.min(edgeLen * 0.2, Math.max(weldScale * 5, diag * 2.5e-3));
        const isCoplanarTJunction =
          pointInCoplanarPlane(
            planeBuckets,
            planeTol,
            entry.ax + dx * 0.5 + entry.outX * probeEps,
            entry.ay + dy * 0.5 + entry.outY * probeEps,
            entry.az + dz * 0.5 + entry.outZ * probeEps,
            entry.planeNKey,
            entry.planeDBin,
            entry.triIdx,
          ) ||
          pointInCoplanarPlane(
            planeBuckets,
            planeTol,
            entry.ax + dx * 0.25 + entry.outX * probeEps,
            entry.ay + dy * 0.25 + entry.outY * probeEps,
            entry.az + dz * 0.25 + entry.outZ * probeEps,
            entry.planeNKey,
            entry.planeDBin,
            entry.triIdx,
          ) ||
          pointInCoplanarPlane(
            planeBuckets,
            planeTol,
            entry.ax + dx * 0.75 + entry.outX * probeEps,
            entry.ay + dy * 0.75 + entry.outY * probeEps,
            entry.az + dz * 0.75 + entry.outZ * probeEps,
            entry.planeNKey,
            entry.planeDBin,
            entry.triIdx,
          );
        keep = !isCoplanarTJunction;
      }
    } else if (count >= 2) {
      const n0 = entry.normals[0]!;
      for (let i = 1; i < count; i++) {
        const ni = entry.normals[i]!;
        const absDot = Math.abs(n0[0] * ni[0] + n0[1] * ni[1] + n0[2] * ni[2]);
        if (absDot <= thresholdDot) {
          keep = true;
          break;
        }
      }
    }
    if (keep) {
      outPositions.push(entry.ax, entry.ay, entry.az, entry.bx, entry.by, entry.bz);
    }
  }

  return new Float32Array(outPositions);
}

interface DedicatedWorkerScopeLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<GeometryPrepRequest>) => void) | null;
}

const isDedicatedWorker =
  typeof self !== "undefined" &&
  typeof (self as unknown as DedicatedWorkerScopeLike).postMessage === "function" &&
  typeof (globalThis as { window?: unknown }).window === "undefined";

if (isDedicatedWorker) {
  const workerSelf = self as unknown as DedicatedWorkerScopeLike;
  workerSelf.onmessage = (ev: MessageEvent<GeometryPrepRequest>) => {
    const req = ev.data;
    try {
      let result: Float32Array;
      if (req.kind === "crease-edges") {
        result = extractCreaseEdgesFromBuffers(req.positions, req.indices, req.thresholdDeg);
      } else if (req.kind === "slice-contours") {
        const segs = sliceSectionContoursAtPlane(req.positions, req.indices, req.normal, req.constant);
        result = new Float32Array(segs);
      } else {
        throw new Error(`Unsupported geometry-prep request kind: ${String((req as { kind?: unknown }).kind)}`);
      }
      const response: GeometryPrepResponse = { id: req.id, result };
      const transfer: Transferable[] = result.buffer instanceof ArrayBuffer ? [result.buffer] : [];
      workerSelf.postMessage(response, transfer);
    } catch (err) {
      const response: GeometryPrepResponse = {
        id: req?.id ?? -1,
        error: err instanceof Error ? err.message : String(err),
      };
      workerSelf.postMessage(response);
    }
  };
}
