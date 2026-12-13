// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getOutGradX,
  getOutGradY,
  getOutGradZ,
  getOutProv,
  nodeCount,
} from "./arena";
import { classifyBox, evalForward, evalWithGradients } from "./eval";

/**
 * Interval-Pruned Hermite Dual Contouring in WebAssembly Linear Memory.
 *
 * Uses sound interval octree pruning (`classifyBox`) to skip empty/interior space,
 * refines edge zero crossings, solves a regularized 3x3 QEF per boundary cell to
 * reconstruct sharp edges & corners, and emits watertight CCW triangle meshes
 * with per-vertex provenance IDs.
 */

// Corner offsets (bit0=+x, bit1=+y, bit2=+z)
const CORNER_DX = new StaticArray<i32>(8);
const CORNER_DY = new StaticArray<i32>(8);
const CORNER_DZ = new StaticArray<i32>(8);
unchecked((CORNER_DX[0] = 0)); unchecked((CORNER_DY[0] = 0)); unchecked((CORNER_DZ[0] = 0));
unchecked((CORNER_DX[1] = 1)); unchecked((CORNER_DY[1] = 0)); unchecked((CORNER_DZ[1] = 0));
unchecked((CORNER_DX[2] = 0)); unchecked((CORNER_DY[2] = 1)); unchecked((CORNER_DZ[2] = 0));
unchecked((CORNER_DX[3] = 1)); unchecked((CORNER_DY[3] = 1)); unchecked((CORNER_DZ[3] = 0));
unchecked((CORNER_DX[4] = 0)); unchecked((CORNER_DY[4] = 0)); unchecked((CORNER_DZ[4] = 1));
unchecked((CORNER_DX[5] = 1)); unchecked((CORNER_DY[5] = 0)); unchecked((CORNER_DZ[5] = 1));
unchecked((CORNER_DX[6] = 0)); unchecked((CORNER_DY[6] = 1)); unchecked((CORNER_DZ[6] = 1));
unchecked((CORNER_DX[7] = 1)); unchecked((CORNER_DY[7] = 1)); unchecked((CORNER_DZ[7] = 1));

// 12 cube edges (4 X, 4 Y, 4 Z)
const EDGE_A = new StaticArray<i32>(12);
const EDGE_B = new StaticArray<i32>(12);
unchecked((EDGE_A[0] = 0));  unchecked((EDGE_B[0] = 1));
unchecked((EDGE_A[1] = 2));  unchecked((EDGE_B[1] = 3));
unchecked((EDGE_A[2] = 4));  unchecked((EDGE_B[2] = 5));
unchecked((EDGE_A[3] = 6));  unchecked((EDGE_B[3] = 7));
unchecked((EDGE_A[4] = 0));  unchecked((EDGE_B[4] = 2));
unchecked((EDGE_A[5] = 1));  unchecked((EDGE_B[5] = 3));
unchecked((EDGE_A[6] = 4));  unchecked((EDGE_B[6] = 6));
unchecked((EDGE_A[7] = 5));  unchecked((EDGE_B[7] = 7));
unchecked((EDGE_A[8] = 0));  unchecked((EDGE_B[8] = 4));
unchecked((EDGE_A[9] = 1));  unchecked((EDGE_B[9] = 5));
unchecked((EDGE_A[10] = 2)); unchecked((EDGE_B[10] = 6));
unchecked((EDGE_A[11] = 3)); unchecked((EDGE_B[11] = 7));

// Iterative octree stack (max depth 7 -> max 8*7 + 1 = 57 entries; allocate 256)
const MAX_STACK: i32 = 256;
const stackIx = new StaticArray<i32>(MAX_STACK);
const stackIy = new StaticArray<i32>(MAX_STACK);
const stackIz = new StaticArray<i32>(MAX_STACK);
const stackLvl = new StaticArray<i32>(MAX_STACK);

// Leaf cell scratch arrays
const cornerVals = new StaticArray<f64>(8);
const crossPx = new StaticArray<f64>(12);
const crossPy = new StaticArray<f64>(12);
const crossPz = new StaticArray<f64>(12);
const crossNx = new StaticArray<f64>(12);
const crossNy = new StaticArray<f64>(12);
const crossNz = new StaticArray<f64>(12);

