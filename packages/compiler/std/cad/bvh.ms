// SPDX-License-Identifier: AGPL-3.0-or-later
// High-Speed SoA Bounding Volume Hierarchy (BVH) with SAH Build, Raycast, & Clearance/Interference Queries.

import { stdAlloc, stdScratchAlloc, scratchMark, scratchReset } from "../alloc/arena";
import { fabs, fmax, fmin, sqrtF64 } from "../math/elementary";

const BVH_SAH_BINS: i32 = 8;
const BVH_INF: f64 = 1.0e300;

export struct BvhTree {
  minX: ptr<f64>;
  minY: ptr<f64>;
  minZ: ptr<f64>;
  maxX: ptr<f64>;
  maxY: ptr<f64>;
  maxZ: ptr<f64>;
  left: ptr<i32>;
  right: ptr<i32>;
  primIdx: ptr<i32>;
  nodeCount: i32;
  primCount: i32;
  cap: i32;
  nodeCap: i32;
  root: i32;
  pId: ptr<i32>;
  pMinX: ptr<f64>;
  pMinY: ptr<f64>;
  pMinZ: ptr<f64>;
  pMaxX: ptr<f64>;
  pMaxY: ptr<f64>;
  pMaxZ: ptr<f64>;
  order: ptr<i32>;
}

struct BvhSahWork {
  cnt: ptr<i32>;
  bMinX: ptr<f64>;
  bMinY: ptr<f64>;
  bMinZ: ptr<f64>;
  bMaxX: ptr<f64>;
  bMaxY: ptr<f64>;
  bMaxZ: ptr<f64>;
  prefSa: ptr<f64>;
  prefCnt: ptr<i32>;
  sufSa: ptr<f64>;
  sufCnt: ptr<i32>;
}

