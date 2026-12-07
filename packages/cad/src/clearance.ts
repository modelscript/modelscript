// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — 3D Spatial Clearance and Interference Verifier.
 *
 * Provides high-speed hierarchical Axis-Aligned Bounding Box (AABB) and
 * clearance evaluation for multi-part assemblies, bridging SysML v2 spatial
 * requirements into real-time CAD verification.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import { type ManifoldSurfaceMesh, ManifoldWorker } from "./manifold-worker.js";
import { IDENTITY, mat4Multiply } from "./transforms.js";
import type { Assembly, Mat4, Solid, Vec3 } from "./types.js";
import { SolidKind } from "./types.js";

export interface AABB {
  min: [number, number, number];
  max: [number, number, number];
}

export interface SpatialClearanceViolation {
  partA: string;
  partB: string;
  actualDistance: number;
  requiredClearance: number;
  status: "collision" | "clearance_violation";
  description: string;
}

export interface SpatialClearanceReport {
  assemblyName: string;
  isCompliant: boolean;
  violations: SpatialClearanceViolation[];
  pairEvaluations: {
    partA: string;
    partB: string;
    distance: number;
    aabbA: AABB;
    aabbB: AABB;
  }[];
}

export interface ClearanceConstraint {
  partA?: string | undefined;
  partB?: string | undefined;
  minClearance: number;
}

/**
 * Transform a 3D point by a 4x4 column-major matrix.
 */