// Dynamic output buffers in linear memory
let vertPtr: usize = 0;
let normPtr: usize = 0;
let provPtr: usize = 0;
let vertCap: i32 = 0;
let vertCount: u32 = 0;

let idxPtr: usize = 0;
let idxCap: i32 = 0;
let triCount: u32 = 0;

// Active boundary cells for quad emission
let activeIxPtr: usize = 0;
let activeIyPtr: usize = 0;
let activeIzPtr: usize = 0;
let activeMaskPtr: usize = 0;
let activeVertPtr: usize = 0;
let activeCap: i32 = 0;
let activeCount: u32 = 0;

// Open-addressed hash table: key = ((ix | (iy << 10) | (iz << 20)) + 1), 0 = empty
let htKeysPtr: usize = 0;
let htValsPtr: usize = 0;
let htCap: i32 = 0;

let prunedNodeCount: u32 = 0;

function ensureVertCap(needed: i32): void {
  if (needed <= vertCap) return;
  let nextCap = vertCap == 0 ? 4096 : vertCap;
  while (nextCap < needed) nextCap <<= 1;
  const f32Bytes = nextCap * 3 * 4;
  const u32Bytes = nextCap * 4;
  vertPtr = vertPtr == 0 ? heap.alloc(f32Bytes) : heap.realloc(vertPtr, f32Bytes);
  normPtr = normPtr == 0 ? heap.alloc(f32Bytes) : heap.realloc(normPtr, f32Bytes);
  provPtr = provPtr == 0 ? heap.alloc(u32Bytes) : heap.realloc(provPtr, u32Bytes);
  vertCap = nextCap;
}

function ensureIdxCap(neededTris: i32): void {
  if (neededTris <= idxCap) return;
  let nextCap = idxCap == 0 ? 8192 : idxCap;
  while (nextCap < neededTris) nextCap <<= 1;
  const bytes = nextCap * 3 * 4;
  idxPtr = idxPtr == 0 ? heap.alloc(bytes) : heap.realloc(idxPtr, bytes);
  idxCap = nextCap;
}

function ensureActiveCap(needed: i32): void {
  if (needed <= activeCap) return;
  let nextCap = activeCap == 0 ? 4096 : activeCap;
  while (nextCap < needed) nextCap <<= 1;
  const bytes = nextCap * 4;
  activeIxPtr = activeIxPtr == 0 ? heap.alloc(bytes) : heap.realloc(activeIxPtr, bytes);
  activeIyPtr = activeIyPtr == 0 ? heap.alloc(bytes) : heap.realloc(activeIyPtr, bytes);
  activeIzPtr = activeIzPtr == 0 ? heap.alloc(bytes) : heap.realloc(activeIzPtr, bytes);
  activeMaskPtr = activeMaskPtr == 0 ? heap.alloc(bytes) : heap.realloc(activeMaskPtr, bytes);
  activeVertPtr = activeVertPtr == 0 ? heap.alloc(bytes) : heap.realloc(activeVertPtr, bytes);
  activeCap = nextCap;
}

@inline
function packCellKey(ix: i32, iy: i32, iz: i32): u32 {
  return (<u32>ix | (<u32>iy << 10) | (<u32>iz << 20)) + 1;
}

@inline
function hashKey(k: u32, mask: u32): u32 {
  let x = k;
  x ^= x >> 16;
  x *= 0x85ebca6b;
  x ^= x >> 13;
  x *= 0xc2b2ae35;
  x ^= x >> 16;
  return x & mask;
}

function initHashTable(minBuckets: i32): void {
  let cap = 8192;
  while (cap < minBuckets) cap <<= 1;
  if (cap > htCap) {
    const bytes = cap * 4;
    htKeysPtr = htKeysPtr == 0 ? heap.alloc(bytes) : heap.realloc(htKeysPtr, bytes);
    htValsPtr = htValsPtr == 0 ? heap.alloc(bytes) : heap.realloc(htValsPtr, bytes);
    htCap = cap;
  }
  memory.fill(htKeysPtr, 0, <usize>(htCap * 4));
}

