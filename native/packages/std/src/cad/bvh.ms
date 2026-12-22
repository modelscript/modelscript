// SPDX-License-Identifier: AGPL-3.0-or-later
// High-Speed SoA Bounding Volume Hierarchy (BVH) with SAH Build, Raycast, & Clearance/Interference Queries.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { copyBytes } from "../mem/bytes";
import { abs, max, min, sqrt } from "../core/math";

const BVH_SAH_BINS: i32 = 8;
const BVH_INF: f64 = 1.0e300;

export class BvhTree {
  minX: f64*;
  minY: f64*;
  minZ: f64*;
  maxX: f64*;
  maxY: f64*;
  maxZ: f64*;
  left: i32*;
  right: i32*;
  primIdx: i32*;
  nodeCount: i32;
  primCount: i32;
  cap: i32;
  nodeCap: i32;
  root: i32;
  pId: i32*;
  pMinX: f64*;
  pMinY: f64*;
  pMinZ: f64*;
  pMaxX: f64*;
  pMaxY: f64*;
  pMaxZ: f64*;
  order: i32*;
}

class BvhSahWork {
  cnt: i32*;
  bMinX: f64*;
  bMinY: f64*;
  bMinZ: f64*;
  bMaxX: f64*;
  bMaxY: f64*;
  bMaxZ: f64*;
  prefSa: f64*;
  prefCnt: i32*;
  sufSa: f64*;
  sufCnt: i32*;
}

function bvhAabbSurfaceArea(minX: f64, minY: f64, minZ: f64, maxX: f64, maxY: f64, maxZ: f64): f64 {
  let dx: f64 = maxX - minX;
  let dy: f64 = maxY - minY;
  let dz: f64 = maxZ - minZ;
  if (dx < 0.0) dx = 0.0;
  if (dy < 0.0) dy = 0.0;
  if (dz < 0.0) dz = 0.0;
  return 2.0 * (dx * dy + dy * dz + dz * dx);
}

function bvhAabbOverlap(
  aMinX: f64, aMinY: f64, aMinZ: f64, aMaxX: f64, aMaxY: f64, aMaxZ: f64,
  bMinX: f64, bMinY: f64, bMinZ: f64, bMaxX: f64, bMaxY: f64, bMaxZ: f64
): bool {
  return (
    aMaxX >= bMinX && aMinX <= bMaxX &&
    aMaxY >= bMinY && aMinY <= bMaxY &&
    aMaxZ >= bMinZ && aMinZ <= bMaxZ
  );
}

function bvhAabbSignedDistance(
  aMinX: f64, aMinY: f64, aMinZ: f64, aMaxX: f64, aMaxY: f64, aMaxZ: f64,
  bMinX: f64, bMinY: f64, bMinZ: f64, bMaxX: f64, bMaxY: f64, bMaxZ: f64
): f64 {
  let gx: f64 = max(aMinX - bMaxX, bMinX - aMaxX);
  let gy: f64 = max(aMinY - bMaxY, bMinY - aMaxY);
  let gz: f64 = max(aMinZ - bMaxZ, bMinZ - aMaxZ);
  if (gx <= 0.0 && gy <= 0.0 && gz <= 0.0) {
    return max(gx, max(gy, gz));
  }
  let dx: f64 = gx if gx > 0.0 else 0.0;
  let dy: f64 = gy if gy > 0.0 else 0.0;
  let dz: f64 = gz if gz > 0.0 else 0.0;
  return sqrt(dx * dx + dy * dy + dz * dz);
}

