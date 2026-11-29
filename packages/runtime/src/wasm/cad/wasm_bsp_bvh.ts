// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly 3D CAD Spatial BVH, Triangle-Triangle Clearance, and BSP Polygon Splitting Kernel.
 *
 * Provides zero-allocation linear-memory implementations of:
 * - Signed AABB-to-AABB Euclidean distance & penetration depth (`cad_aabb_distance`)
 * - Fast slab-method Ray-AABB intersection scanning (`cad_bvh_raycast`)
 * - Exact 3D Triangle-to-Triangle squared Euclidean distance (`cad_tri_tri_min_distance_sq`)
 * - Broadphase-culled Mesh-to-Mesh exact minimum clearance (`cad_mesh_pair_min_clearance`)
 * - Assembly-wide broadphase + exact mesh clearance sweep (`cad_assembly_clearance_sweep`)
 * - 3D CSG BSP polygon classification and spanning split (`cad_bsp_split_polygon`)
 * - Whole-tree linear-memory 3D CSG BSP boolean operations (`cad_csg_boolean`)
 * - Exact signed tetrahedral volume & surface area (`cad_mesh_volume_area`)
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";

/**
 * Computes the signed Euclidean distance between two 3D AABBs (`aPtr` and `bPtr`,
 * each 6 f64s: [minX, minY, minZ, maxX, maxY, maxZ]).
 * Returns > 0 for separated boxes, 0 for touching, < 0 for penetration depth.
 */
export function cad_aabb_distance(aPtr: usize, bPtr: usize): f64 {
  const aMinX = load<f64>(aPtr + 0);
  const aMinY = load<f64>(aPtr + 8);
  const aMinZ = load<f64>(aPtr + 16);
  const aMaxX = load<f64>(aPtr + 24);
  const aMaxY = load<f64>(aPtr + 32);
  const aMaxZ = load<f64>(aPtr + 40);

  const bMinX = load<f64>(bPtr + 0);
  const bMinY = load<f64>(bPtr + 8);
  const bMinZ = load<f64>(bPtr + 16);
  const bMaxX = load<f64>(bPtr + 24);
  const bMaxY = load<f64>(bPtr + 32);
  const bMaxZ = load<f64>(bPtr + 40);

  let dx: f64 = 0.0;
  if (aMaxX < bMinX) dx = bMinX - aMaxX;
  else if (bMaxX < aMinX) dx = aMinX - bMaxX;

  let dy: f64 = 0.0;
  if (aMaxY < bMinY) dy = bMinY - aMaxY;
  else if (bMaxY < aMinY) dy = aMinY - bMaxY;

  let dz: f64 = 0.0;
  if (aMaxZ < bMinZ) dz = bMinZ - aMaxZ;
  else if (bMaxZ < aMinZ) dz = aMinZ - bMaxZ;

  if (dx > 0.0 || dy > 0.0 || dz > 0.0) {
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  const overlapX = Math.min(aMaxX, bMaxX) - Math.max(aMinX, bMinX);
  const overlapY = Math.min(aMaxY, bMaxY) - Math.max(aMinY, bMinY);
  const overlapZ = Math.min(aMaxZ, bMaxZ) - Math.max(aMinZ, bMinZ);
  const pen = Math.min(overlapX, Math.min(overlapY, overlapZ));
  return -Math.max(0.0, pen);
}

@inline
function testRayAabb(
  base: usize,
  ox: f64,
  oy: f64,
  oz: f64,
  dx: f64,
  dy: f64,
  dz: f64
): f64 {
  const minX = load<f64>(base + 0);
  const minY = load<f64>(base + 8);
  const minZ = load<f64>(base + 16);
  const maxX = load<f64>(base + 24);
  const maxY = load<f64>(base + 32);
  const maxZ = load<f64>(base + 40);

  let tMin: f64 = -1e30;
  let tMax: f64 = 1e30;

  // X slab
  if (Math.abs(dx) < 1e-12) {
    if (ox < minX || ox > maxX) return -1.0;
  } else {
    let t1 = (minX - ox) / dx;
    let t2 = (maxX - ox) / dx;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1.0;
  }

  // Y slab
  if (Math.abs(dy) < 1e-12) {
    if (oy < minY || oy > maxY) return -1.0;
  } else {
    let t1 = (minY - oy) / dy;
    let t2 = (maxY - oy) / dy;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1.0;
  }

  // Z slab
  if (Math.abs(dz) < 1e-12) {
    if (oz < minZ || oz > maxZ) return -1.0;
  } else {
    let t1 = (minZ - oz) / dz;
    let t2 = (maxZ - oz) / dz;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return -1.0;
  }

  if (tMax < 0.0) return -1.0;
  return tMin >= 0.0 ? tMin : 0.0;
}

/**
 * Performs slab-method raycast against `numItems` AABBs in linear memory (`aabbsPtr`, 6 f64s each).
 * Writes `[closestDist, hitX, hitY, hitZ]` to `hitOutPtr` (4 f64s) and returns the hit item ID (or -1).
 */
export function cad_bvh_raycast(
  numItems: i32,
  aabbsPtr: usize,
  idsPtr: usize,
  rayOriginPtr: usize,
  rayDirPtr: usize,
  maxDist: f64,
  hitOutPtr: usize
): i32 {
  const ox = load<f64>(rayOriginPtr + 0);
  const oy = load<f64>(rayOriginPtr + 8);
  const oz = load<f64>(rayOriginPtr + 16);

  let dx = load<f64>(rayDirPtr + 0);
  let dy = load<f64>(rayDirPtr + 8);
  let dz = load<f64>(rayDirPtr + 16);
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len <= 1e-15) return -1;
  dx /= len;
  dy /= len;
  dz /= len;

  let closestDist = maxDist;
  let closestId: i32 = -1;

  for (let i: i32 = 0; i < numItems; i++) {
    const base = aabbsPtr + (((i * 6) as usize) << 3);
    const tHit = testRayAabb(base, ox, oy, oz, dx, dy, dz);
    if (tHit >= 0.0 && tHit < closestDist) {
      closestDist = tHit;
      closestId = load<i32>(idsPtr + ((i as usize) << 2));
    }
  }

  if (closestId >= 0) {
    store<f64>(hitOutPtr + 0, closestDist);
    store<f64>(hitOutPtr + 8, ox + dx * closestDist);
    store<f64>(hitOutPtr + 16, oy + dy * closestDist);
    store<f64>(hitOutPtr + 24, oz + dz * closestDist);
  }
  return closestId;
}

/**
 * Traverses a hierarchical BVH node tree in linear memory (`nodesPtr`) using a fixed-size
 * depth-first stack. Each node is 64 bytes:
 * - 0..47: 6 f64s [minX, minY, minZ, maxX, maxY, maxZ] (48 bytes)
 * - 48..51: i32 leftChild index (-1 if leaf)
 * - 52..55: i32 rightChild index (-1 if leaf)
 * - 56..59: i32 itemId (-1 if internal)
 * - 60..63: i32 itemCount / flags
 */
export function cad_bvh_tree_raycast(
  numNodes: i32,
  nodesPtr: usize,
  rayOriginPtr: usize,
  rayDirPtr: usize,
  maxDist: f64,
  hitOutPtr: usize
): i32 {
  if (numNodes <= 0) return -1;

  const ox = load<f64>(rayOriginPtr + 0);
  const oy = load<f64>(rayOriginPtr + 8);
  const oz = load<f64>(rayOriginPtr + 16);

  let dx = load<f64>(rayDirPtr + 0);
  let dy = load<f64>(rayDirPtr + 8);
  let dz = load<f64>(rayDirPtr + 16);
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (len <= 1e-15) return -1;
  dx /= len;
  dy /= len;
  dz /= len;

  let closestDist = maxDist;
  let closestId: i32 = -1;

  // Root bounding box test
  const rootHit = testRayAabb(nodesPtr, ox, oy, oz, dx, dy, dz);
  if (rootHit < 0.0 || rootHit > closestDist) return -1;

  const stack = new StaticArray<i32>(64);
  let stackPtr: i32 = 0;
  stack[stackPtr] = 0;
  stackPtr++;

  while (stackPtr > 0) {
    stackPtr--;
    const nodeIdx = stack[stackPtr];
    const nodeBase = nodesPtr + (((nodeIdx as usize) << 6)); // * 64

    const leftChild = load<i32>(nodeBase + 48);
    const rightChild = load<i32>(nodeBase + 52);
    const itemId = load<i32>(nodeBase + 56);

    // Leaf node
    if (leftChild < 0 && rightChild < 0) {
      if (itemId >= 0) {
        const hitT = testRayAabb(nodeBase, ox, oy, oz, dx, dy, dz);
        if (hitT >= 0.0 && hitT < closestDist) {
          closestDist = hitT;
          closestId = itemId;
        }
      }
      continue;
    }

    // Internal node: test children
    let leftDist: f64 = -1.0;
    let rightDist: f64 = -1.0;

    if (leftChild >= 0 && leftChild < numNodes) {
      const leftBase = nodesPtr + (((leftChild as usize) << 6));
      leftDist = testRayAabb(leftBase, ox, oy, oz, dx, dy, dz);
    }
    if (rightChild >= 0 && rightChild < numNodes) {
      const rightBase = nodesPtr + (((rightChild as usize) << 6));
      rightDist = testRayAabb(rightBase, ox, oy, oz, dx, dy, dz);
    }

    // Traverse closer child first (push farther child first)
    if (leftDist >= 0.0 && leftDist <= closestDist && rightDist >= 0.0 && rightDist <= closestDist) {
      if (leftDist < rightDist) {
        if (stackPtr < 63) {
          stack[stackPtr] = rightChild;
          stackPtr++;
          stack[stackPtr] = leftChild;
          stackPtr++;
        }
      } else {
        if (stackPtr < 63) {
          stack[stackPtr] = leftChild;
          stackPtr++;
          stack[stackPtr] = rightChild;
          stackPtr++;
        }
      }
    } else if (leftDist >= 0.0 && leftDist <= closestDist) {
      if (stackPtr < 64) {
        stack[stackPtr] = leftChild;
        stackPtr++;
      }
    } else if (rightDist >= 0.0 && rightDist <= closestDist) {
      if (stackPtr < 64) {
        stack[stackPtr] = rightChild;
        stackPtr++;
      }
    }
  }

  if (closestId >= 0) {
    store<f64>(hitOutPtr + 0, closestDist);
    store<f64>(hitOutPtr + 8, ox + dx * closestDist);
    store<f64>(hitOutPtr + 16, oy + dy * closestDist);
    store<f64>(hitOutPtr + 24, oz + dz * closestDist);
  }
  return closestId;
}