@inline
function copyF64Loop(dst: ptr<f64>, src: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@inline
function copyI32Loop(dst: ptr<i32>, src: ptr<i32>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@inline
function aabbSurfaceArea(minX: f64, minY: f64, minZ: f64, maxX: f64, maxY: f64, maxZ: f64): f64 {
  let dx: f64 = maxX - minX;
  let dy: f64 = maxY - minY;
  let dz: f64 = maxZ - minZ;
  if (dx < 0.0) dx = 0.0;
  if (dy < 0.0) dy = 0.0;
  if (dz < 0.0) dz = 0.0;
  return 2.0 * (dx * dy + dy * dz + dz * dx);
}

@inline
function aabbOverlap(
  aMinX: f64, aMinY: f64, aMinZ: f64, aMaxX: f64, aMaxY: f64, aMaxZ: f64,
  bMinX: f64, bMinY: f64, bMinZ: f64, bMaxX: f64, bMaxY: f64, bMaxZ: f64
): bool {
  return (
    aMaxX >= bMinX && aMinX <= bMaxX &&
    aMaxY >= bMinY && aMinY <= bMaxY &&
    aMaxZ >= bMinZ && aMinZ <= bMaxZ
  );
}

@inline
function aabbSignedDistance(
  aMinX: f64, aMinY: f64, aMinZ: f64, aMaxX: f64, aMaxY: f64, aMaxZ: f64,
  bMinX: f64, bMinY: f64, bMinZ: f64, bMaxX: f64, bMaxY: f64, bMaxZ: f64
): f64 {
  let gx: f64 = fmax(aMinX - bMaxX, bMinX - aMaxX);
  let gy: f64 = fmax(aMinY - bMaxY, bMinY - aMaxY);
  let gz: f64 = fmax(aMinZ - bMaxZ, bMinZ - aMaxZ);
  if (gx <= 0.0 && gy <= 0.0 && gz <= 0.0) {
    return fmax(gx, fmax(gy, gz));
  }
  let dx: f64 = gx if gx > 0.0 else 0.0;
  let dy: f64 = gy if gy > 0.0 else 0.0;
  let dz: f64 = gz if gz > 0.0 else 0.0;
  return sqrtF64(dx * dx + dy * dy + dz * dz);
}

@inline
function raySlabAxis(o: f64, d: f64, minV: f64, maxV: f64, tMinPtr: ptr<f64>, tMaxPtr: ptr<f64>): bool {
  if (fabs(d) < 1.0e-18) {
    return o >= minV && o <= maxV;
  }
  let invD: f64 = 1.0 / d;
  let t0: f64 = (minV - o) * invD;
  let t1: f64 = (maxV - o) * invD;
  if (t0 > t1) {
    let tmp: f64 = t0;
    t0 = t1;
    t1 = tmp;
  }
  if (t0 > tMinPtr[0]) tMinPtr[0] = t0;
  if (t1 < tMaxPtr[0]) tMaxPtr[0] = t1;
  return tMaxPtr[0] >= tMinPtr[0];
}

function rayAabbDist(
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  minX: f64, minY: f64, minZ: f64,
  maxX: f64, maxY: f64, maxZ: f64,
  maxDist: f64
): f64 {
  let tMin: f64 = 0.0;
  let tMax: f64 = maxDist;
  if (fabs(dx) < 1.0e-18) {
    if (ox < minX || ox > maxX) return BVH_INF;
  } else {
    let invX: f64 = 1.0 / dx;
    let t0: f64 = (minX - ox) * invX;
    let t1: f64 = (maxX - ox) * invX;
    if (t0 > t1) { let tmp: f64 = t0; t0 = t1; t1 = tmp; }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  if (fabs(dy) < 1.0e-18) {
    if (oy < minY || oy > maxY) return BVH_INF;
  } else {
    let invY: f64 = 1.0 / dy;
    let t0: f64 = (minY - oy) * invY;
    let t1: f64 = (maxY - oy) * invY;
    if (t0 > t1) { let tmp: f64 = t0; t0 = t1; t1 = tmp; }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  if (fabs(dz) < 1.0e-18) {
    if (oz < minZ || oz > maxZ) return BVH_INF;
  } else {
    let invZ: f64 = 1.0 / dz;
    let t0: f64 = (minZ - oz) * invZ;
    let t1: f64 = (maxZ - oz) * invZ;
    if (t0 > t1) { let tmp: f64 = t0; t0 = t1; t1 = tmp; }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  return tMin;
}

function allocNodeArrays(b: BvhTree, nodeCap: i32): void {
  b.minX = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.minY = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.minZ = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.maxX = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.maxY = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.maxZ = stdAlloc(nodeCap * 8) as ptr<f64>;
  b.left = stdAlloc(nodeCap * 4) as ptr<i32>;
  b.right = stdAlloc(nodeCap * 4) as ptr<i32>;
  b.primIdx = stdAlloc(nodeCap * 4) as ptr<i32>;
  b.nodeCap = nodeCap;
}

export function bvhNew(maxPrims: i32): usize {
  let c: i32 = maxPrims if maxPrims > 0 else 16;
  let bp: usize = stdAlloc(sizeof(BvhTree));
  if (bp == 0) return 0;
  let b: BvhTree = (bp as BvhTree);
  b.cap = c;
  b.primCount = 0;
  b.nodeCount = 0;
  b.root = -1;
  allocNodeArrays(b, c * 2 + 1);
  b.pId = stdAlloc(c * 4) as ptr<i32>;
  b.pMinX = stdAlloc(c * 8) as ptr<f64>;
  b.pMinY = stdAlloc(c * 8) as ptr<f64>;
  b.pMinZ = stdAlloc(c * 8) as ptr<f64>;
  b.pMaxX = stdAlloc(c * 8) as ptr<f64>;
  b.pMaxY = stdAlloc(c * 8) as ptr<f64>;
  b.pMaxZ = stdAlloc(c * 8) as ptr<f64>;
  b.order = stdAlloc(c * 4) as ptr<i32>;
  return bp;
}

function bvhGrowPrims(b: BvhTree): void {
  let oldCap: i32 = b.cap;
  let nc: i32 = oldCap * 2;
  let npId: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let npMinX: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npMinY: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npMinZ: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npMaxX: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npMaxY: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let npMaxZ: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let nOrder: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  copyI32Loop(npId, b.pId, oldCap);
  copyF64Loop(npMinX, b.pMinX, oldCap);
  copyF64Loop(npMinY, b.pMinY, oldCap);
  copyF64Loop(npMinZ, b.pMinZ, oldCap);
  copyF64Loop(npMaxX, b.pMaxX, oldCap);
  copyF64Loop(npMaxY, b.pMaxY, oldCap);
  copyF64Loop(npMaxZ, b.pMaxZ, oldCap);
  copyI32Loop(nOrder, b.order, oldCap);
  b.pId = npId;
  b.pMinX = npMinX;
  b.pMinY = npMinY;
  b.pMinZ = npMinZ;
  b.pMaxX = npMaxX;
  b.pMaxY = npMaxY;
  b.pMaxZ = npMaxZ;
  b.order = nOrder;
  b.cap = nc;
  let needNodes: i32 = nc * 2 + 1;
  if (needNodes > b.nodeCap) {
    allocNodeArrays(b, needNodes);
  }
}

export function bvhAddBox(
  bvhPtr: usize,
  id: i32,
  minX: f64,
  minY: f64,
  minZ: f64,
  maxX: f64,
  maxY: f64,
  maxZ: f64
): i32 {
  if (bvhPtr == 0) return -1;
  let b: BvhTree = (bvhPtr as BvhTree);
  if (b.primCount >= b.cap) {
    bvhGrowPrims(b);
  }
  let idx: i32 = b.primCount;
  b.pId[idx] = id;
  b.pMinX[idx] = fmin(minX, maxX);
  b.pMinY[idx] = fmin(minY, maxY);
  b.pMinZ[idx] = fmin(minZ, maxZ);
  b.pMaxX[idx] = fmax(minX, maxX);
  b.pMaxY[idx] = fmax(minY, maxY);
  b.pMaxZ[idx] = fmax(minZ, maxZ);
  b.order[idx] = idx;
  b.primCount = idx + 1;
  return idx;
}

@inline
function primCentroid(b: BvhTree, p: i32, axis: i32): f64 {
  if (axis == 0) return 0.5 * (b.pMinX[p] + b.pMaxX[p]);
  if (axis == 1) return 0.5 * (b.pMinY[p] + b.pMaxY[p]);
  return 0.5 * (b.pMinZ[p] + b.pMaxZ[p]);
}

function bvhBuildRange(b: BvhTree, sw: BvhSahWork, start: i32, end: i32): i32 {
  let node: i32 = b.nodeCount;
  b.nodeCount = node + 1;

  let bMinX: f64 = BVH_INF;
  let bMinY: f64 = BVH_INF;
  let bMinZ: f64 = BVH_INF;
  let bMaxX: f64 = -BVH_INF;
  let bMaxY: f64 = -BVH_INF;
  let bMaxZ: f64 = -BVH_INF;

  let cMinX: f64 = BVH_INF;
  let cMinY: f64 = BVH_INF;
  let cMinZ: f64 = BVH_INF;
  let cMaxX: f64 = -BVH_INF;
  let cMaxY: f64 = -BVH_INF;
  let cMaxZ: f64 = -BVH_INF;

  for (let i: i32 = start; i < end; i += 1) {
    let p: i32 = b.order[i];
    if (b.pMinX[p] < bMinX) bMinX = b.pMinX[p];
    if (b.pMinY[p] < bMinY) bMinY = b.pMinY[p];
    if (b.pMinZ[p] < bMinZ) bMinZ = b.pMinZ[p];
    if (b.pMaxX[p] > bMaxX) bMaxX = b.pMaxX[p];
    if (b.pMaxY[p] > bMaxY) bMaxY = b.pMaxY[p];
    if (b.pMaxZ[p] > bMaxZ) bMaxZ = b.pMaxZ[p];

    let cx: f64 = 0.5 * (b.pMinX[p] + b.pMaxX[p]);
    let cy: f64 = 0.5 * (b.pMinY[p] + b.pMaxY[p]);
    let cz: f64 = 0.5 * (b.pMinZ[p] + b.pMaxZ[p]);
    if (cx < cMinX) cMinX = cx;
    if (cy < cMinY) cMinY = cy;
    if (cz < cMinZ) cMinZ = cz;
    if (cx > cMaxX) cMaxX = cx;
    if (cy > cMaxY) cMaxY = cy;
    if (cz > cMaxZ) cMaxZ = cz;
  }

  b.minX[node] = bMinX;
  b.minY[node] = bMinY;
  b.minZ[node] = bMinZ;
  b.maxX[node] = bMaxX;
  b.maxY[node] = bMaxY;
  b.maxZ[node] = bMaxZ;

  let count: i32 = end - start;
  if (count <= 1) {
    b.left[node] = -1;
    b.right[node] = -1;
    b.primIdx[node] = b.order[start];
    return node;
  }

  let bestAxis: i32 = -1;
  let bestSplit: f64 = 0.0;
  let bestCost: f64 = BVH_INF;

  if (count > 2) {
    for (let axis: i32 = 0; axis < 3; axis += 1) {
      let cLo: f64 = cMinX if axis == 0 else (cMinY if axis == 1 else cMinZ);
      let cHi: f64 = cMaxX if axis == 0 else (cMaxY if axis == 1 else cMaxZ);
      let span: f64 = cHi - cLo;
      if (span <= 1.0e-12) continue;

      for (let k: i32 = 0; k < BVH_SAH_BINS; k += 1) {
        sw.cnt[k] = 0;
        sw.bMinX[k] = BVH_INF;
        sw.bMinY[k] = BVH_INF;
        sw.bMinZ[k] = BVH_INF;
        sw.bMaxX[k] = -BVH_INF;
        sw.bMaxY[k] = -BVH_INF;
        sw.bMaxZ[k] = -BVH_INF;
      }

      let invSpan: f64 = (BVH_SAH_BINS as f64) / span;
      for (let i: i32 = start; i < end; i += 1) {
        let p: i32 = b.order[i];
        let c: f64 = primCentroid(b, p, axis);
        let bi: i32 = ((c - cLo) * invSpan) as i32;
        if (bi < 0) bi = 0;
        if (bi >= BVH_SAH_BINS) bi = BVH_SAH_BINS - 1;
        sw.cnt[bi] = sw.cnt[bi] + 1;
        if (b.pMinX[p] < sw.bMinX[bi]) sw.bMinX[bi] = b.pMinX[p];
        if (b.pMinY[p] < sw.bMinY[bi]) sw.bMinY[bi] = b.pMinY[p];
        if (b.pMinZ[p] < sw.bMinZ[bi]) sw.bMinZ[bi] = b.pMinZ[p];
        if (b.pMaxX[p] > sw.bMaxX[bi]) sw.bMaxX[bi] = b.pMaxX[p];
        if (b.pMaxY[p] > sw.bMaxY[bi]) sw.bMaxY[bi] = b.pMaxY[p];
        if (b.pMaxZ[p] > sw.bMaxZ[bi]) sw.bMaxZ[bi] = b.pMaxZ[p];
      }

      let runCnt: i32 = 0;
      let rMinX: f64 = BVH_INF;
      let rMinY: f64 = BVH_INF;
      let rMinZ: f64 = BVH_INF;
      let rMaxX: f64 = -BVH_INF;
      let rMaxY: f64 = -BVH_INF;
      let rMaxZ: f64 = -BVH_INF;
      for (let k: i32 = 0; k < BVH_SAH_BINS - 1; k += 1) {
        if (sw.cnt[k] > 0) {
          runCnt += sw.cnt[k];
          if (sw.bMinX[k] < rMinX) rMinX = sw.bMinX[k];
          if (sw.bMinY[k] < rMinY) rMinY = sw.bMinY[k];
          if (sw.bMinZ[k] < rMinZ) rMinZ = sw.bMinZ[k];
          if (sw.bMaxX[k] > rMaxX) rMaxX = sw.bMaxX[k];
          if (sw.bMaxY[k] > rMaxY) rMaxY = sw.bMaxY[k];
          if (sw.bMaxZ[k] > rMaxZ) rMaxZ = sw.bMaxZ[k];
        }
        sw.prefCnt[k] = runCnt;
        sw.prefSa[k] = aabbSurfaceArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ) if runCnt > 0 else 0.0;
      }

      runCnt = 0;
      rMinX = BVH_INF;
      rMinY = BVH_INF;
      rMinZ = BVH_INF;
      rMaxX = -BVH_INF;
      rMaxY = -BVH_INF;
      rMaxZ = -BVH_INF;
      for (let k: i32 = BVH_SAH_BINS - 1; k > 0; k -= 1) {
        if (sw.cnt[k] > 0) {
          runCnt += sw.cnt[k];
          if (sw.bMinX[k] < rMinX) rMinX = sw.bMinX[k];
          if (sw.bMinY[k] < rMinY) rMinY = sw.bMinY[k];
          if (sw.bMinZ[k] < rMinZ) rMinZ = sw.bMinZ[k];
          if (sw.bMaxX[k] > rMaxX) rMaxX = sw.bMaxX[k];
          if (sw.bMaxY[k] > rMaxY) rMaxY = sw.bMaxY[k];
          if (sw.bMaxZ[k] > rMaxZ) rMaxZ = sw.bMaxZ[k];
        }
        let idx: i32 = k - 1;
        sw.sufCnt[idx] = runCnt;
        sw.sufSa[idx] = aabbSurfaceArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ) if runCnt > 0 else 0.0;
      }

      for (let k: i32 = 0; k < BVH_SAH_BINS - 1; k += 1) {
        let lc: i32 = sw.prefCnt[k];
        let rc: i32 = sw.sufCnt[k];
        if (lc == 0 || rc == 0) continue;
        let cost: f64 = (lc as f64) * sw.prefSa[k] + (rc as f64) * sw.sufSa[k];
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestSplit = cLo + (((k + 1) as f64) / (BVH_SAH_BINS as f64)) * span;
        }
      }
    }
  }

  let mid: i32 = start + (count >> 1);
  if (bestAxis >= 0) {
    let l: i32 = start;
    let r: i32 = end - 1;
    while (l <= r) {
      let c: f64 = primCentroid(b, b.order[l], bestAxis);
      if (c < bestSplit) {
        l += 1;
      } else {
        let tmp: i32 = b.order[l];
        b.order[l] = b.order[r];
        b.order[r] = tmp;
        r -= 1;
      }
    }
    if (l > start && l < end) {
      mid = l;
    }
  } else {
    // Midpoint fallback along largest centroid axis
    let ex: f64 = cMaxX - cMinX;
    let ey: f64 = cMaxY - cMinY;
    let ez: f64 = cMaxZ - cMinZ;
    let axis: i32 = 0;
    if (ey > ex && ey >= ez) axis = 1;
    else if (ez > ex && ez > ey) axis = 2;
    let cLo: f64 = cMinX if axis == 0 else (cMinY if axis == 1 else cMinZ);
    let cHi: f64 = cMaxX if axis == 0 else (cMaxY if axis == 1 else cMaxZ);
    if (cHi - cLo > 1.0e-12) {
      let splitVal: f64 = 0.5 * (cLo + cHi);
      let l: i32 = start;
      let r: i32 = end - 1;
      while (l <= r) {
        if (primCentroid(b, b.order[l], axis) < splitVal) {
          l += 1;
        } else {
          let tmp: i32 = b.order[l];
          b.order[l] = b.order[r];
          b.order[r] = tmp;
          r -= 1;
        }
      }
      if (l > start && l < end) {
        mid = l;
      }
    }
  }

  b.primIdx[node] = -1;
  b.left[node] = bvhBuildRange(b, sw, start, mid);
  b.right[node] = bvhBuildRange(b, sw, mid, end);
  return node;
}

export function bvhBuild(bvhPtr: usize): i32 {
  if (bvhPtr == 0) return -1;
  let b: BvhTree = (bvhPtr as BvhTree);
  if (b.primCount <= 0) {
    b.nodeCount = 0;
    b.root = -1;
    return -1;
  }
  let needNodes: i32 = b.primCount * 2 + 1;
  if (needNodes > b.nodeCap) {
    allocNodeArrays(b, needNodes);
  }
  for (let i: i32 = 0; i < b.primCount; i += 1) {
    b.order[i] = i;
  }
  b.nodeCount = 0;

  let mark: usize = scratchMark();
  let swPtr: usize = stdScratchAlloc(sizeof(BvhSahWork));
  let sw: BvhSahWork = (swPtr as BvhSahWork);
  sw.cnt = stdScratchAlloc(BVH_SAH_BINS * 4) as ptr<i32>;
  sw.bMinX = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.bMinY = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.bMinZ = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.bMaxX = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.bMaxY = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.bMaxZ = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.prefSa = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.prefCnt = stdScratchAlloc(BVH_SAH_BINS * 4) as ptr<i32>;
  sw.sufSa = stdScratchAlloc(BVH_SAH_BINS * 8) as ptr<f64>;
  sw.sufCnt = stdScratchAlloc(BVH_SAH_BINS * 4) as ptr<i32>;

  let root: i32 = bvhBuildRange(b, sw, 0, b.primCount);
  scratchReset(mark);
  b.root = root;
  return root;
}

export function bvhQueryAabb(
  bvhPtr: usize,
  qMinX: f64,
  qMinY: f64,
  qMinZ: f64,
  qMaxX: f64,
  qMaxY: f64,
  qMaxZ: f64,
  outIds: ptr<i32>,
  maxOut: i32
): i32 {
  if (bvhPtr == 0) return 0;
  let b: BvhTree = (bvhPtr as BvhTree);
  if (b.root < 0 || b.nodeCount <= 0) return 0;

  let qx0: f64 = fmin(qMinX, qMaxX);
  let qy0: f64 = fmin(qMinY, qMaxY);
  let qz0: f64 = fmin(qMinZ, qMaxZ);
  let qx1: f64 = fmax(qMinX, qMaxX);
  let qy1: f64 = fmax(qMinY, qMaxY);
  let qz1: f64 = fmax(qMinZ, qMaxZ);

  let mark: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let stack: ptr<i32> = stdScratchAlloc(stackCap * 4) as ptr<i32>;
  let sp: i32 = 0;
  stack[sp] = b.root;
  sp += 1;

  let hits: i32 = 0;
  while (sp > 0) {
    sp -= 1;
    let node: i32 = stack[sp];
    if (!aabbOverlap(
      qx0, qy0, qz0, qx1, qy1, qz1,
      b.minX[node], b.minY[node], b.minZ[node],
      b.maxX[node], b.maxY[node], b.maxZ[node]
    )) {
      continue;
    }
    let p: i32 = b.primIdx[node];
    if (p >= 0) {
      if ((outIds as usize) != 0 && hits < maxOut) {
        outIds[hits] = b.pId[p];
        hits += 1;
        if (hits >= maxOut) break;
      } else if ((outIds as usize) == 0) {
        hits += 1;
      }
    } else {
      let lc: i32 = b.left[node];
      let rc: i32 = b.right[node];
      if (rc >= 0) { stack[sp] = rc; sp += 1; }
      if (lc >= 0) { stack[sp] = lc; sp += 1; }
    }
  }

  scratchReset(mark);
  return hits;
}

export function bvhRayHit(
  bvhPtr: usize,
  ox: f64,
  oy: f64,
  oz: f64,
  dx: f64,
  dy: f64,
  dz: f64,
  outT: ptr<f64>
): i32 {
  if (bvhPtr == 0) return -1;
  let b: BvhTree = (bvhPtr as BvhTree);
  if (b.root < 0 || b.nodeCount <= 0) return -1;

  let mark: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let stack: ptr<i32> = stdScratchAlloc(stackCap * 4) as ptr<i32>;
  let sp: i32 = 0;

  let rootT: f64 = rayAabbDist(
    ox, oy, oz, dx, dy, dz,
    b.minX[b.root], b.minY[b.root], b.minZ[b.root],
    b.maxX[b.root], b.maxY[b.root], b.maxZ[b.root],
    BVH_INF
  );
  if (rootT >= BVH_INF) {
    scratchReset(mark);
    return -1;
  }

  stack[sp] = b.root;
  sp += 1;

  let bestT: f64 = BVH_INF;
  let bestId: i32 = -1;

  while (sp > 0) {
    sp -= 1;
    let node: i32 = stack[sp];
    let p: i32 = b.primIdx[node];
    if (p >= 0) {
      let tHit: f64 = rayAabbDist(
        ox, oy, oz, dx, dy, dz,
        b.pMinX[p], b.pMinY[p], b.pMinZ[p],
        b.pMaxX[p], b.pMaxY[p], b.pMaxZ[p],
        bestT
      );
      if (tHit < bestT) {
        bestT = tHit;
        bestId = b.pId[p];
      }
      continue;
    }

    let lc: i32 = b.left[node];
    let rc: i32 = b.right[node];
    let tl: f64 = rayAabbDist(
          ox, oy, oz, dx, dy, dz,
          b.minX[lc], b.minY[lc], b.minZ[lc],
          b.maxX[lc], b.maxY[lc], b.maxZ[lc],
          bestT
        ) if lc >= 0 else BVH_INF;
    let tr: f64 = rayAabbDist(
          ox, oy, oz, dx, dy, dz,
          b.minX[rc], b.minY[rc], b.minZ[rc],
          b.maxX[rc], b.maxY[rc], b.maxZ[rc],
          bestT
        ) if rc >= 0 else BVH_INF;

    if (tl < bestT && tr < bestT) {
      if (tl < tr) {
        stack[sp] = rc; sp += 1;
        stack[sp] = lc; sp += 1;
      } else {
        stack[sp] = lc; sp += 1;
        stack[sp] = rc; sp += 1;
      }
    } else if (tl < bestT) {
      stack[sp] = lc; sp += 1;
    } else if (tr < bestT) {
      stack[sp] = rc; sp += 1;
    }
  }

  scratchReset(mark);
  if (bestId >= 0 && (outT as usize) != 0) {
    outT[0] = bestT;
  }
  return bestId;
}

export function bvhMinClearance(
  bvhPtr: usize,
  outPairA: ptr<i32>,
  outPairB: ptr<i32>,
  outInterferenceCount: ptr<i32>
): f64 {
  if ((outPairA as usize) != 0) outPairA[0] = -1;
  if ((outPairB as usize) != 0) outPairB[0] = -1;
  if ((outInterferenceCount as usize) != 0) outInterferenceCount[0] = 0;
  if (bvhPtr == 0) return 0.0;
  let b: BvhTree = (bvhPtr as BvhTree);
  if (b.primCount < 2) return 0.0;
  if (b.root < 0 || b.nodeCount <= 0) {
    bvhBuild(bvhPtr);
  }

  let mark: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let stack: ptr<i32> = stdScratchAlloc(stackCap * 4) as ptr<i32>;

  let bestClearance: f64 = BVH_INF;
  let hasBest: bool = false;
  let bestA: i32 = -1;
  let bestB: i32 = -1;
  let interferences: i32 = 0;

  for (let i: i32 = 0; i < b.primCount; i += 1) {
    let aMinX: f64 = b.pMinX[i];
    let aMinY: f64 = b.pMinY[i];
    let aMinZ: f64 = b.pMinZ[i];
    let aMaxX: f64 = b.pMaxX[i];
    let aMaxY: f64 = b.pMaxY[i];
    let aMaxZ: f64 = b.pMaxZ[i];

    let sp: i32 = 0;
    stack[sp] = b.root;
    sp += 1;

    while (sp > 0) {
      sp -= 1;
      let node: i32 = stack[sp];
      let nd: f64 = aabbSignedDistance(
        aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ,
        b.minX[node], b.minY[node], b.minZ[node],
        b.maxX[node], b.maxY[node], b.maxZ[node]
      );
      // Prune only when node cannot overlap (nd >= 0) and cannot improve bestClearance
      if (hasBest && nd >= bestClearance && nd >= 0.0) {
        continue;
      }

      let j: i32 = b.primIdx[node];
      if (j >= 0) {
        if (j > i) {
          let pd: f64 = aabbSignedDistance(
            aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ,
            b.pMinX[j], b.pMinY[j], b.pMinZ[j],
            b.pMaxX[j], b.pMaxY[j], b.pMaxZ[j]
          );
          if (pd < 0.0) {
            interferences += 1;
          }
          if (!hasBest || pd < bestClearance) {
            bestClearance = pd;
            hasBest = true;
            bestA = b.pId[i];
            bestB = b.pId[j];
          }
        }
      } else {
        let lc: i32 = b.left[node];
        let rc: i32 = b.right[node];
        if (rc >= 0) { stack[sp] = rc; sp += 1; }
        if (lc >= 0) { stack[sp] = lc; sp += 1; }
      }
    }
  }

  scratchReset(mark);
  if ((outPairA as usize) != 0) outPairA[0] = bestA;
  if ((outPairB as usize) != 0) outPairB[0] = bestB;
  if ((outInterferenceCount as usize) != 0) outInterferenceCount[0] = interferences;
  return bestClearance if hasBest else 0.0;
}