function bvhRayAabbDist(
  ox: f64, oy: f64, oz: f64,
  dx: f64, dy: f64, dz: f64,
  minX: f64, minY: f64, minZ: f64,
  maxX: f64, maxY: f64, maxZ: f64,
  maxDist: f64
): f64 {
  let tMin: f64 = 0.0;
  let tMax: f64 = maxDist;
  if (abs(dx) < 1.0e-18) {
    if (ox < minX || ox > maxX) return BVH_INF;
  } else {
    let invX: f64 = 1.0 / dx;
    let t0: f64 = (minX - ox) * invX;
    let t1: f64 = (maxX - ox) * invX;
    if (t0 > t1) {
      let tmp: f64 = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  if (abs(dy) < 1.0e-18) {
    if (oy < minY || oy > maxY) return BVH_INF;
  } else {
    let invY: f64 = 1.0 / dy;
    let t0: f64 = (minY - oy) * invY;
    let t1: f64 = (maxY - oy) * invY;
    if (t0 > t1) {
      let tmp: f64 = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  if (abs(dz) < 1.0e-18) {
    if (oz < minZ || oz > maxZ) return BVH_INF;
  } else {
    let invZ: f64 = 1.0 / dz;
    let t0: f64 = (minZ - oz) * invZ;
    let t1: f64 = (maxZ - oz) * invZ;
    if (t0 > t1) {
      let tmp: f64 = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMax < tMin) return BVH_INF;
  }
  return tMin;
}

function bvhAllocNodeArrays(b: BvhTree, nodeCap: i32): void {
  let nf: usize = (nodeCap as usize) * 8usize;
  let ni: usize = (nodeCap as usize) * 4usize;
  unsafe {
    b.minX = alloc(nf) as f64*;
    b.minY = alloc(nf) as f64*;
    b.minZ = alloc(nf) as f64*;
    b.maxX = alloc(nf) as f64*;
    b.maxY = alloc(nf) as f64*;
    b.maxZ = alloc(nf) as f64*;
    b.left = alloc(ni) as i32*;
    b.right = alloc(ni) as i32*;
    b.primIdx = alloc(ni) as i32*;
  }
  b.nodeCap = nodeCap;
}

export function bvhNew(maxPrims: i32): BvhTree {
  let c: i32 = maxPrims if maxPrims > 0 else 16;
  let b: BvhTree = 0 as BvhTree;
  let cf: usize = (c as usize) * 8usize;
  let ci: usize = (c as usize) * 4usize;
  unsafe {
    b = alloc(sizeof(BvhTree)) as BvhTree;
    if ((b as usize) == 0) return 0 as BvhTree;
    b.cap = c;
    b.primCount = 0;
    b.nodeCount = 0;
    b.root = -1;
    bvhAllocNodeArrays(b, c * 2 + 1);
    b.pId = alloc(ci) as i32*;
    b.pMinX = alloc(cf) as f64*;
    b.pMinY = alloc(cf) as f64*;
    b.pMinZ = alloc(cf) as f64*;
    b.pMaxX = alloc(cf) as f64*;
    b.pMaxY = alloc(cf) as f64*;
    b.pMaxZ = alloc(cf) as f64*;
    b.order = alloc(ci) as i32*;
  }
  return b;
}

function bvhGrowPrims(b: BvhTree): void {
  let oldCap: i32 = b.cap;
  let nc: i32 = oldCap * 2;
  let nf: usize = (nc as usize) * 8usize;
  let ni: usize = (nc as usize) * 4usize;
  let oldF: usize = (oldCap as usize) * 8usize;
  let oldI: usize = (oldCap as usize) * 4usize;
  unsafe {
    let npId: i32* = alloc(ni) as i32*;
    let npMinX: f64* = alloc(nf) as f64*;
    let npMinY: f64* = alloc(nf) as f64*;
    let npMinZ: f64* = alloc(nf) as f64*;
    let npMaxX: f64* = alloc(nf) as f64*;
    let npMaxY: f64* = alloc(nf) as f64*;
    let npMaxZ: f64* = alloc(nf) as f64*;
    let nOrder: i32* = alloc(ni) as i32*;
    copyBytes(npId as usize, b.pId as usize, oldI);
    copyBytes(npMinX as usize, b.pMinX as usize, oldF);
    copyBytes(npMinY as usize, b.pMinY as usize, oldF);
    copyBytes(npMinZ as usize, b.pMinZ as usize, oldF);
    copyBytes(npMaxX as usize, b.pMaxX as usize, oldF);
    copyBytes(npMaxY as usize, b.pMaxY as usize, oldF);
    copyBytes(npMaxZ as usize, b.pMaxZ as usize, oldF);
    copyBytes(nOrder as usize, b.order as usize, oldI);
    b.pId = npId;
    b.pMinX = npMinX;
    b.pMinY = npMinY;
    b.pMinZ = npMinZ;
    b.pMaxX = npMaxX;
    b.pMaxY = npMaxY;
    b.pMaxZ = npMaxZ;
    b.order = nOrder;
  }
  b.cap = nc;
  let needNodes: i32 = nc * 2 + 1;
  if (needNodes > b.nodeCap) {
    bvhAllocNodeArrays(b, needNodes);
  }
}

export function bvhAddBox(
  b: BvhTree,
  id: i32,
  minX: f64,
  minY: f64,
  minZ: f64,
  maxX: f64,
  maxY: f64,
  maxZ: f64
): i32 {
  if ((b as usize) == 0) return -1;
  if (b.primCount >= b.cap) {
    bvhGrowPrims(b);
  }
  let idx: i32 = b.primCount;
  unsafe {
    b.pId[idx] = id;
    b.pMinX[idx] = min(minX, maxX);
    b.pMinY[idx] = min(minY, maxY);
    b.pMinZ[idx] = min(minZ, maxZ);
    b.pMaxX[idx] = max(minX, maxX);
    b.pMaxY[idx] = max(minY, maxY);
    b.pMaxZ[idx] = max(minZ, maxZ);
    b.order[idx] = idx;
  }
  b.primCount = idx + 1;
  return idx;
}

function bvhPrimCentroid(b: BvhTree, p: i32, axis: i32): f64 {
  unsafe {
    if (axis == 0) return 0.5 * (b.pMinX[p] + b.pMaxX[p]);
    if (axis == 1) return 0.5 * (b.pMinY[p] + b.pMaxY[p]);
    return 0.5 * (b.pMinZ[p] + b.pMaxZ[p]);
  }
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

  unsafe {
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
          let c: f64 = bvhPrimCentroid(b, p, axis);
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
          sw.prefSa[k] = bvhAabbSurfaceArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ) if runCnt > 0 else 0.0;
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
          sw.sufSa[idx] = bvhAabbSurfaceArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ) if runCnt > 0 else 0.0;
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
        let c: f64 = bvhPrimCentroid(b, b.order[l], bestAxis);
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
          if (bvhPrimCentroid(b, b.order[l], axis) < splitVal) {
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
  }
  return node;
}

@alloc(ManualScratch)
export function bvhBuild(b: BvhTree): i32 {
  if ((b as usize) == 0) return -1;
  if (b.primCount <= 0) {
    b.nodeCount = 0;
    b.root = -1;
    return -1;
  }
  let needNodes: i32 = b.primCount * 2 + 1;
  if (needNodes > b.nodeCap) {
    bvhAllocNodeArrays(b, needNodes);
  }
  unsafe {
    for (let i: i32 = 0; i < b.primCount; i += 1) {
      b.order[i] = i;
    }
  }
  b.nodeCount = 0;

  let saved: usize = scratchMark();
  let binsF: usize = (BVH_SAH_BINS as usize) * 8usize;
  let binsI: usize = (BVH_SAH_BINS as usize) * 4usize;
  let root: i32 = -1;
  unsafe {
    let sw: BvhSahWork = scratchAlloc(sizeof(BvhSahWork)) as BvhSahWork;
    sw.cnt = scratchAlloc(binsI) as i32*;
    sw.bMinX = scratchAlloc(binsF) as f64*;
    sw.bMinY = scratchAlloc(binsF) as f64*;
    sw.bMinZ = scratchAlloc(binsF) as f64*;
    sw.bMaxX = scratchAlloc(binsF) as f64*;
    sw.bMaxY = scratchAlloc(binsF) as f64*;
    sw.bMaxZ = scratchAlloc(binsF) as f64*;
    sw.prefSa = scratchAlloc(binsF) as f64*;
    sw.prefCnt = scratchAlloc(binsI) as i32*;
    sw.sufSa = scratchAlloc(binsF) as f64*;
    sw.sufCnt = scratchAlloc(binsI) as i32*;
    root = bvhBuildRange(b, sw, 0, b.primCount);
  }
  scratchReset(saved);
  b.root = root;
  return root;
}

@alloc(ManualScratch)
export function bvhQueryAabb(
  b: BvhTree,
  qMinX: f64,
  qMinY: f64,
  qMinZ: f64,
  qMaxX: f64,
  qMaxY: f64,
  qMaxZ: f64,
  outIds: i32*,
  maxOut: i32
): i32 {
  if ((b as usize) == 0) return 0;
  if (b.root < 0 || b.nodeCount <= 0) return 0;

  let qx0: f64 = min(qMinX, qMaxX);
  let qy0: f64 = min(qMinY, qMaxY);
  let qz0: f64 = min(qMinZ, qMaxZ);
  let qx1: f64 = max(qMinX, qMaxX);
  let qy1: f64 = max(qMinY, qMaxY);
  let qz1: f64 = max(qMinZ, qMaxZ);

  let saved: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let hits: i32 = 0;
  unsafe {
    let stack: i32* = scratchAlloc((stackCap as usize) * 4usize) as i32*;
    let sp: i32 = 0;
    stack[sp] = b.root;
    sp += 1;

    while (sp > 0) {
      sp -= 1;
      let node: i32 = stack[sp];
      if (!bvhAabbOverlap(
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
  }

  scratchReset(saved);
  return hits;
}

@alloc(ManualScratch)
export function bvhRayHit(
  b: BvhTree,
  ox: f64,
  oy: f64,
  oz: f64,
  dx: f64,
  dy: f64,
  dz: f64,
  outT: f64*
): i32 {
  if ((b as usize) == 0) return -1;
  if (b.root < 0 || b.nodeCount <= 0) return -1;

  let saved: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let bestT: f64 = BVH_INF;
  let bestId: i32 = -1;

  unsafe {
    let stack: i32* = scratchAlloc((stackCap as usize) * 4usize) as i32*;
    let sp: i32 = 0;

    let rootT: f64 = bvhRayAabbDist(
      ox, oy, oz, dx, dy, dz,
      b.minX[b.root], b.minY[b.root], b.minZ[b.root],
      b.maxX[b.root], b.maxY[b.root], b.maxZ[b.root],
      BVH_INF
    );
    if (rootT >= BVH_INF) {
      scratchReset(saved);
      return -1;
    }

    stack[sp] = b.root;
    sp += 1;

    while (sp > 0) {
      sp -= 1;
      let node: i32 = stack[sp];
      let p: i32 = b.primIdx[node];
      if (p >= 0) {
        let tHit: f64 = bvhRayAabbDist(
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
      let tl: f64 = BVH_INF;
      if (lc >= 0) {
        tl = bvhRayAabbDist(
          ox, oy, oz, dx, dy, dz,
          b.minX[lc], b.minY[lc], b.minZ[lc],
          b.maxX[lc], b.maxY[lc], b.maxZ[lc],
          bestT
        );
      }
      let tr: f64 = BVH_INF;
      if (rc >= 0) {
        tr = bvhRayAabbDist(
          ox, oy, oz, dx, dy, dz,
          b.minX[rc], b.minY[rc], b.minZ[rc],
          b.maxX[rc], b.maxY[rc], b.maxZ[rc],
          bestT
        );
      }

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

    if (bestId >= 0 && (outT as usize) != 0) {
      outT[0] = bestT;
    }
  }

  scratchReset(saved);
  return bestId;
}

@alloc(ManualScratch)
export function bvhMinClearance(
  b: BvhTree,
  outPairA: i32*,
  outPairB: i32*,
  outInterferenceCount: i32*
): f64 {
  unsafe {
    if ((outPairA as usize) != 0) outPairA[0] = -1;
    if ((outPairB as usize) != 0) outPairB[0] = -1;
    if ((outInterferenceCount as usize) != 0) outInterferenceCount[0] = 0;
  }
  if ((b as usize) == 0) return 0.0;
  if (b.primCount < 2) return 0.0;
  if (b.root < 0 || b.nodeCount <= 0) {
    bvhBuild(b);
  }

  let saved: usize = scratchMark();
  let stackCap: i32 = b.nodeCount + 4;
  let bestClearance: f64 = BVH_INF;
  let hasBest: bool = false;
  let bestA: i32 = -1;
  let bestB: i32 = -1;
  let interferences: i32 = 0;

  unsafe {
    let stack: i32* = scratchAlloc((stackCap as usize) * 4usize) as i32*;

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
        let nd: f64 = bvhAabbSignedDistance(
          aMinX, aMinY, aMinZ, aMaxX, aMaxY, aMaxZ,
          b.minX[node], b.minY[node], b.minZ[node],
          b.maxX[node], b.maxY[node], b.maxZ[node]
        );
        if (hasBest && nd >= bestClearance && nd >= 0.0) {
          continue;
        }

        let j: i32 = b.primIdx[node];
        if (j >= 0) {
          if (j > i) {
            let pd: f64 = bvhAabbSignedDistance(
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

    if ((outPairA as usize) != 0) outPairA[0] = bestA;
    if ((outPairB as usize) != 0) outPairB[0] = bestB;
    if ((outInterferenceCount as usize) != 0) outInterferenceCount[0] = interferences;
  }

  scratchReset(saved);
  return bestClearance if hasBest else 0.0;
}