@inline
function pointToTriangleDistSq(
  px: f64,
  py: f64,
  pz: f64,
  ax: f64,
  ay: f64,
  az: f64,
  bx: f64,
  by: f64,
  bz: f64,
  cx: f64,
  cy: f64,
  cz: f64
): f64 {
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
  if (d1 <= 0.0 && d2 <= 0.0) {
    return apx * apx + apy * apy + apz * apz;
  }

  const bpx = px - bx,
    bpy = py - by,
    bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0.0 && d4 <= d3) {
    return bpx * bpx + bpy * bpy + bpz * bpz;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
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
  if (d6 >= 0.0 && d5 <= d6) {
    return cpx * cpx + cpy * cpy + cpz * cpz;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
    const w = d2 / (d2 - d6);
    const qx = ax + w * acx - px;
    const qy = ay + w * acy - py;
    const qz = az + w * acz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0) {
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

@inline
function segToSegDistSq(
  p1x: f64,
  p1y: f64,
  p1z: f64,
  q1x: f64,
  q1y: f64,
  q1z: f64,
  p2x: f64,
  p2y: f64,
  p2z: f64,
  q2x: f64,
  q2y: f64,
  q2z: f64
): f64 {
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

  let s: f64 = 0.0;
  let t: f64 = 0.0;

  if (a <= 1e-15 && e <= 1e-15) {
    return rx * rx + ry * ry + rz * rz;
  }
  if (a <= 1e-15) {
    t = Math.max(0.0, Math.min(1.0, f / e));
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-15) {
      s = Math.max(0.0, Math.min(1.0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      if (denom != 0.0) {
        s = Math.max(0.0, Math.min(1.0, (b * f - c * e) / denom));
      }
      t = (b * s + f) / e;
      if (t < 0.0) {
        t = 0.0;
        s = Math.max(0.0, Math.min(1.0, -c / a));
      } else if (t > 1.0) {
        t = 1.0;
        s = Math.max(0.0, Math.min(1.0, (b - c) / a));
      }
    }
  }

  const cx = p1x + d1x * s - (p2x + d2x * t);
  const cy = p1y + d1y * s - (p2y + d2y * t);
  const cz = p1z + d1z * s - (p2z + d2z * t);
  return cx * cx + cy * cy + cz * cz;
}

/**
 * Computes the exact minimum squared distance between two 3D triangles
 * (`triAPtr` and `triBPtr`, each 9 f64s: [x0,y0,z0, x1,y1,z1, x2,y2,z2]).
 */
export function cad_tri_tri_min_distance_sq(triAPtr: usize, triBPtr: usize): f64 {
  const a0x = load<f64>(triAPtr + 0),
    a0y = load<f64>(triAPtr + 8),
    a0z = load<f64>(triAPtr + 16);
  const a1x = load<f64>(triAPtr + 24),
    a1y = load<f64>(triAPtr + 32),
    a1z = load<f64>(triAPtr + 40);
  const a2x = load<f64>(triAPtr + 48),
    a2y = load<f64>(triAPtr + 56),
    a2z = load<f64>(triAPtr + 64);

  const b0x = load<f64>(triBPtr + 0),
    b0y = load<f64>(triBPtr + 8),
    b0z = load<f64>(triBPtr + 16);
  const b1x = load<f64>(triBPtr + 24),
    b1y = load<f64>(triBPtr + 32),
    b1z = load<f64>(triBPtr + 40);
  const b2x = load<f64>(triBPtr + 48),
    b2y = load<f64>(triBPtr + 56),
    b2z = load<f64>(triBPtr + 64);

  let minSq = pointToTriangleDistSq(a0x, a0y, a0z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
  let d = pointToTriangleDistSq(a1x, a1y, a1z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
  if (d < minSq) minSq = d;
  d = pointToTriangleDistSq(a2x, a2y, a2z, b0x, b0y, b0z, b1x, b1y, b1z, b2x, b2y, b2z);
  if (d < minSq) minSq = d;

  d = pointToTriangleDistSq(b0x, b0y, b0z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
  if (d < minSq) minSq = d;
  d = pointToTriangleDistSq(b1x, b1y, b1z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
  if (d < minSq) minSq = d;
  d = pointToTriangleDistSq(b2x, b2y, b2z, a0x, a0y, a0z, a1x, a1y, a1z, a2x, a2y, a2z);
  if (d < minSq) minSq = d;

  // 9 edge-edge pairs
  for (let i: i32 = 0; i < 3; i++) {
    const p1x = i == 0 ? a0x : i == 1 ? a1x : a2x;
    const p1y = i == 0 ? a0y : i == 1 ? a1y : a2y;
    const p1z = i == 0 ? a0z : i == 1 ? a1z : a2z;
    const q1x = i == 0 ? a1x : i == 1 ? a2x : a0x;
    const q1y = i == 0 ? a1y : i == 1 ? a2y : a0y;
    const q1z = i == 0 ? a1z : i == 1 ? a2z : a0z;

    for (let j: i32 = 0; j < 3; j++) {
      const p2x = j == 0 ? b0x : j == 1 ? b1x : b2x;
      const p2y = j == 0 ? b0y : j == 1 ? b1y : b2y;
      const p2z = j == 0 ? b0z : j == 1 ? b1z : b2z;
      const q2x = j == 0 ? b1x : j == 1 ? b2x : b0x;
      const q2y = j == 0 ? b1y : j == 1 ? b2y : b0y;
      const q2z = j == 0 ? b1z : j == 1 ? b2z : b0z;

      d = segToSegDistSq(p1x, p1y, p1z, q1x, q1y, q1z, p2x, p2y, p2z, q2x, q2y, q2z);
      if (d < minSq) minSq = d;
    }
  }

  return minSq;
}

/**
 * Evaluates the exact minimum Euclidean distance between two triangle meshes in linear memory
 * (`trisAPtr`: `numTrisA * 9` f64s, `trisBPtr`: `numTrisB * 9` f64s) with per-triangle AABB culling.
 */
export function cad_mesh_pair_min_clearance(
  numTrisA: i32,
  trisAPtr: usize,
  numTrisB: i32,
  trisBPtr: usize,
  earlyExitThreshold: f64
): f64 {
  let minSq: f64 = 1e30;
  const threshSq = earlyExitThreshold > 0.0 ? earlyExitThreshold * earlyExitThreshold : 0.0;

  for (let i: i32 = 0; i < numTrisA; i++) {
    const aPtr = trisAPtr + (((i * 9) as usize) << 3);
    const a0x = load<f64>(aPtr + 0),
      a0y = load<f64>(aPtr + 8),
      a0z = load<f64>(aPtr + 16);
    const a1x = load<f64>(aPtr + 24),
      a1y = load<f64>(aPtr + 32),
      a1z = load<f64>(aPtr + 40);
    const a2x = load<f64>(aPtr + 48),
      a2y = load<f64>(aPtr + 56),
      a2z = load<f64>(aPtr + 64);

    const aMinX = Math.min(a0x, Math.min(a1x, a2x));
    const aMaxX = Math.max(a0x, Math.max(a1x, a2x));
    const aMinY = Math.min(a0y, Math.min(a1y, a2y));
    const aMaxY = Math.max(a0y, Math.max(a1y, a2y));
    const aMinZ = Math.min(a0z, Math.min(a1z, a2z));
    const aMaxZ = Math.max(a0z, Math.max(a1z, a2z));

    for (let j: i32 = 0; j < numTrisB; j++) {
      const bPtr = trisBPtr + (((j * 9) as usize) << 3);
      const b0x = load<f64>(bPtr + 0),
        b0y = load<f64>(bPtr + 8),
        b0z = load<f64>(bPtr + 16);
      const b1x = load<f64>(bPtr + 24),
        b1y = load<f64>(bPtr + 32),
        b1z = load<f64>(bPtr + 40);
      const b2x = load<f64>(bPtr + 48),
        b2y = load<f64>(bPtr + 56),
        b2z = load<f64>(bPtr + 64);

      const bMinX = Math.min(b0x, Math.min(b1x, b2x));
      const bMaxX = Math.max(b0x, Math.max(b1x, b2x));
      let dx: f64 = 0.0;
      if (aMaxX < bMinX) dx = bMinX - aMaxX;
      else if (bMaxX < aMinX) dx = aMinX - bMaxX;
      if (dx * dx >= minSq) continue;

      const bMinY = Math.min(b0y, Math.min(b1y, b2y));
      const bMaxY = Math.max(b0y, Math.max(b1y, b2y));
      let dy: f64 = 0.0;
      if (aMaxY < bMinY) dy = bMinY - aMaxY;
      else if (bMaxY < aMinY) dy = aMinY - bMaxY;
      if (dx * dx + dy * dy >= minSq) continue;

      const bMinZ = Math.min(b0z, Math.min(b1z, b2z));
      const bMaxZ = Math.max(b0z, Math.max(b1z, b2z));
      let dz: f64 = 0.0;
      if (aMaxZ < bMinZ) dz = bMinZ - aMaxZ;
      else if (bMaxZ < aMinZ) dz = aMinZ - bMaxZ;
      if (dx * dx + dy * dy + dz * dz >= minSq) continue;

      const dSq = cad_tri_tri_min_distance_sq(aPtr, bPtr);
      if (dSq < minSq) {
        minSq = dSq;
        if (minSq <= threshSq) {
          return Math.sqrt(minSq);
        }
      }
    }
  }

  return Math.sqrt(minSq);
}

/**
 * Classifies and splits a 3D convex polygon (`numVerts` vertices at `vertsPtr`, 3 f64s each)
 * against a BSP plane (`planeNormalPtr` [nx, ny, nz] and `planeW`).
 * Writes front vertices to `frontOutPtr`, back vertices to `backOutPtr`,
 * and `[numFrontVerts, numBackVerts]` (2 i32s) to `countsOutPtr`.
 * Returns polygon classification:
 *   0 = COPLANAR, 1 = FRONT, 2 = BACK, 3 = SPANNING
 */
export function cad_bsp_split_polygon(
  numVerts: i32,
  vertsPtr: usize,
  planeNormalPtr: usize,
  planeW: f64,
  frontOutPtr: usize,
  backOutPtr: usize,
  countsOutPtr: usize
): i32 {
  const EPS: f64 = 1e-5;
  const nx = load<f64>(planeNormalPtr + 0);
  const ny = load<f64>(planeNormalPtr + 8);
  const nz = load<f64>(planeNormalPtr + 16);

  let polygonType: i32 = 0;
  for (let i: i32 = 0; i < numVerts; i++) {
    const off = ((i * 3) as usize) << 3;
    const vx = load<f64>(vertsPtr + off + 0);
    const vy = load<f64>(vertsPtr + off + 8);
    const vz = load<f64>(vertsPtr + off + 16);
    const t = nx * vx + ny * vy + nz * vz - planeW;
    const vType: i32 = t < -EPS ? 2 : t > EPS ? 1 : 0;
    polygonType |= vType;
  }

  if (polygonType != 3) {
    store<i32>(countsOutPtr + 0, 0);
    store<i32>(countsOutPtr + 4, 0);
    return polygonType;
  }

  let nFront: i32 = 0;
  let nBack: i32 = 0;

  for (let i: i32 = 0; i < numVerts; i++) {
    const j = (i + 1) % numVerts;
    const offI = ((i * 3) as usize) << 3;
    const offJ = ((j * 3) as usize) << 3;

    const ix = load<f64>(vertsPtr + offI + 0);
    const iy = load<f64>(vertsPtr + offI + 8);
    const iz = load<f64>(vertsPtr + offI + 16);
    const jx = load<f64>(vertsPtr + offJ + 0);
    const jy = load<f64>(vertsPtr + offJ + 8);
    const jz = load<f64>(vertsPtr + offJ + 16);

    const ti = nx * ix + ny * iy + nz * iz - planeW;
    const tj = nx * jx + ny * jy + nz * jz - planeW;
    const typeI: i32 = ti < -EPS ? 2 : ti > EPS ? 1 : 0;
    const typeJ: i32 = tj < -EPS ? 2 : tj > EPS ? 1 : 0;

    if (typeI != 2) {
      const fOff = ((nFront * 3) as usize) << 3;
      store<f64>(frontOutPtr + fOff + 0, ix);
      store<f64>(frontOutPtr + fOff + 8, iy);
      store<f64>(frontOutPtr + fOff + 16, iz);
      nFront++;
    }
    if (typeI != 1) {
      const bOff = ((nBack * 3) as usize) << 3;
      store<f64>(backOutPtr + bOff + 0, ix);
      store<f64>(backOutPtr + bOff + 8, iy);
      store<f64>(backOutPtr + bOff + 16, iz);
      nBack++;
    }

    if ((typeI | typeJ) == 3) {
      const dx = jx - ix;
      const dy = jy - iy;
      const dz = jz - iz;
      const denom = nx * dx + ny * dy + nz * dz;
      const alpha = Math.abs(denom) > 1e-15 ? (planeW - (nx * ix + ny * iy + nz * iz)) / denom : 0.5;
      const sx = ix + dx * alpha;
      const sy = iy + dy * alpha;
      const sz = iz + dz * alpha;

      const fOff = ((nFront * 3) as usize) << 3;
      store<f64>(frontOutPtr + fOff + 0, sx);
      store<f64>(frontOutPtr + fOff + 8, sy);
      store<f64>(frontOutPtr + fOff + 16, sz);
      nFront++;

      const bOff = ((nBack * 3) as usize) << 3;
      store<f64>(backOutPtr + bOff + 0, sx);
      store<f64>(backOutPtr + bOff + 8, sy);
      store<f64>(backOutPtr + bOff + 16, sz);
      nBack++;
    }
  }

  store<i32>(countsOutPtr + 0, nFront);
  store<i32>(countsOutPtr + 4, nBack);
  return 3;
}

@inline
function seg2dToSeg2dDistSq(
  ax: f64,
  ay: f64,
  bx: f64,
  by: f64,
  cx: f64,
  cy: f64,
  dx: f64,
  dy: f64
): f64 {
  return segToSegDistSq(ax, ay, 0.0, bx, by, 0.0, cx, cy, 0.0, dx, dy, 0.0);
}

/**
 * Evaluates the exact minimum edge-to-edge Euclidean clearance between two 2D PCB traces
 * (`pts1Ptr`: `nPts1 * 2` f64s with width `w1`, `pts2Ptr`: `nPts2 * 2` f64s with width `w2`).
 */
export function ecad_drc_trace_pair_min_clearance(
  nPts1: i32,
  pts1Ptr: usize,
  w1: f64,
  nPts2: i32,
  pts2Ptr: usize,
  w2: f64
): f64 {
  if (nPts1 < 2 || nPts2 < 2) return 1e30;
  let minCenterSq: f64 = 1e30;
  for (let i: i32 = 0; i < nPts1 - 1; i++) {
    const off1 = ((i * 2) as usize) << 3;
    const ax = load<f64>(pts1Ptr + off1 + 0);
    const ay = load<f64>(pts1Ptr + off1 + 8);
    const bx = load<f64>(pts1Ptr + off1 + 16);
    const by = load<f64>(pts1Ptr + off1 + 24);
    for (let j: i32 = 0; j < nPts2 - 1; j++) {
      const off2 = ((j * 2) as usize) << 3;
      const cx = load<f64>(pts2Ptr + off2 + 0);
      const cy = load<f64>(pts2Ptr + off2 + 8);
      const dx = load<f64>(pts2Ptr + off2 + 16);
      const dy = load<f64>(pts2Ptr + off2 + 24);
      const dSq = seg2dToSeg2dDistSq(ax, ay, bx, by, cx, cy, dx, dy);
      if (dSq < minCenterSq) minCenterSq = dSq;
    }
  }
  return Math.sqrt(minCenterSq) - 0.5 * (w1 + w2);
}

/**
 * Computes the signed/unsigned 2D distance from a point `(px, py)` to a 2D polygon boundary
 * (`polyPtr`: `nVerts * 2` f64s). Returns 0.0 if `(px, py)` is strictly inside the polygon.
 */
export function ecad_drc_point_to_polygon_dist(
  px: f64,
  py: f64,
  nVerts: i32,
  polyPtr: usize
): f64 {
  if (nVerts < 3) return 1e30;
  let inside: bool = false;
  let minEdgeSq: f64 = 1e30;

  for (let i: i32 = 0, j: i32 = nVerts - 1; i < nVerts; j = i++) {
    const offI = ((i * 2) as usize) << 3;
    const offJ = ((j * 2) as usize) << 3;
    const xi = load<f64>(polyPtr + offI + 0);
    const yi = load<f64>(polyPtr + offI + 8);
    const xj = load<f64>(polyPtr + offJ + 0);
    const yj = load<f64>(polyPtr + offJ + 8);

    if (yi > py != yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-30) + xi) {
      inside = !inside;
    }

    const dx = xj - xi;
    const dy = yj - yi;
    const lenSq = dx * dx + dy * dy;
    let t: f64 = 0.0;
    if (lenSq > 1e-18) {
      t = Math.max(0.0, Math.min(1.0, ((px - xi) * dx + (py - yi) * dy) / lenSq));
    }
    const cx = xi + t * dx - px;
    const cy = yi + t * dy - py;
    const dSq = cx * cx + cy * cy;
    if (dSq < minEdgeSq) minEdgeSq = dSq;
  }

  return inside ? 0.0 : Math.sqrt(minEdgeSq);
}

/**
 * Multiplies two 4x4 affine transformation matrices in linear memory (`aPtr` and `bPtr`,
 * 16 f64s each in row-major order), writing the product to `outPtr`.
 */
export function scad_multiply_mat4(aPtr: usize, bPtr: usize, outPtr: usize): void {
  const res = new StaticArray<f64>(16);
  for (let r: i32 = 0; r < 4; r++) {
    for (let c: i32 = 0; c < 4; c++) {
      let sum: f64 = 0.0;
      for (let k: i32 = 0; k < 4; k++) {
        sum +=
          load<f64>(aPtr + (((r * 4 + k) as usize) << 3)) *
          load<f64>(bPtr + (((k * 4 + c) as usize) << 3));
      }
      unchecked((res[r * 4 + c] = sum));
    }
  }
  for (let i: i32 = 0; i < 16; i++) {
    store<f64>(outPtr + ((i as usize) << 3), unchecked(res[i]));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Whole-Tree Linear-Memory BSP CSG Engine, Mesh Metrics & Assembly Clearance Sweep
// ─────────────────────────────────────────────────────────────────────────────

const CSG_EPSILON: f64 = 1e-5;
const CSG_MAX_BSP_DEPTH: i32 = 64;
const CSG_POLY_STRIDE: usize = 48;
const CSG_NODE_STRIDE: usize = 48;

/**
 * Frees a linear-memory buffer previously allocated via `atomicChunkAlloc`
 * (such as output buffers returned by `cad_csg_boolean`).
 */
export function cad_free_buffer(ptr: usize): void {
  atomicChunkFree(ptr);
}

/**
 * Computes exact signed tetrahedral volume and total surface area of a triangle mesh
 * (`vertsPtr`: packed f64 `[x, y, z, ...]`, `idxPtr`: packed u32/i32 `[i0, i1, i2, ...]`).
 * Writes `[volume: f64, surfaceArea: f64]` (16 bytes) to `outPtr`.
 */
export function cad_mesh_volume_area(
  vertsPtr: usize,
  idxPtr: usize,
  numTris: i32,
  outPtr: usize,
): void {
  if (outPtr == 0) return;
  if (numTris <= 0 || vertsPtr == 0 || idxPtr == 0) {
    store<f64>(outPtr + 0, 0.0);
    store<f64>(outPtr + 8, 0.0);
    return;
  }

  let signedVol6: f64 = 0.0;
  let totalArea: f64 = 0.0;

  for (let t: i32 = 0; t < numTris; t++) {
    const triOff = (<usize>t * 3) << 2;
    const i0 = load<u32>(idxPtr + triOff + 0) as usize;
    const i1 = load<u32>(idxPtr + triOff + 4) as usize;
    const i2 = load<u32>(idxPtr + triOff + 8) as usize;

    const p0 = vertsPtr + i0 * 24;
    const p1 = vertsPtr + i1 * 24;
    const p2 = vertsPtr + i2 * 24;

    const x0 = load<f64>(p0 + 0);
    const y0 = load<f64>(p0 + 8);
    const z0 = load<f64>(p0 + 16);

    const x1 = load<f64>(p1 + 0);
    const y1 = load<f64>(p1 + 8);
    const z1 = load<f64>(p1 + 16);

    const x2 = load<f64>(p2 + 0);
    const y2 = load<f64>(p2 + 8);
    const z2 = load<f64>(p2 + 16);

    // Cross product p1 x p2 for signed tetrahedron volume with origin
    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    signedVol6 += x0 * cx + y0 * cy + z0 * cz;

    // Triangle surface area = 0.5 * ||(p1 - p0) x (p2 - p0)||
    const ux = x1 - x0;
    const uy = y1 - y0;
    const uz = z1 - z0;
    const vx = x2 - x0;
    const vy = y2 - y0;
    const vz = z2 - z0;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    totalArea += 0.5 * Math.sqrt(nx * nx + ny * ny + nz * nz);
  }

  store<f64>(outPtr + 0, Math.abs(signedVol6) / 6.0);
  store<f64>(outPtr + 8, totalArea);
}

@inline
function growCsgBuffer(oldPtr: usize, oldBytes: usize, newBytes: usize): usize {
  const newPtr = atomicChunkAlloc(newBytes as u32) as usize;
  if (oldPtr != 0) {
    if (oldBytes > 0 && newPtr != 0) {
      memory.copy(newPtr, oldPtr, oldBytes);
    }
    atomicChunkFree(oldPtr);
  }
  return newPtr;
}

@unmanaged
class CsgBspArena {
  vertsPtr: usize;
  vertLen: i32;
  vertCap: i32;

  polysPtr: usize;
  polyLen: i32;
  polyCap: i32;

  nodesPtr: usize;
  nodeLen: i32;
  nodeCap: i32;

  scratchTypesPtr: usize;
  scratchFrontPtr: usize;
  scratchBackPtr: usize;
  scratchCap: i32;

  stackPtr: usize;
  stackCap: i32;

  splitCpHead: i32;
  splitFHead: i32;
  splitBHead: i32;

  init(initialTris: i32): void {
    const baseTris = initialTris > 16 ? initialTris : 16;
    this.vertCap = baseTris * 6;
    this.vertLen = 0;
    this.vertsPtr = atomicChunkAlloc(((<usize>this.vertCap) * 24) as u32) as usize;

    this.polyCap = baseTris * 2;
    this.polyLen = 0;
    this.polysPtr = atomicChunkAlloc(((<usize>this.polyCap) * CSG_POLY_STRIDE) as u32) as usize;

    this.nodeCap = baseTris > 64 ? baseTris : 64;
    this.nodeLen = 0;
    this.nodesPtr = atomicChunkAlloc(((<usize>this.nodeCap) * CSG_NODE_STRIDE) as u32) as usize;

    this.scratchCap = 64;
    this.scratchTypesPtr = atomicChunkAlloc(((<usize>this.scratchCap) << 2) as u32) as usize;
    this.scratchFrontPtr = atomicChunkAlloc(((<usize>this.scratchCap) * 24) as u32) as usize;
    this.scratchBackPtr = atomicChunkAlloc(((<usize>this.scratchCap) * 24) as u32) as usize;

    this.stackCap = 256;
    this.stackPtr = atomicChunkAlloc(((<usize>this.stackCap) << 2) as u32) as usize;
  }

  dispose(): void {
    atomicChunkFree(this.vertsPtr);
    atomicChunkFree(this.polysPtr);
    atomicChunkFree(this.nodesPtr);
    atomicChunkFree(this.scratchTypesPtr);
    atomicChunkFree(this.scratchFrontPtr);
    atomicChunkFree(this.scratchBackPtr);
    atomicChunkFree(this.stackPtr);
    this.vertsPtr = 0;
    this.polysPtr = 0;
    this.nodesPtr = 0;
    this.scratchTypesPtr = 0;
    this.scratchFrontPtr = 0;
    this.scratchBackPtr = 0;
    this.stackPtr = 0;
  }

  @inline
  ensureVertCap(needed: i32): void {
    if (needed <= this.vertCap) return;
    let nextCap = this.vertCap > 0 ? this.vertCap : 64;
    while (nextCap < needed) nextCap *= 2;
    this.vertsPtr = growCsgBuffer(
      this.vertsPtr,
      (<usize>this.vertLen) * 24,
      (<usize>nextCap) * 24,
    );
    this.vertCap = nextCap;
  }

  @inline
  ensurePolyCap(needed: i32): void {
    if (needed <= this.polyCap) return;
    let nextCap = this.polyCap > 0 ? this.polyCap : 32;
    while (nextCap < needed) nextCap *= 2;
    this.polysPtr = growCsgBuffer(
      this.polysPtr,
      (<usize>this.polyLen) * CSG_POLY_STRIDE,
      (<usize>nextCap) * CSG_POLY_STRIDE,
    );
    this.polyCap = nextCap;
  }

  @inline
  ensureNodeCap(needed: i32): void {
    if (needed <= this.nodeCap) return;
    let nextCap = this.nodeCap > 0 ? this.nodeCap : 64;
    while (nextCap < needed) nextCap *= 2;
    this.nodesPtr = growCsgBuffer(
      this.nodesPtr,
      (<usize>this.nodeLen) * CSG_NODE_STRIDE,
      (<usize>nextCap) * CSG_NODE_STRIDE,
    );
    this.nodeCap = nextCap;
  }

  @inline
  ensureScratchCap(needed: i32): void {
    if (needed <= this.scratchCap) return;
    let nextCap = this.scratchCap > 0 ? this.scratchCap : 64;
    while (nextCap < needed) nextCap *= 2;
    atomicChunkFree(this.scratchTypesPtr);
    atomicChunkFree(this.scratchFrontPtr);
    atomicChunkFree(this.scratchBackPtr);
    this.scratchTypesPtr = atomicChunkAlloc(((<usize>nextCap) << 2) as u32) as usize;
    this.scratchFrontPtr = atomicChunkAlloc(((<usize>nextCap) * 24) as u32) as usize;
    this.scratchBackPtr = atomicChunkAlloc(((<usize>nextCap) * 24) as u32) as usize;
    this.scratchCap = nextCap;
  }

  @inline
  ensureStackCap(needed: i32): void {
    if (needed <= this.stackCap) return;
    let nextCap = this.stackCap > 0 ? this.stackCap : 256;
    while (nextCap < needed) nextCap *= 2;
    this.stackPtr = growCsgBuffer(
      this.stackPtr,
      (<usize>this.stackCap) << 2,
      (<usize>nextCap) << 2,
    );
    this.stackCap = nextCap;
  }

  allocNode(): i32 {
    const idx = this.nodeLen;
    this.ensureNodeCap(idx + 1);
    const nBase = this.nodesPtr + (<usize>idx) * CSG_NODE_STRIDE;
    store<f64>(nBase + 0, 0.0);
    store<f64>(nBase + 8, 0.0);
    store<f64>(nBase + 16, 0.0);
    store<f64>(nBase + 24, 0.0);
    store<i32>(nBase + 32, 0); // hasPlane = 0
    store<i32>(nBase + 36, -1); // front = -1
    store<i32>(nBase + 40, -1); // back = -1
    store<i32>(nBase + 44, -1); // polyHead = -1
    this.nodeLen = idx + 1;
    return idx;
  }

  allocPolyFromScratch(
    srcVertsPtr: usize,
    vCount: i32,
    nx: f64,
    ny: f64,
    nz: f64,
    w: f64,
  ): i32 {
    const vStart = this.vertLen;
    this.ensureVertCap(vStart + vCount);
    memory.copy(
      this.vertsPtr + (<usize>vStart) * 24,
      srcVertsPtr,
      (<usize>vCount) * 24,
    );
    this.vertLen = vStart + vCount;

    const pIdx = this.polyLen;
    this.ensurePolyCap(pIdx + 1);
    const pBase = this.polysPtr + (<usize>pIdx) * CSG_POLY_STRIDE;
    store<f64>(pBase + 0, nx);
    store<f64>(pBase + 8, ny);
    store<f64>(pBase + 16, nz);
    store<f64>(pBase + 24, w);
    store<i32>(pBase + 32, vStart);
    store<i32>(pBase + 36, vCount);
    store<i32>(pBase + 40, -1);
    store<i32>(pBase + 44, 0);
    this.polyLen = pIdx + 1;
    return pIdx;
  }

  loadMeshTriangles(vertsPtr: usize, idxPtr: usize, numTris: i32): i32 {
    let head: i32 = -1;
    let tail: i32 = -1;
    for (let t: i32 = 0; t < numTris; t++) {
      const triOff = (<usize>t * 3) << 2;
      const i0 = load<u32>(idxPtr + triOff + 0) as usize;
      const i1 = load<u32>(idxPtr + triOff + 4) as usize;
      const i2 = load<u32>(idxPtr + triOff + 8) as usize;

      const q0 = vertsPtr + i0 * 24;
      const q1 = vertsPtr + i1 * 24;
      const q2 = vertsPtr + i2 * 24;

      const x0 = load<f64>(q0 + 0),
        y0 = load<f64>(q0 + 8),
        z0 = load<f64>(q0 + 16);
      const x1 = load<f64>(q1 + 0),
        y1 = load<f64>(q1 + 8),
        z1 = load<f64>(q1 + 16);
      const x2 = load<f64>(q2 + 0),
        y2 = load<f64>(q2 + 8),
        z2 = load<f64>(q2 + 16);

      const ux = x1 - x0,
        uy = y1 - y0,
        uz = z1 - z0;
      const vx = x2 - x0,
        vy = y2 - y0,
        vz = z2 - z0;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (len <= 1e-11) continue;

      const invLen = 1.0 / len;
      const unx = nx * invLen;
      const uny = ny * invLen;
      const unz = nz * invLen;
      const w = unx * x0 + uny * y0 + unz * z0;

      const vStart = this.vertLen;
      this.ensureVertCap(vStart + 3);
      const dv = this.vertsPtr + (<usize>vStart) * 24;
      store<f64>(dv + 0, x0);
      store<f64>(dv + 8, y0);
      store<f64>(dv + 16, z0);
      store<f64>(dv + 24, x1);
      store<f64>(dv + 32, y1);
      store<f64>(dv + 40, z1);
      store<f64>(dv + 48, x2);
      store<f64>(dv + 56, y2);
      store<f64>(dv + 64, z2);
      this.vertLen = vStart + 3;

      const pIdx = this.polyLen;
      this.ensurePolyCap(pIdx + 1);
      const pBase = this.polysPtr + (<usize>pIdx) * CSG_POLY_STRIDE;
      store<f64>(pBase + 0, unx);
      store<f64>(pBase + 8, uny);
      store<f64>(pBase + 16, unz);
      store<f64>(pBase + 24, w);
      store<i32>(pBase + 32, vStart);
      store<i32>(pBase + 36, 3);
      store<i32>(pBase + 40, -1);
      store<i32>(pBase + 44, 0);
      this.polyLen = pIdx + 1;

      if (head == -1) {
        head = pIdx;
        tail = pIdx;
      } else {
        store<i32>(this.polysPtr + (<usize>tail) * CSG_POLY_STRIDE + 40, pIdx);
        tail = pIdx;
      }
    }
    return head;
  }

  @inline
  flipPoly(pIdx: i32): void {
    const pBase = this.polysPtr + (<usize>pIdx) * CSG_POLY_STRIDE;
    store<f64>(pBase + 0, -load<f64>(pBase + 0));
    store<f64>(pBase + 8, -load<f64>(pBase + 8));
    store<f64>(pBase + 16, -load<f64>(pBase + 16));
    store<f64>(pBase + 24, -load<f64>(pBase + 24));

    const vStart = load<i32>(pBase + 32);
    const vCount = load<i32>(pBase + 36);
    const half = vCount >> 1;
    for (let i: i32 = 0; i < half; i++) {
      const aPtr = this.vertsPtr + (<usize>(vStart + i)) * 24;
      const bPtr = this.vertsPtr + (<usize>(vStart + vCount - 1 - i)) * 24;
      const ax = load<f64>(aPtr + 0),
        ay = load<f64>(aPtr + 8),
        az = load<f64>(aPtr + 16);
      store<f64>(aPtr + 0, load<f64>(bPtr + 0));
      store<f64>(aPtr + 8, load<f64>(bPtr + 8));
      store<f64>(aPtr + 16, load<f64>(bPtr + 16));
      store<f64>(bPtr + 0, ax);
      store<f64>(bPtr + 8, ay);
      store<f64>(bPtr + 16, az);
    }
  }

  invert(rootNode: i32): void {
    if (rootNode < 0) return;
    let sp: i32 = 0;
    this.ensureStackCap(1);
    store<i32>(this.stackPtr, rootNode);
    sp = 1;

    while (sp > 0) {
      sp--;
      const nodeIdx = load<i32>(this.stackPtr + ((<usize>sp) << 2));
      const nBase = this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE;

      let p = load<i32>(nBase + 44);
      while (p != -1) {
        this.flipPoly(p);
        p = load<i32>(this.polysPtr + (<usize>p) * CSG_POLY_STRIDE + 40);
      }

      if (load<i32>(nBase + 32) != 0) {
        store<f64>(nBase + 0, -load<f64>(nBase + 0));
        store<f64>(nBase + 8, -load<f64>(nBase + 8));
        store<f64>(nBase + 16, -load<f64>(nBase + 16));
        store<f64>(nBase + 24, -load<f64>(nBase + 24));
      }

      const front = load<i32>(nBase + 36);
      const back = load<i32>(nBase + 40);
      store<i32>(nBase + 36, back);
      store<i32>(nBase + 40, front);

      if (front != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), front);
        sp++;
      }
      if (back != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), back);
        sp++;
      }
    }
  }

  /**
   * Splits polygon `pIdx` against plane `(nx, ny, nz, w)`.
   * Outputs:
   * - If `isBuild == true`, COPLANAR polygons go directly to `coplanarTailPtr` (both front/back).
   * - If `isBuild == false` (clipping), COPLANAR polygons go to `front` if `dot > 0` else `back`.
   * Returns packed classification or updates `frontHead/Tail` and `backHead/Tail` via scratch slots.
   */
  private splitList(
    nx: f64,
    ny: f64,
    nz: f64,
    w: f64,
    listHead: i32,
    coplanarHead: i32,
    isBuild: bool,
  ): void {
    let cpHead = coplanarHead;
    let cpTail: i32 = -1;
    if (cpHead != -1) {
      let cur = cpHead;
      while (cur != -1) {
        cpTail = cur;
        cur = load<i32>(this.polysPtr + (<usize>cur) * CSG_POLY_STRIDE + 40);
      }
    }

    let fHead: i32 = -1;
    let fTail: i32 = -1;
    let bHead: i32 = -1;
    let bTail: i32 = -1;

    let p = listHead;
    while (p != -1) {
      const pBase = this.polysPtr + (<usize>p) * CSG_POLY_STRIDE;
      const nextP = load<i32>(pBase + 40);
      store<i32>(pBase + 40, -1);

      const vStart = load<i32>(pBase + 32);
      const vCount = load<i32>(pBase + 36);
      if (vCount < 3) {
        p = nextP;
        continue;
      }

      this.ensureScratchCap(vCount + 4);
      let polyType: i32 = 0;
      for (let i: i32 = 0; i < vCount; i++) {
        const vp = this.vertsPtr + (<usize>(vStart + i)) * 24;
        const vx = load<f64>(vp + 0);
        const vy = load<f64>(vp + 8);
        const vz = load<f64>(vp + 16);
        const t = nx * vx + ny * vy + nz * vz - w;
        const vType: i32 = t < -CSG_EPSILON ? 2 : t > CSG_EPSILON ? 1 : 0;
        polyType |= vType;
        store<i32>(this.scratchTypesPtr + ((<usize>i) << 2), vType);
      }

      if (polyType == 0) {
        if (isBuild) {
          if (cpHead == -1) {
            cpHead = p;
            cpTail = p;
          } else {
            store<i32>(this.polysPtr + (<usize>cpTail) * CSG_POLY_STRIDE + 40, p);
            cpTail = p;
          }
        } else {
          const dot =
            nx * load<f64>(pBase + 0) +
            ny * load<f64>(pBase + 8) +
            nz * load<f64>(pBase + 16);
          if (dot > 0.0) {
            if (fHead == -1) {
              fHead = p;
              fTail = p;
            } else {
              store<i32>(this.polysPtr + (<usize>fTail) * CSG_POLY_STRIDE + 40, p);
              fTail = p;
            }
          } else {
            if (bHead == -1) {
              bHead = p;
              bTail = p;
            } else {
              store<i32>(this.polysPtr + (<usize>bTail) * CSG_POLY_STRIDE + 40, p);
              bTail = p;
            }
          }
        }
      } else if (polyType == 1) {
        if (fHead == -1) {
          fHead = p;
          fTail = p;
        } else {
          store<i32>(this.polysPtr + (<usize>fTail) * CSG_POLY_STRIDE + 40, p);
          fTail = p;
        }
      } else if (polyType == 2) {
        if (bHead == -1) {
          bHead = p;
          bTail = p;
        } else {
          store<i32>(this.polysPtr + (<usize>bTail) * CSG_POLY_STRIDE + 40, p);
          bTail = p;
        }
      } else {
        // SPANNING
        let fCount: i32 = 0;
        let bCount: i32 = 0;
        for (let i: i32 = 0; i < vCount; i++) {
          const j = (i + 1) % vCount;
          const ti = load<i32>(this.scratchTypesPtr + ((<usize>i) << 2));
          const tj = load<i32>(this.scratchTypesPtr + ((<usize>j) << 2));
          const vpI = this.vertsPtr + (<usize>(vStart + i)) * 24;
          const vpJ = this.vertsPtr + (<usize>(vStart + j)) * 24;
          const ix = load<f64>(vpI + 0),
            iy = load<f64>(vpI + 8),
            iz = load<f64>(vpI + 16);
          const jx = load<f64>(vpJ + 0),
            jy = load<f64>(vpJ + 8),
            jz = load<f64>(vpJ + 16);

          if (ti != 2) {
            const dst = this.scratchFrontPtr + (<usize>fCount) * 24;
            store<f64>(dst + 0, ix);
            store<f64>(dst + 8, iy);
            store<f64>(dst + 16, iz);
            fCount++;
          }
          if (ti != 1) {
            const dst = this.scratchBackPtr + (<usize>bCount) * 24;
            store<f64>(dst + 0, ix);
            store<f64>(dst + 8, iy);
            store<f64>(dst + 16, iz);
            bCount++;
          }
          if ((ti | tj) == 3) {
            const d0 = nx * ix + ny * iy + nz * iz;
            const d1 = nx * jx + ny * jy + nz * jz;
            const denom = d1 - d0;
            let alpha: f64 = 0.5;
            if (Math.abs(denom) > 1e-12) {
              alpha = (w - d0) / denom;
              if (alpha < 0.0) alpha = 0.0;
              else if (alpha > 1.0) alpha = 1.0;
            }
            const sx = ix + (jx - ix) * alpha;
            const sy = iy + (jy - iy) * alpha;
            const sz = iz + (jz - iz) * alpha;

            const dstF = this.scratchFrontPtr + (<usize>fCount) * 24;
            store<f64>(dstF + 0, sx);
            store<f64>(dstF + 8, sy);
            store<f64>(dstF + 16, sz);
            fCount++;

            const dstB = this.scratchBackPtr + (<usize>bCount) * 24;
            store<f64>(dstB + 0, sx);
            store<f64>(dstB + 8, sy);
            store<f64>(dstB + 16, sz);
            bCount++;
          }
        }

        const pnx = load<f64>(pBase + 0);
        const pny = load<f64>(pBase + 8);
        const pnz = load<f64>(pBase + 16);
        const pw = load<f64>(pBase + 24);

        if (fCount >= 3) {
          const fp = this.allocPolyFromScratch(this.scratchFrontPtr, fCount, pnx, pny, pnz, pw);
          if (fHead == -1) {
            fHead = fp;
            fTail = fp;
          } else {
            store<i32>(this.polysPtr + (<usize>fTail) * CSG_POLY_STRIDE + 40, fp);
            fTail = fp;
          }
        }
        if (bCount >= 3) {
          const bp = this.allocPolyFromScratch(this.scratchBackPtr, bCount, pnx, pny, pnz, pw);
          if (bHead == -1) {
            bHead = bp;
            bTail = bp;
          } else {
            store<i32>(this.polysPtr + (<usize>bTail) * CSG_POLY_STRIDE + 40, bp);
            bTail = bp;
          }
        }
      }

      p = nextP;
    }

    this.splitCpHead = cpHead;
    this.splitFHead = fHead;
    this.splitBHead = bHead;
  }

  build(nodeIdx: i32, listHead: i32, depth: i32): void {
    if (listHead == -1 || nodeIdx < 0) return;

    if (depth >= CSG_MAX_BSP_DEPTH) {
      const nBase = this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE;
      const existing = load<i32>(nBase + 44);
      if (existing == -1) {
        store<i32>(nBase + 44, listHead);
      } else {
        let tail = existing;
        while (true) {
          const nxt = load<i32>(this.polysPtr + (<usize>tail) * CSG_POLY_STRIDE + 40);
          if (nxt == -1) break;
          tail = nxt;
        }
        store<i32>(this.polysPtr + (<usize>tail) * CSG_POLY_STRIDE + 40, listHead);
      }
      return;
    }

    const nBase = this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE;
    if (load<i32>(nBase + 32) == 0) {
      let count: i32 = 0;
      let cur = listHead;
      while (cur != -1) {
        count++;
        cur = load<i32>(this.polysPtr + (<usize>cur) * CSG_POLY_STRIDE + 40);
      }
      const midSteps = count >> 1;
      let midPoly = listHead;
      for (let s: i32 = 0; s < midSteps; s++) {
        midPoly = load<i32>(this.polysPtr + (<usize>midPoly) * CSG_POLY_STRIDE + 40);
      }
      const mpBase = this.polysPtr + (<usize>midPoly) * CSG_POLY_STRIDE;
      store<f64>(nBase + 0, load<f64>(mpBase + 0));
      store<f64>(nBase + 8, load<f64>(mpBase + 8));
      store<f64>(nBase + 16, load<f64>(mpBase + 16));
      store<f64>(nBase + 24, load<f64>(mpBase + 24));
      store<i32>(nBase + 32, 1);
    }

    const nx = load<f64>(nBase + 0);
    const ny = load<f64>(nBase + 8);
    const nz = load<f64>(nBase + 16);
    const w = load<f64>(nBase + 24);
    const existingCp = load<i32>(nBase + 44);

    this.splitList(nx, ny, nz, w, listHead, existingCp, true);
    const newCp = this.splitCpHead;
    const fHead = this.splitFHead;
    const bHead = this.splitBHead;

    store<i32>(this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE + 44, newCp);

    if (fHead != -1) {
      let frontChild = load<i32>(this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE + 36);
      if (frontChild == -1) {
        frontChild = this.allocNode();
        store<i32>(this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE + 36, frontChild);
      }
      this.build(frontChild, fHead, depth + 1);
    }

    if (bHead != -1) {
      let backChild = load<i32>(this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE + 40);
      if (backChild == -1) {
        backChild = this.allocNode();
        store<i32>(this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE + 40, backChild);
      }
      this.build(backChild, bHead, depth + 1);
    }
  }

  clipPolygons(nodeIdx: i32, listHead: i32): i32 {
    if (listHead == -1 || nodeIdx < 0) return listHead;
    const nBase = this.nodesPtr + (<usize>nodeIdx) * CSG_NODE_STRIDE;
    if (load<i32>(nBase + 32) == 0) return listHead;

    const nx = load<f64>(nBase + 0);
    const ny = load<f64>(nBase + 8);
    const nz = load<f64>(nBase + 16);
    const w = load<f64>(nBase + 24);
    const frontChild = load<i32>(nBase + 36);
    const backChild = load<i32>(nBase + 40);

    this.splitList(nx, ny, nz, w, listHead, -1, false);
    let fHead = this.splitFHead;
    let bHead = this.splitBHead;

    if (frontChild != -1 && fHead != -1) {
      fHead = this.clipPolygons(frontChild, fHead);
    }
    if (backChild != -1 && bHead != -1) {
      bHead = this.clipPolygons(backChild, bHead);
    } else {
      bHead = -1;
    }

    if (fHead == -1) return bHead;
    if (bHead == -1) return fHead;

    let tail = fHead;
    while (true) {
      const nxt = load<i32>(this.polysPtr + (<usize>tail) * CSG_POLY_STRIDE + 40);
      if (nxt == -1) break;
      tail = nxt;
    }
    store<i32>(this.polysPtr + (<usize>tail) * CSG_POLY_STRIDE + 40, bHead);
    return fHead;
  }

  clipTo(nodeA: i32, rootB: i32): void {
    if (nodeA < 0 || rootB < 0) return;
    let sp: i32 = 0;
    this.ensureStackCap(1);
    store<i32>(this.stackPtr, nodeA);
    sp = 1;

    while (sp > 0) {
      sp--;
      const u = load<i32>(this.stackPtr + ((<usize>sp) << 2));
      const uBase = this.nodesPtr + (<usize>u) * CSG_NODE_STRIDE;
      const uPolys = load<i32>(uBase + 44);
      if (uPolys != -1) {
        const clipped = this.clipPolygons(rootB, uPolys);
        store<i32>(this.nodesPtr + (<usize>u) * CSG_NODE_STRIDE + 44, clipped);
      }

      const uBaseNow = this.nodesPtr + (<usize>u) * CSG_NODE_STRIDE;
      const front = load<i32>(uBaseNow + 36);
      const back = load<i32>(uBaseNow + 40);
      if (front != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), front);
        sp++;
      }
      if (back != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), back);
        sp++;
      }
    }
  }

  detachAllPolygons(rootNode: i32): i32 {
    if (rootNode < 0) return -1;
    let outHead: i32 = -1;
    let outTail: i32 = -1;

    let sp: i32 = 0;
    this.ensureStackCap(1);
    store<i32>(this.stackPtr, rootNode);
    sp = 1;

    while (sp > 0) {
      sp--;
      const u = load<i32>(this.stackPtr + ((<usize>sp) << 2));
      const uBase = this.nodesPtr + (<usize>u) * CSG_NODE_STRIDE;
      const pHead = load<i32>(uBase + 44);
      store<i32>(uBase + 44, -1);

      if (pHead != -1) {
        let pTail = pHead;
        while (true) {
          const nxt = load<i32>(this.polysPtr + (<usize>pTail) * CSG_POLY_STRIDE + 40);
          if (nxt == -1) break;
          pTail = nxt;
        }
        if (outHead == -1) {
          outHead = pHead;
          outTail = pTail;
        } else {
          store<i32>(this.polysPtr + (<usize>outTail) * CSG_POLY_STRIDE + 40, pHead);
          outTail = pTail;
        }
      }

      const front = load<i32>(uBase + 36);
      const back = load<i32>(uBase + 40);
      if (front != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), front);
        sp++;
      }
      if (back != -1) {
        this.ensureStackCap(sp + 1);
        store<i32>(this.stackPtr + ((<usize>sp) << 2), back);
        sp++;
      }
    }

    return outHead;
  }
}