function rehashIfNeeded(): void {
  if (<i32>(activeCount * 2) < htCap) return;
  const oldCap = htCap;
  const newCap = oldCap << 1;
  const newBytes = newCap * 4;
  const newKeys = heap.alloc(newBytes);
  const newVals = heap.alloc(newBytes);
  memory.fill(newKeys, 0, <usize>newBytes);
  const mask: u32 = <u32>(newCap - 1);

  for (let i: i32 = 0; i < oldCap; i++) {
    const k = load<u32>(htKeysPtr + (<usize>i << 2));
    if (k == 0) continue;
    const v = load<u32>(htValsPtr + (<usize>i << 2));
    let slot = hashKey(k, mask);
    while (load<u32>(newKeys + (<usize>slot << 2)) != 0) {
      slot = (slot + 1) & mask;
    }
    store<u32>(newKeys + (<usize>slot << 2), k);
    store<u32>(newVals + (<usize>slot << 2), v);
  }

  heap.free(htKeysPtr);
  heap.free(htValsPtr);
  htKeysPtr = newKeys;
  htValsPtr = newVals;
  htCap = newCap;
}

function htInsert(ix: i32, iy: i32, iz: i32, vertIdx: u32): void {
  rehashIfNeeded();
  const k = packCellKey(ix, iy, iz);
  const mask: u32 = <u32>(htCap - 1);
  let slot = hashKey(k, mask);
  while (true) {
    const existing = load<u32>(htKeysPtr + (<usize>slot << 2));
    if (existing == 0 || existing == k) {
      store<u32>(htKeysPtr + (<usize>slot << 2), k);
      store<u32>(htValsPtr + (<usize>slot << 2), vertIdx);
      return;
    }
    slot = (slot + 1) & mask;
  }
}

function htLookup(ix: i32, iy: i32, iz: i32): i32 {
  if (ix < 0 || iy < 0 || iz < 0) return -1;
  const k = packCellKey(ix, iy, iz);
  const mask: u32 = <u32>(htCap - 1);
  let slot = hashKey(k, mask);
  while (true) {
    const existing = load<u32>(htKeysPtr + (<usize>slot << 2));
    if (existing == 0) return -1;
    if (existing == k) return <i32>load<u32>(htValsPtr + (<usize>slot << 2));
    slot = (slot + 1) & mask;
  }
}

@inline
function emitTri(a: u32, b: u32, c: u32): void {
  ensureIdxCap(<i32>(triCount + 1));
  const off = <usize>triCount * 12;
  store<u32>(idxPtr + off, a);
  store<u32>(idxPtr + off + 4, b);
  store<u32>(idxPtr + off + 8, c);
  triCount++;
}