function transformPoint(p: Vec3, m: Mat4): Vec3 {
  const x = p[0],
    y = p[1],
    z = p[2];
  const w = m[3] * x + m[7] * y + m[11] * z + m[15] || 1.0;
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

/**
 * Merge two AABBs into a single bounding enclosure.
 */
export function unionAABB(a: AABB, b: AABB): AABB {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

/**
 * Transform an AABB by a 4x4 matrix and compute the new tight bounding box.
 */
export function transformAABB(box: AABB, m: Mat4): AABB {
  const corners: Vec3[] = [
    [box.min[0], box.min[1], box.min[2]],
    [box.max[0], box.min[1], box.min[2]],
    [box.min[0], box.max[1], box.min[2]],
    [box.max[0], box.max[1], box.min[2]],
    [box.min[0], box.min[1], box.max[2]],
    [box.max[0], box.min[1], box.max[2]],
    [box.min[0], box.max[1], box.max[2]],
    [box.max[0], box.max[1], box.max[2]],
  ];

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (const c of corners) {
    const t = transformPoint(c, m);
    if (t[0] < minX) minX = t[0];
    if (t[0] > maxX) maxX = t[0];
    if (t[1] < minY) minY = t[1];
    if (t[1] > maxY) maxY = t[1];
    if (t[2] < minZ) minZ = t[2];
    if (t[2] > maxZ) maxZ = t[2];
  }

  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * Computes the tight axis-aligned bounding box (AABB) of any Solid geometry tree.
 */
export function computeSolidAABB(solid: Solid, currentTransform: Mat4 = IDENTITY): AABB {
  switch (solid.kind) {
    case SolidKind.Box: {
      const hx = solid.width / 2;
      const hy = solid.height / 2;
      const hz = solid.depth / 2;
      const local: AABB = { min: [-hx, -hy, -hz], max: [hx, hy, hz] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Cylinder: {
      const r = Math.max(solid.radius, solid.radiusBottom ?? solid.radius, solid.radiusTop ?? solid.radius);
      const hh = solid.height / 2;
      const local: AABB = { min: [-r, -r, -hh], max: [r, r, hh] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Polyhedron: {
      if (solid.points.length === 0) {
        return { min: [0, 0, 0], max: [0, 0, 0] };
      }
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity,
        minZ = Infinity,
        maxZ = -Infinity;
      for (const p of solid.points) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
        if (p[2] < minZ) minZ = p[2];
        if (p[2] > maxZ) maxZ = p[2];
      }
      return transformAABB({ min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }, currentTransform);
    }
    case SolidKind.Sphere: {
      const r = solid.radius;
      const local: AABB = { min: [-r, -r, -r], max: [r, r, r] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Torus: {
      const R = solid.major;
      const r = solid.minor;
      const local: AABB = { min: [-(R + r), -(R + r), -r], max: [R + r, R + r, r] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Extrusion: {
      if (solid.polygon.length === 0) {
        return { min: [0, 0, 0], max: [0, 0, 0] };
      }
      let minX = Infinity,
        maxX = -Infinity,
        minY = Infinity,
        maxY = -Infinity;
      const twistRad = ((solid.twist || 0) * Math.PI) / 180;
      const cosT = Math.cos(twistRad);
      const sinT = Math.sin(twistRad);
      const scaleTop = solid.scale !== undefined ? solid.scale : 1;
      for (const p of solid.polygon) {
        const bx = p[0];
        const by = p[1];
        if (bx < minX) minX = bx;
        if (bx > maxX) maxX = bx;
        if (by < minY) minY = by;
        if (by > maxY) maxY = by;
        const sx = bx * scaleTop;
        const sy = by * scaleTop;
        const tx = sx * cosT - sy * sinT;
        const ty = sx * sinT + sy * cosT;
        if (tx < minX) minX = tx;
        if (tx > maxX) maxX = tx;
        if (ty < minY) minY = ty;
        if (ty > maxY) maxY = ty;
      }
      const minZ = Math.min(0, solid.height);
      const maxZ = Math.max(0, solid.height);
      const local: AABB = { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Revolve: {
      if (solid.polygon.length === 0) {
        return { min: [0, 0, 0], max: [0, 0, 0] };
      }
      let maxR = 0,
        minZ = Infinity,
        maxZ = -Infinity;
      for (const [r, z] of solid.polygon) {
        const ar = Math.abs(r);
        if (ar > maxR) maxR = ar;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const local: AABB = { min: [-maxR, -maxR, minZ], max: [maxR, maxR, maxZ] };
      return transformAABB(local, currentTransform);
    }
    case SolidKind.Transform: {
      const nextTransform = mat4Multiply(currentTransform, solid.matrix);
      return computeSolidAABB(solid.child, nextTransform);
    }
    case SolidKind.Union: {
      const a = computeSolidAABB(solid.left, currentTransform);
      const b = computeSolidAABB(solid.right, currentTransform);
      return unionAABB(a, b);
    }
    case SolidKind.Intersect: {
      const a = computeSolidAABB(solid.left, currentTransform);
      const b = computeSolidAABB(solid.right, currentTransform);
      const minX = Math.max(a.min[0], b.min[0]);
      const minY = Math.max(a.min[1], b.min[1]);
      const minZ = Math.max(a.min[2], b.min[2]);
      const maxX = Math.min(a.max[0], b.max[0]);
      const maxY = Math.min(a.max[1], b.max[1]);
      const maxZ = Math.min(a.max[2], b.max[2]);
      if (minX > maxX || minY > maxY || minZ > maxZ) {
        return { min: [0, 0, 0], max: [0, 0, 0] };
      }
      return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
    }
    case SolidKind.Subtract: {
      // Conservative bounding box from primary solid
      return computeSolidAABB(solid.left, currentTransform);
    }
    case SolidKind.Fillet:
    case SolidKind.Chamfer:
    case SolidKind.Shell:
    case SolidKind.OffsetFace:
    case SolidKind.DeleteFaces:
    case SolidKind.TaggedPatch:
    case SolidKind.LinearPattern:
    case SolidKind.CircularPattern: {
      // Conservative bounding box from primary solid
      return computeSolidAABB(solid.child, currentTransform);
    }
    default:
      return { min: [0, 0, 0], max: [0, 0, 0] };
  }
}

/**
 * Resolves the applicable minimum clearance for a pair of parts using specificity priority:
 *   Priority 3: exact unordered pair match (both partA and partB specified)
 *   Priority 2: single-part wildcard match (only partA or only partB specified)
 *   Priority 1: global wildcard rule (neither partA nor partB specified)
 */
function matchesPartName(rulePart: string | undefined, actualPart: string): boolean {
  if (!rulePart) return false;
  return actualPart === rulePart || actualPart.endsWith(`_${rulePart}`);
}

export function resolveClearanceRule(
  partA: string,
  partB: string,
  defaultMinClearance: number,
  specificRules: ClearanceConstraint[],
): number {
  let bestPriority = 0;
  let bestClearance = defaultMinClearance;
  for (const r of specificRules) {
    const hasA = Boolean(r.partA && r.partA !== "*");
    const hasB = Boolean(r.partB && r.partB !== "*");
    if (hasA && hasB) {
      if (
        (matchesPartName(r.partA, partA) && matchesPartName(r.partB, partB)) ||
        (matchesPartName(r.partA, partB) && matchesPartName(r.partB, partA))
      ) {
        if (bestPriority < 3) {
          bestPriority = 3;
          bestClearance = r.minClearance;
        }
      }
    } else if (hasA && !hasB) {
      if (matchesPartName(r.partA, partA) || matchesPartName(r.partA, partB)) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = r.minClearance;
        }
      }
    } else if (!hasA && hasB) {
      if (matchesPartName(r.partB, partA) || matchesPartName(r.partB, partB)) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = r.minClearance;
        }
      }
    } else {
      if (bestPriority < 1) {
        bestPriority = 1;
        bestClearance = r.minClearance;
      }
    }
  }
  return bestClearance;
}

interface AabbWasmExports {
  memory: { buffer: ArrayBuffer };
  __new?: (bytes: number, id: number) => number;
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  cad_aabb_distance?: (aPtr: number, bPtr: number) => number;
  cad_assembly_clearance_sweep?: (
    meshesMetaPtr: number,
    numMeshes: number,
    constraintsPtr: number,
    numConstraints: number,
    outResultsPtr: number,
  ) => number;
}

function getClearanceWasmExports(): AabbWasmExports | null {
  try {
    return (getDefaultWasmExports() as AabbWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getClearanceAllocator(
  wasm: AabbWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  if (typeof wasm.atomicChunkAlloc === "function" && typeof wasm.atomicChunkFree === "function") {
    return { alloc: wasm.atomicChunkAlloc, free: wasm.atomicChunkFree };
  }
  return null;
}

/**
 * Computes the Euclidean distance between two AABBs.
 * Returns:
 *   d > 0: positive minimum clearance separation.
 *   d = 0: touching surfaces.
 *   d < 0: penetration depth (collision/interference).
 */
let aabbWasmScratch: { wasm: AabbWasmExports; aPtr: number; bPtr: number } | null = null;

export function computeAABBDistance(a: AABB, b: AABB): number {
  const wasm = getClearanceWasmExports();
  if (wasm && typeof wasm.cad_aabb_distance === "function") {
    if (!aabbWasmScratch || aabbWasmScratch.wasm !== wasm) {
      const allocFn =
        typeof wasm.alloc === "function"
          ? wasm.alloc
          : typeof wasm.__new === "function"
            ? (bytes: number): number => wasm.__new!(bytes, 0)
            : null;
      if (allocFn) {
        aabbWasmScratch = {
          wasm,
          aPtr: allocFn(6 * 8),
          bPtr: allocFn(6 * 8),
        };
      }
    }
    if (aabbWasmScratch && aabbWasmScratch.wasm === wasm && aabbWasmScratch.aPtr && aabbWasmScratch.bPtr) {
      const buf = wasm.memory.buffer as ArrayBuffer;
      const va = new Float64Array(buf, aabbWasmScratch.aPtr, 6);
      va[0] = a.min[0];
      va[1] = a.min[1];
      va[2] = a.min[2];
      va[3] = a.max[0];
      va[4] = a.max[1];
      va[5] = a.max[2];
      const vb = new Float64Array(buf, aabbWasmScratch.bPtr, 6);
      vb[0] = b.min[0];
      vb[1] = b.min[1];
      vb[2] = b.min[2];
      vb[3] = b.max[0];
      vb[4] = b.max[1];
      vb[5] = b.max[2];
      return wasm.cad_aabb_distance(aabbWasmScratch.aPtr, aabbWasmScratch.bPtr);
    }
  }

  let dx = 0;
  if (a.max[0] < b.min[0]) dx = b.min[0] - a.max[0];
  else if (b.max[0] < a.min[0]) dx = a.min[0] - b.max[0];

  let dy = 0;
  if (a.max[1] < b.min[1]) dy = b.min[1] - a.max[1];
  else if (b.max[1] < a.min[1]) dy = a.min[1] - b.max[1];

  let dz = 0;
  if (a.max[2] < b.min[2]) dz = b.min[2] - a.max[2];
  else if (b.max[2] < a.min[2]) dz = a.min[2] - b.max[2];

  if (dx > 0 || dy > 0 || dz > 0) {
    // Non-overlapping: Euclidean distance
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // Overlapping: compute negative penetration depth (minimum overlap across axes)
  const overlapX = Math.min(a.max[0], b.max[0]) - Math.max(a.min[0], b.min[0]);
  const overlapY = Math.min(a.max[1], b.max[1]) - Math.max(a.min[1], b.min[1]);
  const overlapZ = Math.min(a.max[2], b.max[2]) - Math.max(a.min[2], b.min[2]);

  const penetration = Math.min(overlapX, overlapY, overlapZ);
  return -Math.max(0, penetration);
}

/**
 * Computes the pair of closest 3D points between two AABBs.
 * Useful for spatial proximity vectors and dynamic clearance line rendering.
 */
export function computeAABBClosestPoints(a: AABB, b: AABB): [[number, number, number], [number, number, number]] {
  const ptA: [number, number, number] = [0, 0, 0];
  const ptB: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < 3; i++) {
    if (a.max[i]! < b.min[i]!) {
      ptA[i] = a.max[i]!;
      ptB[i] = b.min[i]!;
    } else if (b.max[i]! < a.min[i]!) {
      ptA[i] = a.min[i]!;
      ptB[i] = b.max[i]!;
    } else {
      const mid = (Math.max(a.min[i]!, b.min[i]!) + Math.min(a.max[i]!, b.max[i]!)) / 2;
      ptA[i] = mid;
      ptB[i] = mid;
    }
  }

  return [ptA, ptB];
}

function runWasmClearanceSweep(
  partBoxes: readonly { name: string; box: AABB; mesh?: ManifoldSurfaceMesh | undefined }[],
  defaultMinClearance: number,
  specificRules: ClearanceConstraint[],
): { violations: SpatialClearanceViolation[]; pairEvaluations: SpatialClearanceReport["pairEvaluations"] } | null {
  const numMeshes = partBoxes.length;
  if (numMeshes < 2) {
    return { violations: [], pairEvaluations: [] };
  }

  const wasm = getClearanceWasmExports();
  const allocator =
    wasm && typeof wasm.cad_assembly_clearance_sweep === "function" ? getClearanceAllocator(wasm) : null;
  if (!wasm || typeof wasm.cad_assembly_clearance_sweep !== "function" || !allocator) {
    return null;
  }

  const numPairs = (numMeshes * (numMeshes - 1)) >> 1;
  const resolvedConstraints: { i: number; j: number; req: number }[] = [];
  for (let i = 0; i < numMeshes; i++) {
    for (let j = i + 1; j < numMeshes; j++) {
      const req = resolveClearanceRule(partBoxes[i]!.name, partBoxes[j]!.name, defaultMinClearance, specificRules);
      if (req !== defaultMinClearance) {
        resolvedConstraints.push({ i, j, req });
      }
    }
  }
  resolvedConstraints.push({ i: -1, j: -1, req: defaultMinClearance });

  const meshTriPtrs: number[] = new Array(numMeshes).fill(0);
  const meshTriCounts: number[] = new Array(numMeshes).fill(0);
  let meshesMetaPtr = 0;
  let constraintsPtr = 0;
  let outResultsPtr = 0;

  try {
    meshesMetaPtr = allocator.alloc(numMeshes * 64);
    constraintsPtr = allocator.alloc(resolvedConstraints.length * 16);
    outResultsPtr = allocator.alloc(numPairs * 32);
    if (!meshesMetaPtr || !constraintsPtr || !outResultsPtr) {
      return null;
    }

    for (let m = 0; m < numMeshes; m++) {
      const mesh = partBoxes[m]!.mesh;
      if (mesh && mesh.indices.length >= 3 && mesh.indices.length % 3 === 0) {
        const numTris = Math.floor(mesh.indices.length / 3);
        const triPtr = allocator.alloc(numTris * 9 * 8);
        if (!triPtr) return null;
        meshTriPtrs[m] = triPtr;
        meshTriCounts[m] = numTris;
      }
    }

    const buf = wasm.memory.buffer as ArrayBuffer;
    const metaDv = new DataView(buf);

    for (let m = 0; m < numMeshes; m++) {
      const box = partBoxes[m]!.box;
      const base = meshesMetaPtr + m * 64;
      metaDv.setFloat64(base + 0, box.min[0], true);
      metaDv.setFloat64(base + 8, box.min[1], true);
      metaDv.setFloat64(base + 16, box.min[2], true);
      metaDv.setFloat64(base + 24, box.max[0], true);
      metaDv.setFloat64(base + 32, box.max[1], true);
      metaDv.setFloat64(base + 40, box.max[2], true);
      metaDv.setUint32(base + 48, meshTriPtrs[m]!, true);
      metaDv.setInt32(base + 52, meshTriCounts[m]!, true);
      metaDv.setInt32(base + 56, m, true);
      metaDv.setInt32(base + 60, 0, true);

      const numTris = meshTriCounts[m]!;
      const triPtr = meshTriPtrs[m]!;
      const mesh = partBoxes[m]!.mesh;
      if (numTris > 0 && triPtr && mesh) {
        const triView = new Float64Array(buf, triPtr, numTris * 9);
        const verts = mesh.vertices;
        const indices = mesh.indices;
        const numVerts = Math.floor(verts.length / 3);
        for (let t = 0; t < numTris; t++) {
          const tOff = t * 3;
          const v0 = indices[tOff]!;
          const v1 = indices[tOff + 1]!;
          const v2 = indices[tOff + 2]!;
          if (v0 >= numVerts || v1 >= numVerts || v2 >= numVerts) {
            return null;
          }
          const dst = t * 9;
          const p0 = v0 * 3;
          const p1 = v1 * 3;
          const p2 = v2 * 3;
          triView[dst + 0] = verts[p0]!;
          triView[dst + 1] = verts[p0 + 1]!;
          triView[dst + 2] = verts[p0 + 2]!;
          triView[dst + 3] = verts[p1]!;
          triView[dst + 4] = verts[p1 + 1]!;
          triView[dst + 5] = verts[p1 + 2]!;
          triView[dst + 6] = verts[p2]!;
          triView[dst + 7] = verts[p2 + 1]!;
          triView[dst + 8] = verts[p2 + 2]!;
        }
      }
    }

    for (let c = 0; c < resolvedConstraints.length; c++) {
      const rule = resolvedConstraints[c]!;
      const cBase = constraintsPtr + c * 16;
      metaDv.setInt32(cBase + 0, rule.i, true);
      metaDv.setInt32(cBase + 4, rule.j, true);
      metaDv.setFloat64(cBase + 8, rule.req, true);
    }

    wasm.cad_assembly_clearance_sweep(
      meshesMetaPtr,
      numMeshes,
      constraintsPtr,
      resolvedConstraints.length,
      outResultsPtr,
    );

    const outDv = new DataView(wasm.memory.buffer as ArrayBuffer);
    const violations: SpatialClearanceViolation[] = [];
    const pairEvaluations: SpatialClearanceReport["pairEvaluations"] = [];

    for (let p = 0; p < numPairs; p++) {
      const outBase = outResultsPtr + p * 32;
      const i = outDv.getInt32(outBase + 0, true);
      const j = outDv.getInt32(outBase + 4, true);
      const status = outDv.getInt32(outBase + 8, true);
      const distance = outDv.getFloat64(outBase + 16, true);
      const requiredClearance = outDv.getFloat64(outBase + 24, true);

      const pA = partBoxes[i]!;
      const pB = partBoxes[j]!;

      pairEvaluations.push({
        partA: pA.name,
        partB: pB.name,
        distance,
        aabbA: pA.box,
        aabbB: pB.box,
      });

      if (status === 1) {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "collision",
          description: `Geometric collision detected between '${pA.name}' and '${pB.name}' (penetration depth: ${Math.abs(distance).toFixed(4)}).`,
        });
      } else if (status === 2) {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "clearance_violation",
          description: `Clearance violation between '${pA.name}' and '${pB.name}': actual clearance is ${distance.toFixed(4)}, required >= ${requiredClearance.toFixed(4)}.`,
        });
      }
    }

    return { violations, pairEvaluations };
  } catch {
    return null;
  } finally {
    for (const ptr of meshTriPtrs) {
      if (ptr) allocator.free(ptr);
    }
    if (outResultsPtr) allocator.free(outResultsPtr);
    if (constraintsPtr) allocator.free(constraintsPtr);
    if (meshesMetaPtr) allocator.free(meshesMetaPtr);
  }
}

function pointToTriangleDistSqTs(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const abx = bx - ax,
    aby = by - ay,
    abz = bz - az;
  const acx = cx - ax,
    acy = cy - ay,
    acz = cz - az;
  const apx = px - ax,
    apy = py - ay,
    apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;

  const bpx = px - bx,
    bpy = py - by,
    bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const qx = ax + v * abx - px;
    const qy = ay + v * aby - py;
    const qz = az + v * abz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  const cpx = px - cx,
    cpy = py - cy,
    cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const qx = ax + w * acx - px;
    const qy = ay + w * acy - py;
    const qz = az + w * acz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const qx = bx + w * (cx - bx) - px;
    const qy = by + w * (cy - by) - py;
    const qz = bz + w * (cz - bz) - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  const denom = 1.0 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const qx = ax + abx * v + acx * w - px;
  const qy = ay + aby * v + acy * w - py;
  const qz = az + abz * v + acz * w - pz;
  return qx * qx + qy * qy + qz * qz;
}

function segToSegDistSqTs(
  p1x: number,
  p1y: number,
  p1z: number,
  q1x: number,
  q1y: number,
  q1z: number,
  p2x: number,
  p2y: number,
  p2z: number,
  q2x: number,
  q2y: number,
  q2z: number,
): number {
  const d1x = q1x - p1x,
    d1y = q1y - p1y,
    d1z = q1z - p1z;
  const d2x = q2x - p2x,
    d2y = q2y - p2y,
    d2z = q2z - p2z;
  const rx = p1x - p2x,
    ry = p1y - p2y,
    rz = p1z - p2z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;
  if (a <= 1e-15 && e <= 1e-15) return rx * rx + ry * ry + rz * rz;
  if (a <= 1e-15) {
    t = Math.max(0, Math.min(1, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-15) {
      s = Math.max(0, Math.min(1, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom !== 0) s = Math.max(0, Math.min(1, (b * f - c * e) / denom));
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.max(0, Math.min(1, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.max(0, Math.min(1, (b - c) / a));
      }
    }
  }
  const cx = p1x + d1x * s - (p2x + d2x * t);
  const cy = p1y + d1y * s - (p2y + d2y * t);
  const cz = p1z + d1z * s - (p2z + d2z * t);
  return cx * cx + cy * cy + cz * cz;
}

function computeMeshPairMinClearanceTs(meshA: ManifoldSurfaceMesh, meshB: ManifoldSurfaceMesh): number {
  const va = meshA.vertices;
  const ia = meshA.indices;
  const vb = meshB.vertices;
  const ib = meshB.indices;
  let minSq = 1e30;

  for (let i = 0; i < ia.length; i += 3) {
    const i0 = ia[i]! * 3,
      i1 = ia[i + 1]! * 3,
      i2 = ia[i + 2]! * 3;
    const a0x = va[i0]!,
      a0y = va[i0 + 1]!,
      a0z = va[i0 + 2]!;
    const a1x = va[i1]!,
      a1y = va[i1 + 1]!,
      a1z = va[i1 + 2]!;
    const a2x = va[i2]!,
      a2y = va[i2 + 1]!,
      a2z = va[i2 + 2]!;

    const aMinX = Math.min(a0x, a1x, a2x),
      aMaxX = Math.max(a0x, a1x, a2x);
    const aMinY = Math.min(a0y, a1y, a2y),
      aMaxY = Math.max(a0y, a1y, a2y);
    const aMinZ = Math.min(a0z, a1z, a2z),
      aMaxZ = Math.max(a0z, a1z, a2z);

    for (let j = 0; j < ib.length; j += 3) {
      const j0 = ib[j]! * 3,
        j1 = ib[j + 1]! * 3,
        j2 = ib[j + 2]! * 3;
      const b0x = vb[j0]!,
        b0y = vb[j0 + 1]!,
        b0z = vb[j0 + 2]!;
      const b1x = vb[j1]!,
        b1y = vb[j1 + 1]!,
        b1z = vb[j1 + 2]!;
      const b2x = vb[j2]!,
        b2y = vb[j2 + 1]!,
        b2z = vb[j2 + 2]!;

      const bMinX = Math.min(b0x, b1x, b2x),
        bMaxX = Math.max(b0x, b1x, b2x);
      let dx = 0;
      if (aMaxX < bMinX) dx = bMinX - aMaxX;
      else if (bMaxX < aMinX) dx = aMinX - bMaxX;
      if (dx * dx >= minSq) continue;

      const bMinY = Math.min(b0y, b1y, b2y),
        bMaxY = Math.max(b0y, b1y, b2y);
      let dy = 0;
      if (aMaxY < bMinY) dy = bMinY - aMaxY;
      else if (bMaxY < aMinY) dy = aMinY - bMaxY;
      if (dx * dx + dy * dy >= minSq) continue;

      const bMinZ = Math.min(b0z, b1z, b2z),
        bMaxZ = Math.max(b0z, b1z, b2z);
      let dz = 0;
      if (aMaxZ < bMinZ) dz = bMinZ - aMaxZ;
      else if (bMaxZ < aMinZ) dz = aMinZ - bMaxZ;
      if (dx * dx + dy * dy + dz * dz >= minSq) continue;

      let dSq = pointToTriangleDistSqTs(a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      let d = pointToTriangleDistSqTs(a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      if (d < dSq) dSq = d;
      d = pointToTriangleDistSqTs(a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
      if (d < dSq) dSq = d;

      d = pointToTriangleDistSqTs(b0x, b0y, b0z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      if (d < dSq) dSq = d;
      d = pointToTriangleDistSqTs(b1x, b1y, b1z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      if (d < dSq) dSq = d;
      d = pointToTriangleDistSqTs(b2x, b2y, b2z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
      if (d < dSq) dSq = d;

      const aVerts = [
        [a0x, a0y, a0z],
        [a1x, a1y, a1z],
        [a2x, a2y, a2z],
      ] as const;
      const bVerts = [
        [b0x, b0y, b0z],
        [b1x, b1y, b1z],
        [b2x, b2y, b2z],
      ] as const;
      for (let eA = 0; eA < 3; eA++) {
        const p1 = aVerts[eA]!;
        const q1 = aVerts[(eA + 1) % 3]!;
        for (let eB = 0; eB < 3; eB++) {
          const p2 = bVerts[eB]!;
          const q2 = bVerts[(eB + 1) % 3]!;
          d = segToSegDistSqTs(p1[0], p1[1], p1[2], q1[0], q1[1], q1[2], p2[0], p2[1], p2[2], q2[0], q2[1], q2[2]);
          if (d < dSq) dSq = d;
        }
      }
      if (dSq < minSq) minSq = dSq;
    }
  }
  return Math.sqrt(minSq);
}

/**
 * Evaluates spatial clearance and interference across all parts in an Assembly using
 * broadphase AABB culling and optional exact triangle-mesh clearance evaluation.
 *
 * Delegates the full pair sweep to `cad_assembly_clearance_sweep` in WebAssembly linear memory
 * when available, with automatic TypeScript fallback.
 */
export function evaluateAssemblyClearance(
  asm: Assembly,
  defaultMinClearance: number = 0.0,
  specificRules: ClearanceConstraint[] = [],
  options: { exactMesh?: boolean } = {},
): SpatialClearanceReport {
  const exactMesh = options.exactMesh ?? true;
  const partBoxes = asm.parts.map((p, idx) => ({
    name: p.solid.name || `part_${idx}`,
    box: computeSolidAABB(p.solid),
    mesh: exactMesh ? ManifoldWorker.evaluateSolid(p.solid) : undefined,
  }));

  const wasmSweep = runWasmClearanceSweep(partBoxes, defaultMinClearance, specificRules);
  if (wasmSweep) {
    return {
      assemblyName: asm.name,
      isCompliant: wasmSweep.violations.length === 0,
      violations: wasmSweep.violations,
      pairEvaluations: wasmSweep.pairEvaluations,
    };
  }

  const violations: SpatialClearanceViolation[] = [];
  const pairEvaluations: SpatialClearanceReport["pairEvaluations"] = [];

  for (let i = 0; i < partBoxes.length; i++) {
    for (let j = i + 1; j < partBoxes.length; j++) {
      const pA = partBoxes[i]!;
      const pB = partBoxes[j]!;
      const requiredClearance = resolveClearanceRule(pA.name, pB.name, defaultMinClearance, specificRules);
      const aabbDist = computeAABBDistance(pA.box, pB.box);

      let distance = aabbDist;
      let status: "ok" | "collision" | "clearance_violation" = "ok";

      if (aabbDist >= 0 && aabbDist >= requiredClearance) {
        status = "ok";
      } else if (exactMesh && pA.mesh && pB.mesh && pA.mesh.indices.length > 0 && pB.mesh.indices.length > 0) {
        const meshDist = computeMeshPairMinClearanceTs(pA.mesh, pB.mesh);
        if (meshDist <= 1e-9) {
          distance = 0;
          if (aabbDist < -1e-9) {
            status = "collision";
          } else {
            status = requiredClearance > 0 ? "clearance_violation" : "ok";
          }
        } else {
          distance = meshDist;
          status = meshDist < requiredClearance ? "clearance_violation" : "ok";
        }
      } else {
        if (aabbDist < 0) status = "collision";
        else if (aabbDist < requiredClearance) status = "clearance_violation";
      }

      pairEvaluations.push({
        partA: pA.name,
        partB: pB.name,
        distance,
        aabbA: pA.box,
        aabbB: pB.box,
      });

      if (status === "collision") {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "collision",
          description: `Geometric collision detected between '${pA.name}' and '${pB.name}' (penetration depth: ${Math.abs(distance).toFixed(4)}).`,
        });
      } else if (status === "clearance_violation") {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "clearance_violation",
          description: `Clearance violation between '${pA.name}' and '${pB.name}': actual clearance is ${distance.toFixed(4)}, required >= ${requiredClearance.toFixed(4)}.`,
        });
      }
    }
  }

  return {
    assemblyName: asm.name,
    isCompliant: violations.length === 0,
    violations,
    pairEvaluations,
  };
}

/**
 * Verifies spatial clearance and interference across all parts in an Assembly.
 *
 * @param asm Assembly containing named PartEntry objects.
 * @param defaultMinClearance Minimum clearance threshold (e.g. 0.015 for 15mm).
 * @param specificRules Optional pair-specific clearance constraints.
 */
export function verifyAssemblyClearance(
  asm: Assembly,
  defaultMinClearance: number = 0.0,
  specificRules: ClearanceConstraint[] = [],
): SpatialClearanceReport {
  const partBoxes = asm.parts.map((p, idx) => ({
    name: p.solid.name || `part_${idx}`,
    box: computeSolidAABB(p.solid),
  }));

  const wasmSweep = runWasmClearanceSweep(partBoxes, defaultMinClearance, specificRules);
  if (wasmSweep) {
    return {
      assemblyName: asm.name,
      isCompliant: wasmSweep.violations.length === 0,
      violations: wasmSweep.violations,
      pairEvaluations: wasmSweep.pairEvaluations,
    };
  }

  const violations: SpatialClearanceViolation[] = [];
  const pairEvaluations: SpatialClearanceReport["pairEvaluations"] = [];

  for (let i = 0; i < partBoxes.length; i++) {
    for (let j = i + 1; j < partBoxes.length; j++) {
      const pA = partBoxes[i]!;
      const pB = partBoxes[j]!;

      const distance = computeAABBDistance(pA.box, pB.box);
      pairEvaluations.push({
        partA: pA.name,
        partB: pB.name,
        distance,
        aabbA: pA.box,
        aabbB: pB.box,
      });

      // Find required clearance for this pair using prioritized rule matching
      const requiredClearance = resolveClearanceRule(pA.name, pB.name, defaultMinClearance, specificRules);

      if (distance < 0) {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "collision",
          description: `Geometric collision detected between '${pA.name}' and '${pB.name}' (penetration depth: ${Math.abs(distance).toFixed(4)}).`,
        });
      } else if (distance < requiredClearance) {
        violations.push({
          partA: pA.name,
          partB: pB.name,
          actualDistance: distance,
          requiredClearance,
          status: "clearance_violation",
          description: `Clearance violation between '${pA.name}' and '${pB.name}': actual clearance is ${distance.toFixed(4)}, required >= ${requiredClearance.toFixed(4)}.`,
        });
      }
    }
  }

  return {
    assemblyName: asm.name,
    isCompliant: violations.length === 0,
    violations,
    pairEvaluations,
  };
}

/**
 * Computes projected frontal area of a Solid along a projection normal (default [0, 0, 1] for climb).
 * Translates CAD geometry units (mm or m) to SI square meters (m²).
 *
 * Projects the 3D surface mesh triangles onto the 2D plane perpendicular to `normal`
 * and rasterizes their exact 2D silhouette union.
 */
export function computeProjectedFrontalArea(solid: Solid | ManifoldSurfaceMesh, normal: Vec3 = [0, 0, 1]): number {
  const nLen = Math.hypot(normal[0], normal[1], normal[2]);
  const nx = nLen > 1e-12 ? normal[0] / nLen : 0;
  const ny = nLen > 1e-12 ? normal[1] / nLen : 0;
  const nz = nLen > 1e-12 ? normal[2] / nLen : 1;

  // Orthonormal basis (u, v) spanning the projection plane perpendicular to normal
  const ref: Vec3 = Math.abs(nz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  let ux = ny * ref[2] - nz * ref[1];
  let uy = nz * ref[0] - nx * ref[2];
  let uz = nx * ref[1] - ny * ref[0];
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen;
  uy /= uLen;
  uz /= uLen;
  const vx = ny * uz - nz * uy;
  const vy = nz * ux - nx * uz;
  const vz = nx * uy - ny * ux;

  const meshes: ManifoldSurfaceMesh[] = [];
  if ("vertices" in solid) {
    meshes.push(solid);
  } else {
    meshes.push(ManifoldWorker.evaluateSolid(solid));
  }

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let minU = Infinity,
    maxU = -Infinity;
  let minV = Infinity,
    maxV = -Infinity;

  for (const m of meshes) {
    const verts = m.vertices;
    for (let i = 0; i < verts.length; i += 3) {
      const x = verts[i]!;
      const y = verts[i + 1]!;
      const z = verts[i + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;

      const u = x * ux + y * uy + z * uz;
      const v = x * vx + y * vy + z * vz;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }

  if (!Number.isFinite(minU) || !Number.isFinite(minV)) {
    return 0;
  }

  const spanU = maxU - minU;
  const spanV = maxV - minV;
  if (spanU < 1e-12 || spanV < 1e-12) {
    return 0;
  }

  const GRID_RES = 200;
  const grid = new Uint8Array(GRID_RES * GRID_RES);
  const invSpanU = GRID_RES / spanU;
  const invSpanV = GRID_RES / spanV;
  const cellU = spanU / GRID_RES;
  const cellV = spanV / GRID_RES;

  for (const m of meshes) {
    const verts = m.vertices;
    const indices = m.indices;
    for (let i = 0; i < indices.length; i += 3) {
      const i0 = indices[i]! * 3;
      const i1 = indices[i + 1]! * 3;
      const i2 = indices[i + 2]! * 3;

      const u0 = verts[i0]! * ux + verts[i0 + 1]! * uy + verts[i0 + 2]! * uz;
      const v0 = verts[i0]! * vx + verts[i0 + 1]! * vy + verts[i0 + 2]! * vz;
      const u1 = verts[i1]! * ux + verts[i1 + 1]! * uy + verts[i1 + 2]! * uz;
      const v1 = verts[i1]! * vx + verts[i1 + 1]! * vy + verts[i1 + 2]! * vz;
      const u2 = verts[i2]! * ux + verts[i2 + 1]! * uy + verts[i2 + 2]! * uz;
      const v2 = verts[i2]! * vx + verts[i2 + 1]! * vy + verts[i2 + 2]! * vz;

      const det = (u1 - u0) * (v2 - v0) - (u2 - u0) * (v1 - v0);
      if (Math.abs(det) < 1e-12) continue;
      const invDet = 1.0 / det;

      const tMinU = Math.min(u0, u1, u2);
      const tMaxU = Math.max(u0, u1, u2);
      const tMinV = Math.min(v0, v1, v2);
      const tMaxV = Math.max(v0, v1, v2);

      const ixMin = Math.max(0, Math.floor((tMinU - minU) * invSpanU));
      const ixMax = Math.min(GRID_RES - 1, Math.floor((tMaxU - minU) * invSpanU));
      const iyMin = Math.max(0, Math.floor((tMinV - minV) * invSpanV));
      const iyMax = Math.min(GRID_RES - 1, Math.floor((tMaxV - minV) * invSpanV));

      for (let iy = iyMin; iy <= iyMax; iy++) {
        const cv = minV + (iy + 0.5) * cellV;
        const rowOffset = iy * GRID_RES;
        for (let ix = ixMin; ix <= ixMax; ix++) {
          if (grid[rowOffset + ix]) continue;
          const cu = minU + (ix + 0.5) * cellU;
          const w1 = ((cu - u0) * (v2 - v0) - (u2 - u0) * (cv - v0)) * invDet;
          const w2 = ((u1 - u0) * (cv - v0) - (cu - u0) * (v1 - v0)) * invDet;
          const w0 = 1.0 - w1 - w2;
          if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) {
            grid[rowOffset + ix] = 1;
          }
        }
      }
    }
  }

  let occupied = 0;
  for (let i = 0; i < grid.length; i++) {
    occupied += grid[i]!;
  }

  const rawArea = (occupied / (GRID_RES * GRID_RES)) * (spanU * spanV);
  const dx = Math.abs(maxX - minX);
  const dy = Math.abs(maxY - minY);
  const dz = Math.abs(maxZ - minZ);

  let areaM2 = rawArea;
  // Convert mm² -> m² if dimensions are in millimeters (> 1.0)
  if (dx > 1.0 || dy > 1.0 || dz > 1.0) {
    areaM2 *= 1e-6;
  }

  return Math.round(areaM2 * 10000) / 10000;
}