@inline
function computeMeshTriBounds(
  vertsPtr: usize,
  idxPtr: usize,
  numTris: i32,
  outAabbPtr: usize,
): void {
  let minX: f64 = Infinity;
  let minY: f64 = Infinity;
  let minZ: f64 = Infinity;
  let maxX: f64 = -Infinity;
  let maxY: f64 = -Infinity;
  let maxZ: f64 = -Infinity;

  for (let t: i32 = 0; t < numTris; t++) {
    const triOff = (<usize>t * 3) << 2;
    for (let k: i32 = 0; k < 3; k++) {
      const vi = load<u32>(idxPtr + triOff + ((<usize>k) << 2)) as usize;
      const vp = vertsPtr + vi * 24;
      const x = load<f64>(vp + 0);
      const y = load<f64>(vp + 8);
      const z = load<f64>(vp + 16);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }

  store<f64>(outAabbPtr + 0, minX);
  store<f64>(outAabbPtr + 8, minY);
  store<f64>(outAabbPtr + 16, minZ);
  store<f64>(outAabbPtr + 24, maxX);
  store<f64>(outAabbPtr + 32, maxY);
  store<f64>(outAabbPtr + 40, maxZ);
}

function packUnclippedTriangles(
  vertsAPtr: usize,
  idxAPtr: usize,
  numTrisA: i32,
  vertsBPtr: usize,
  idxBPtr: usize,
  numTrisB: i32,
  outMetaPtr: usize,
): i32 {
  const countA = numTrisA > 0 ? numTrisA : 0;
  const countB = numTrisB > 0 ? numTrisB : 0;
  const totalTris = countA + countB;
  if (totalTris <= 0) {
    store<u32>(outMetaPtr + 0, 0);
    store<u32>(outMetaPtr + 4, 0);
    store<i32>(outMetaPtr + 8, 0);
    store<i32>(outMetaPtr + 12, 0);
    return 0;
  }

  const totalVerts = totalTris * 3;
  const outVertsPtr = atomicChunkAlloc(((<usize>totalVerts) * 24) as u32);
  const outIdxPtr = atomicChunkAlloc(((<usize>totalTris) * 12) as u32);
  const outVerts = outVertsPtr as usize;
  const outIdx = outIdxPtr as usize;

  let vCursor: i32 = 0;
  let tCursor: i32 = 0;

  for (let t: i32 = 0; t < countA; t++) {
    const triOff = (<usize>t * 3) << 2;
    for (let k: i32 = 0; k < 3; k++) {
      const vi = load<u32>(idxAPtr + triOff + ((<usize>k) << 2)) as usize;
      const src = vertsAPtr + vi * 24;
      const dst = outVerts + (<usize>vCursor) * 24;
      store<f64>(dst + 0, load<f64>(src + 0));
      store<f64>(dst + 8, load<f64>(src + 8));
      store<f64>(dst + 16, load<f64>(src + 16));
      store<u32>(outIdx + (<usize>(tCursor * 3 + k) << 2), vCursor as u32);
      vCursor++;
    }
    tCursor++;
  }

  for (let t: i32 = 0; t < countB; t++) {
    const triOff = (<usize>t * 3) << 2;
    for (let k: i32 = 0; k < 3; k++) {
      const vi = load<u32>(idxBPtr + triOff + ((<usize>k) << 2)) as usize;
      const src = vertsBPtr + vi * 24;
      const dst = outVerts + (<usize>vCursor) * 24;
      store<f64>(dst + 0, load<f64>(src + 0));
      store<f64>(dst + 8, load<f64>(src + 8));
      store<f64>(dst + 16, load<f64>(src + 16));
      store<u32>(outIdx + (<usize>(tCursor * 3 + k) << 2), vCursor as u32);
      vCursor++;
    }
    tCursor++;
  }

  store<u32>(outMetaPtr + 0, outVertsPtr);
  store<u32>(outMetaPtr + 4, outIdxPtr);
  store<i32>(outMetaPtr + 8, totalVerts);
  store<i32>(outMetaPtr + 12, totalTris);
  return totalTris;
}

/**
 * Executes a whole-tree 3D BSP CSG boolean operation (`op`: 0=union, 1=subtract, 2=intersect)
 * between triangle meshes A and B in WebAssembly linear memory.
 *
 * Input vertex buffers (`vertsAPtr`, `vertsBPtr`) are packed `f64` `[x, y, z, ...]`.
 * Input index buffers (`idxAPtr`, `idxBPtr`) are packed `u32`/`i32` `[i0, i1, i2, ...]`.
 *
 * Allocates packed output buffers via `atomicChunkAlloc` and writes 16 bytes to `outMetaPtr`:
 *   - offset 0 (u32): `outVertsPtr` (packed f64 `[x, y, z, ...]`, 0 if empty)
 *   - offset 4 (u32): `outIdxPtr` (packed u32 `[i0, i1, i2, ...]`, 0 if empty)
 *   - offset 8 (i32): `numOutVerts`
 *   - offset 12 (i32): `numOutTris`
 *
 * Returns `numOutTris` (>= 0) on success, or -1 on invalid arguments.
 * Callers should free `outVertsPtr` and `outIdxPtr` via `cad_free_buffer` / `atomicChunkFree`.
 */
export function cad_csg_boolean(
  op: i32,
  vertsAPtr: usize,
  idxAPtr: usize,
  numTrisA: i32,
  vertsBPtr: usize,
  idxBPtr: usize,
  numTrisB: i32,
  outMetaPtr: usize,
): i32 {
  if (outMetaPtr == 0) return -1;
  if (op < 0 || op > 2) {
    store<u32>(outMetaPtr + 0, 0);
    store<u32>(outMetaPtr + 4, 0);
    store<i32>(outMetaPtr + 8, 0);
    store<i32>(outMetaPtr + 12, 0);
    return -1;
  }

  const hasA = numTrisA > 0 && vertsAPtr != 0 && idxAPtr != 0;
  const hasB = numTrisB > 0 && vertsBPtr != 0 && idxBPtr != 0;

  if (!hasA && !hasB) {
    return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
  }
  if (!hasA) {
    if (op == 0) {
      return packUnclippedTriangles(0, 0, 0, vertsBPtr, idxBPtr, numTrisB, outMetaPtr);
    }
    return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
  }
  if (!hasB) {
    if (op == 0 || op == 1) {
      return packUnclippedTriangles(vertsAPtr, idxAPtr, numTrisA, 0, 0, 0, outMetaPtr);
    }
    return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
  }

  // Broadphase AABB overlap culling
  const aabbScratch = atomicChunkAlloc(96) as usize;
  const aabbA = aabbScratch;
  const aabbB = aabbScratch + 48;
  computeMeshTriBounds(vertsAPtr, idxAPtr, numTrisA, aabbA);
  computeMeshTriBounds(vertsBPtr, idxBPtr, numTrisB, aabbB);
  const aabbDist = cad_aabb_distance(aabbA, aabbB);
  atomicChunkFree(aabbScratch);

  if (aabbDist > CSG_EPSILON) {
    if (op == 0) {
      return packUnclippedTriangles(vertsAPtr, idxAPtr, numTrisA, vertsBPtr, idxBPtr, numTrisB, outMetaPtr);
    }
    if (op == 1) {
      return packUnclippedTriangles(vertsAPtr, idxAPtr, numTrisA, 0, 0, 0, outMetaPtr);
    }
    return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
  }

  // Whole-tree BSP arena execution
  const arenaPtr = atomicChunkAlloc(offsetof<CsgBspArena>() as u32) as usize;
  const arena = changetype<CsgBspArena>(arenaPtr);
  arena.init(numTrisA + numTrisB);

  const listA = arena.loadMeshTriangles(vertsAPtr, idxAPtr, numTrisA);
  const listB = arena.loadMeshTriangles(vertsBPtr, idxBPtr, numTrisB);

  if (listA == -1 || listB == -1) {
    arena.dispose();
    atomicChunkFree(arenaPtr);
    if (listA == -1 && listB == -1) {
      return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
    }
    if (listA == -1) {
      if (op == 0) return packUnclippedTriangles(0, 0, 0, vertsBPtr, idxBPtr, numTrisB, outMetaPtr);
      return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
    }
    if (op == 0 || op == 1) {
      return packUnclippedTriangles(vertsAPtr, idxAPtr, numTrisA, 0, 0, 0, outMetaPtr);
    }
    return packUnclippedTriangles(0, 0, 0, 0, 0, 0, outMetaPtr);
  }

  const rootA = arena.allocNode();
  const rootB = arena.allocNode();
  arena.build(rootA, listA, 0);
  arena.build(rootB, listB, 0);

  if (op == 0) {
    // Union: a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.allPolygons());
    arena.clipTo(rootA, rootB);
    arena.clipTo(rootB, rootA);
    arena.invert(rootB);
    arena.clipTo(rootB, rootA);
    arena.invert(rootB);
    const bPolys = arena.detachAllPolygons(rootB);
    arena.build(rootA, bPolys, 0);
  } else if (op == 1) {
    // Subtract: a.invert(); a.clipTo(b); b.clipTo(a); b.invert(); b.clipTo(a); b.invert(); a.build(b.allPolygons()); a.invert();
    arena.invert(rootA);
    arena.clipTo(rootA, rootB);
    arena.clipTo(rootB, rootA);
    arena.invert(rootB);
    arena.clipTo(rootB, rootA);
    arena.invert(rootB);
    const bPolys = arena.detachAllPolygons(rootB);
    arena.build(rootA, bPolys, 0);
    arena.invert(rootA);
  } else {
    // Intersect: a.invert(); b.clipTo(a); b.invert(); a.clipTo(b); b.clipTo(a); a.build(b.allPolygons()); a.invert();
    arena.invert(rootA);
    arena.clipTo(rootB, rootA);
    arena.invert(rootB);
    arena.clipTo(rootA, rootB);
    arena.clipTo(rootB, rootA);
    const bPolys = arena.detachAllPolygons(rootB);
    arena.build(rootA, bPolys, 0);
    arena.invert(rootA);
  }

  const outList = arena.detachAllPolygons(rootA);
  let totalVerts: i32 = 0;
  let totalTris: i32 = 0;
  let cur = outList;
  while (cur != -1) {
    const pBase = arena.polysPtr + (<usize>cur) * CSG_POLY_STRIDE;
    const vCount = load<i32>(pBase + 36);
    if (vCount >= 3) {
      totalVerts += vCount;
      totalTris += vCount - 2;
    }
    cur = load<i32>(pBase + 40);
  }

  if (totalTris <= 0) {
    store<u32>(outMetaPtr + 0, 0);
    store<u32>(outMetaPtr + 4, 0);
    store<i32>(outMetaPtr + 8, 0);
    store<i32>(outMetaPtr + 12, 0);
    arena.dispose();
    atomicChunkFree(arenaPtr);
    return 0;
  }

  const outVertsPtr = atomicChunkAlloc(((<usize>totalVerts) * 24) as u32);
  const outIdxPtr = atomicChunkAlloc(((<usize>totalTris) * 12) as u32);
  const outVerts = outVertsPtr as usize;
  const outIdx = outIdxPtr as usize;

  let vCursor: i32 = 0;
  let tCursor: i32 = 0;
  cur = outList;
  while (cur != -1) {
    const pBase = arena.polysPtr + (<usize>cur) * CSG_POLY_STRIDE;
    const vStart = load<i32>(pBase + 32);
    const vCount = load<i32>(pBase + 36);
    if (vCount >= 3) {
      const baseV = vCursor;
      memory.copy(
        outVerts + (<usize>vCursor) * 24,
        arena.vertsPtr + (<usize>vStart) * 24,
        (<usize>vCount) * 24,
      );
      vCursor += vCount;

      for (let k: i32 = 1; k < vCount - 1; k++) {
        const triOff = (<usize>tCursor * 3) << 2;
        store<u32>(outIdx + triOff + 0, baseV as u32);
        store<u32>(outIdx + triOff + 4, (baseV + k) as u32);
        store<u32>(outIdx + triOff + 8, (baseV + k + 1) as u32);
        tCursor++;
      }
    }
    cur = load<i32>(pBase + 40);
  }

  store<u32>(outMetaPtr + 0, outVertsPtr);
  store<u32>(outMetaPtr + 4, outIdxPtr);
  store<i32>(outMetaPtr + 8, totalVerts);
  store<i32>(outMetaPtr + 12, totalTris);

  arena.dispose();
  atomicChunkFree(arenaPtr);
  return totalTris;
}

/**
 * Resolves the required clearance threshold for mesh pair `(partA, partB)` from
 * `constraintsPtr` (stride 16 bytes: `[partA: i32, partB: i32, minClearance: f64]`),
 * using specificity priority:
 *   3 = exact unordered pair match (`ca >= 0 && cb >= 0`)
 *   2 = single-part wildcard match (`ca >= 0 && cb < 0` or `ca < 0 && cb >= 0`)
 *   1 = global wildcard / default rule (`ca < 0 && cb < 0`)
 */
@inline
function resolveClearanceConstraint(
  partA: i32,
  partB: i32,
  constraintsPtr: usize,
  numConstraints: i32,
): f64 {
  let bestPriority: i32 = 0;
  let bestClearance: f64 = 0.0;
  if (constraintsPtr == 0 || numConstraints <= 0) return bestClearance;

  for (let c: i32 = 0; c < numConstraints; c++) {
    const cBase = constraintsPtr + ((<usize>c) << 4);
    const ca = load<i32>(cBase + 0);
    const cb = load<i32>(cBase + 4);
    const req = load<f64>(cBase + 8);

    if (ca >= 0 && cb >= 0) {
      if ((ca == partA && cb == partB) || (ca == partB && cb == partA)) {
        if (bestPriority < 3) {
          bestPriority = 3;
          bestClearance = req;
        }
      }
    } else if (ca >= 0 && cb < 0) {
      if (ca == partA || ca == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else if (ca < 0 && cb >= 0) {
      if (cb == partA || cb == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else {
      if (bestPriority < 1) {
        bestPriority = 1;
        bestClearance = req;
      }
    }
  }
  return bestClearance;
}

/**
 * Performs an assembly-wide broadphase + exact mesh clearance sweep in WebAssembly linear memory.
 *
 * `meshesMetaPtr`: array of `numMeshes` entries, 64 bytes each:
 *   - 0..47 (6 f64s): AABB `[minX, minY, minZ, maxX, maxY, maxZ]`
 *   - 48..51 (u32): `trisPtr` (pointer to `numTris * 9` f64s; 0 for AABB-only)
 *   - 52..55 (i32): `numTris` (<= 0 for AABB-only)
 *   - 56..59 (i32): `partId` (optional caller identifier)
 *   - 60..63 (i32): `flags` (reserved)
 *
 * `constraintsPtr`: array of `numConstraints` entries, 16 bytes each:
 *   - 0..3 (i32): `partA` mesh index (or -1 for wildcard)
 *   - 4..7 (i32): `partB` mesh index (or -1 for wildcard)
 *   - 8..15 (f64): `minClearance`
 *
 * `outResultsPtr`: pre-allocated array of `numMeshes * (numMeshes - 1) / 2` entries, 32 bytes each:
 *   - 0..3 (i32): `partA` mesh index `i`
 *   - 4..7 (i32): `partB` mesh index `j`
 *   - 8..11 (i32): `status` (`0 = ok`, `1 = collision`, `2 = clearance_violation`)
 *   - 12..15 (i32): `usedExactMesh` (`0 = broadphase AABB pruned / AABB-only`, `1 = exact mesh distance`)
 *   - 16..23 (f64): `distance`
 *   - 24..31 (f64): `requiredClearance`
 *
 * Returns total number of violating/colliding pairs (`status != 0`).
 */
export function cad_assembly_clearance_sweep(
  meshesMetaPtr: usize,
  numMeshes: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  outResultsPtr: usize,
): i32 {
  if (numMeshes < 2 || meshesMetaPtr == 0 || outResultsPtr == 0) return 0;

  let violations: i32 = 0;
  let pairIdx: i32 = 0;

  for (let i: i32 = 0; i < numMeshes; i++) {
    const metaA = meshesMetaPtr + ((<usize>i) << 6); // * 64
    const trisAPtr = load<u32>(metaA + 48) as usize;
    const numTrisA = load<i32>(metaA + 52);

    for (let j: i32 = i + 1; j < numMeshes; j++) {
      const metaB = meshesMetaPtr + ((<usize>j) << 6); // * 64
      const trisBPtr = load<u32>(metaB + 48) as usize;
      const numTrisB = load<i32>(metaB + 52);

      const reqClearance = resolveClearanceConstraint(i, j, constraintsPtr, numConstraints);
      const aabbDist = cad_aabb_distance(metaA, metaB);

      let dist: f64 = aabbDist;
      let usedExact: i32 = 0;
      let status: i32 = 0;

      if (aabbDist >= 0.0 && aabbDist >= reqClearance) {
        // Broadphase pruned: AABB separation guarantees actual mesh distance >= reqClearance
        status = 0;
      } else if (trisAPtr != 0 && numTrisA > 0 && trisBPtr != 0 && numTrisB > 0) {
        usedExact = 1;
        const meshDist = cad_mesh_pair_min_clearance(numTrisA, trisAPtr, numTrisB, trisBPtr, 0.0);
        if (meshDist <= 1e-9) {
          if (aabbDist < -1e-9) {
            dist = 0.0;
            status = 1; // collision
          } else {
            dist = 0.0;
            status = reqClearance > 0.0 ? 2 : 0;
          }
        } else {
          dist = meshDist;
          status = meshDist < reqClearance ? 2 : 0;
        }
      } else {
        // AABB-only evaluation
        if (aabbDist < 0.0) {
          status = 1;
        } else if (aabbDist < reqClearance) {
          status = 2;
        } else {
          status = 0;
        }
      }

      if (status != 0) violations++;

      const outBase = outResultsPtr + ((<usize>pairIdx) << 5); // * 32
      store<i32>(outBase + 0, i);
      store<i32>(outBase + 4, j);
      store<i32>(outBase + 8, status);
      store<i32>(outBase + 12, usedExact);
      store<f64>(outBase + 16, dist);
      store<f64>(outBase + 24, reqClearance);
      pairIdx++;
    }
  }

  return violations;
}