@inline
function clampRange(v: f64, lo: f64, hi: f64): f64 {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/**
 * Extracts a watertight, sharp-edge-preserving triangle mesh using
 * interval-pruned octree Dual Contouring with QEF vertex placement.
 */
export function extractDualContour(
  rootId: u32,
  xMin: f64,
  xMax: f64,
  yMin: f64,
  yMax: f64,
  zMin: f64,
  zMax: f64,
  depth: u32,
): u32 {
  vertCount = 0;
  triCount = 0;
  activeCount = 0;
  prunedNodeCount = 0;

  if (rootId >= nodeCount) return 0;

  let d: i32 = <i32>depth;
  if (d < 1) d = 1;
  if (d > 7) d = 7;

  const gridRes: i32 = 1 << d;
  const spanX = xMax - xMin;
  const spanY = yMax - yMin;
  const spanZ = zMax - zMin;
  if (spanX <= 0.0 || spanY <= 0.0 || spanZ <= 0.0) return 0;

  const leafStepX = spanX / <f64>gridRes;
  const leafStepY = spanY / <f64>gridRes;
  const leafStepZ = spanZ / <f64>gridRes;

  initHashTable(8192);

  // Push root octree cell
  let sp: i32 = 0;
  unchecked((stackIx[0] = 0));
  unchecked((stackIy[0] = 0));
  unchecked((stackIz[0] = 0));
  unchecked((stackLvl[0] = 0));
  sp = 1;

  while (sp > 0) {
    sp--;
    const ix = unchecked(stackIx[sp]);
    const iy = unchecked(stackIy[sp]);
    const iz = unchecked(stackIz[sp]);
    const lvl = unchecked(stackLvl[sp]);

    const resAtLvl = 1 << lvl;
    const stepX = spanX / <f64>resAtLvl;
    const stepY = spanY / <f64>resAtLvl;
    const stepZ = spanZ / <f64>resAtLvl;

    const bx0 = xMin + <f64>ix * stepX;
    const bx1 = xMin + <f64>(ix + 1) * stepX;
    const by0 = yMin + <f64>iy * stepY;
    const by1 = yMin + <f64>(iy + 1) * stepY;
    const bz0 = zMin + <f64>iz * stepZ;
    const bz1 = zMin + <f64>(iz + 1) * stepZ;

    const cls = classifyBox(rootId, bx0, bx1, by0, by1, bz0, bz1);
    if (cls != 0) {
      prunedNodeCount++;
      continue;
    }

    if (lvl < d) {
      const nextLvl = lvl + 1;
      const cx = ix << 1;
      const cy = iy << 1;
      const cz = iz << 1;
      for (let dz: i32 = 0; dz < 2; dz++) {
        for (let dy: i32 = 0; dy < 2; dy++) {
          for (let dx: i32 = 0; dx < 2; dx++) {
            unchecked((stackIx[sp] = cx + dx));
            unchecked((stackIy[sp] = cy + dy));
            unchecked((stackIz[sp] = cz + dz));
            unchecked((stackLvl[sp] = nextLvl));
            sp++;
          }
        }
      }
      continue;
    }

    // Leaf cell evaluation
    let mask: u32 = 0;
    for (let k: i32 = 0; k < 8; k++) {
      const px = xMin + <f64>(ix + unchecked(CORNER_DX[k])) * leafStepX;
      const py = yMin + <f64>(iy + unchecked(CORNER_DY[k])) * leafStepY;
      const pz = zMin + <f64>(iz + unchecked(CORNER_DZ[k])) * leafStepZ;
      const cv = evalForward(rootId, px, py, pz);
      unchecked((cornerVals[k] = cv));
      if (cv < 0.0) {
        mask |= <u32>(1 << k);
      }
    }

    if (mask == 0 || mask == 255) continue;

    let m: i32 = 0;
    let sumPx: f64 = 0.0;
    let sumPy: f64 = 0.0;
    let sumPz: f64 = 0.0;
    let sumNx: f64 = 0.0;
    let sumNy: f64 = 0.0;
    let sumNz: f64 = 0.0;
    let cellProv: u32 = 0;

    for (let e: i32 = 0; e < 12; e++) {
      const ca = unchecked(EDGE_A[e]);
      const cb = unchecked(EDGE_B[e]);
      const inA = (mask & <u32>(1 << ca)) != 0;
      const inB = (mask & <u32>(1 << cb)) != 0;
      if (inA == inB) continue;

      const pax = xMin + <f64>(ix + unchecked(CORNER_DX[ca])) * leafStepX;
      const pay = yMin + <f64>(iy + unchecked(CORNER_DY[ca])) * leafStepY;
      const paz = zMin + <f64>(iz + unchecked(CORNER_DZ[ca])) * leafStepZ;
      const pbx = xMin + <f64>(ix + unchecked(CORNER_DX[cb])) * leafStepX;
      const pby = yMin + <f64>(iy + unchecked(CORNER_DY[cb])) * leafStepY;
      const pbz = zMin + <f64>(iz + unchecked(CORNER_DZ[cb])) * leafStepZ;

      let v0 = unchecked(cornerVals[ca]);
      let v1 = unchecked(cornerVals[cb]);
      let t0: f64 = 0.0;
      let t1: f64 = 1.0;
      const denom = v1 - v0;
      let t: f64 = Math.abs(denom) > 1e-15 ? clampRange(-v0 / denom, 0.0, 1.0) : 0.5;

      // 6 iterations of safeguarded secant/bisection refinement
      for (let it: i32 = 0; it < 6; it++) {
        const tx = pax + t * (pbx - pax);
        const ty = pay + t * (pby - pay);
        const tz = paz + t * (pbz - paz);
        const vm = evalForward(rootId, tx, ty, tz);
        if (Math.abs(vm) <= 1e-12) break;
        if ((vm < 0.0) == (v0 < 0.0)) {
          t0 = t;
          v0 = vm;
        } else {
          t1 = t;
          v1 = vm;
        }
        const dSec = v1 - v0;
        const tMid = 0.5 * (t0 + t1);
        if (Math.abs(dSec) > 1e-15) {
          const tSec = t0 - (v0 * (t1 - t0)) / dSec;
          const pad = 0.05 * (t1 - t0);
          t = clampRange(tSec, t0 + pad, t1 - pad);
        } else {
          t = tMid;
        }
      }

      const cx = pax + t * (pbx - pax);
      const cy = pay + t * (pby - pay);
      const cz = paz + t * (pbz - paz);
      evalWithGradients(rootId, cx, cy, cz);

      let gx = getOutGradX();
      let gy = getOutGradY();
      let gz = getOutGradZ();
      const glen = Math.sqrt(gx * gx + gy * gy + gz * gz);
      if (glen > 1e-12) {
        const inv = 1.0 / glen;
        gx *= inv;
        gy *= inv;
        gz *= inv;
      } else {
        gx = 0.0;
        gy = 0.0;
        gz = 1.0;
      }

      if (cellProv == 0) {
        cellProv = getOutProv();
      }

      unchecked((crossPx[m] = cx));
      unchecked((crossPy[m] = cy));
      unchecked((crossPz[m] = cz));
      unchecked((crossNx[m] = gx));
      unchecked((crossNy[m] = gy));
      unchecked((crossNz[m] = gz));

      sumPx += cx;
      sumPy += cy;
      sumPz += cz;
      sumNx += gx;
      sumNy += gy;
      sumNz += gz;
      m++;
    }

    if (m == 0) continue;

    const invM = 1.0 / <f64>m;
    const mpx = sumPx * invM;
    const mpy = sumPy * invM;
    const mpz = sumPz * invM;

    // Regularized 3x3 QEF: (A + lambda * I) * delta = b
    const lambda: f64 = 1e-4;
    let a00: f64 = lambda;
    let a01: f64 = 0.0;
    let a02: f64 = 0.0;
    let a11: f64 = lambda;
    let a12: f64 = 0.0;
    let a22: f64 = lambda;
    let b0: f64 = 0.0;
    let b1: f64 = 0.0;
    let b2: f64 = 0.0;

    for (let k: i32 = 0; k < m; k++) {
      const nx = unchecked(crossNx[k]);
      const ny = unchecked(crossNy[k]);
      const nz = unchecked(crossNz[k]);
      const dx = unchecked(crossPx[k]) - mpx;
      const dy = unchecked(crossPy[k]) - mpy;
      const dz = unchecked(crossPz[k]) - mpz;
      const dot = nx * dx + ny * dy + nz * dz;

      a00 += nx * nx;
      a01 += nx * ny;
      a02 += nx * nz;
      a11 += ny * ny;
      a12 += ny * nz;
      a22 += nz * nz;

      b0 += nx * dot;
      b1 += ny * dot;
      b2 += nz * dot;
    }

    const c00 = a11 * a22 - a12 * a12;
    const c01 = a02 * a12 - a01 * a22;
    const c02 = a01 * a12 - a02 * a11;
    const c11 = a00 * a22 - a02 * a02;
    const c12 = a01 * a02 - a00 * a12;
    const c22 = a00 * a11 - a01 * a01;
    const det = a00 * c00 + a01 * c01 + a02 * c02;

    let vx = mpx;
    let vy = mpy;
    let vz = mpz;
    if (det > 1e-18) {
      const invDet = 1.0 / det;
      vx += (c00 * b0 + c01 * b1 + c02 * b2) * invDet;
      vy += (c01 * b0 + c11 * b1 + c12 * b2) * invDet;
      vz += (c02 * b0 + c12 * b1 + c22 * b2) * invDet;
    }

    vx = clampRange(vx, bx0, bx1);
    vy = clampRange(vy, by0, by1);
    vz = clampRange(vz, bz0, bz1);

    let vnx = sumNx;
    let vny = sumNy;
    let vnz = sumNz;
    let nlen = Math.sqrt(vnx * vnx + vny * vny + vnz * vnz);
    if (nlen <= 1e-12) {
      evalWithGradients(rootId, vx, vy, vz);
      vnx = getOutGradX();
      vny = getOutGradY();
      vnz = getOutGradZ();
      nlen = Math.sqrt(vnx * vnx + vny * vny + vnz * vnz);
    }
    if (nlen > 1e-12) {
      const invN = 1.0 / nlen;
      vnx *= invN;
      vny *= invN;
      vnz *= invN;
    } else {
      vnx = 0.0;
      vny = 0.0;
      vnz = 1.0;
    }

    const vIdx = vertCount;
    ensureVertCap(<i32>(vIdx + 1));
    const vOff = <usize>vIdx * 12;
    store<f32>(vertPtr + vOff, <f32>vx);
    store<f32>(vertPtr + vOff + 4, <f32>vy);
    store<f32>(vertPtr + vOff + 8, <f32>vz);
    store<f32>(normPtr + vOff, <f32>vnx);
    store<f32>(normPtr + vOff + 4, <f32>vny);
    store<f32>(normPtr + vOff + 8, <f32>vnz);
    store<u32>(provPtr + (<usize>vIdx << 2), cellProv);
    vertCount++;

    ensureActiveCap(<i32>(activeCount + 1));
    const aOff = <usize>activeCount << 2;
    store<i32>(activeIxPtr + aOff, ix);
    store<i32>(activeIyPtr + aOff, iy);
    store<i32>(activeIzPtr + aOff, iz);
    store<u32>(activeMaskPtr + aOff, mask);
    store<u32>(activeVertPtr + aOff, vIdx);
    activeCount++;

    htInsert(ix, iy, iz, vIdx);
  }

  // Emit dual quads across the 3 minimal interior edges of each active cell
  const ac: i32 = <i32>activeCount;
  for (let i: i32 = 0; i < ac; i++) {
    const aOff = <usize>i << 2;
    const ix = load<i32>(activeIxPtr + aOff);
    const iy = load<i32>(activeIyPtr + aOff);
    const iz = load<i32>(activeIzPtr + aOff);
    const mask = load<u32>(activeMaskPtr + aOff);
    const v0 = load<u32>(activeVertPtr + aOff);
    const c0In = (mask & 1) != 0;

    // X-edge (corner 0 -> corner 1)
    if (c0In != ((mask & 2) != 0) && iy > 0 && iz > 0) {
      const v1 = htLookup(ix, iy - 1, iz);
      const v2 = htLookup(ix, iy - 1, iz - 1);
      const v3 = htLookup(ix, iy, iz - 1);
      if (v1 >= 0 && v2 >= 0 && v3 >= 0) {
        if (c0In) {
          emitTri(v0, <u32>v1, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v3);
        } else {
          emitTri(v0, <u32>v3, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v1);
        }
      }
    }

    // Y-edge (corner 0 -> corner 2)
    if (c0In != ((mask & 4) != 0) && ix > 0 && iz > 0) {
      const v1 = htLookup(ix, iy, iz - 1);
      const v2 = htLookup(ix - 1, iy, iz - 1);
      const v3 = htLookup(ix - 1, iy, iz);
      if (v1 >= 0 && v2 >= 0 && v3 >= 0) {
        if (c0In) {
          emitTri(v0, <u32>v1, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v3);
        } else {
          emitTri(v0, <u32>v3, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v1);
        }
      }
    }

    // Z-edge (corner 0 -> corner 4)
    if (c0In != ((mask & 16) != 0) && ix > 0 && iy > 0) {
      const v1 = htLookup(ix - 1, iy, iz);
      const v2 = htLookup(ix - 1, iy - 1, iz);
      const v3 = htLookup(ix, iy - 1, iz);
      if (v1 >= 0 && v2 >= 0 && v3 >= 0) {
        if (c0In) {
          emitTri(v0, <u32>v1, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v3);
        } else {
          emitTri(v0, <u32>v3, <u32>v2);
          emitTri(v0, <u32>v2, <u32>v1);
        }
      }
    }
  }

  return triCount;
}

export function getDcVerticesPtr(): usize {
  return vertPtr;
}

export function getDcNormalsPtr(): usize {
  return normPtr;
}

export function getDcProvenancePtr(): usize {
  return provPtr;
}

export function getDcIndicesPtr(): usize {
  return idxPtr;
}

export function getDcVertexCount(): u32 {
  return vertCount;
}

export function getDcTriangleCount(): u32 {
  return triCount;
}

export function getDcActiveCellCount(): u32 {
  return activeCount;
}

export function getDcPrunedNodeCount(): u32 {
  return prunedNodeCount;
}
