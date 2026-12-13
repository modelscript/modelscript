// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  OP_ABS,
  OP_ADD,
  OP_CONST,
  OP_COS,
  OP_DIV,
  OP_MAX,
  OP_MIN,
  OP_MUL,
  OP_NEG,
  OP_PARAM,
  OP_SIN,
  OP_SMAX,
  OP_SMIN,
  OP_SQRT,
  OP_SQUARE,
  OP_SUB,
  OP_X,
  OP_Y,
  OP_Z,
  activeProv,
  adj,
  argA,
  argB,
  argC,
  constVal,
  ivMax,
  ivMin,
  MAX_NODES,
  nodeCount,
  opCode,
  paramCount,
  paramGrads,
  params,
  provId,
  setOutGrad,
  setOutIv,
  setOutProv,
  val,
} from "./arena";

const shortMark = new StaticArray<u8>(MAX_NODES);
const shortNodes = new StaticArray<u32>(MAX_NODES);
let shortCount: u32 = 0;

const TWO_PI: f64 = 6.283185307179586;
const HALF_PI: f64 = 1.5707963267948966;

@inline
function clamp01(x: f64): f64 {
  if (x < 0.0) return 0.0;
  if (x > 1.0) return 1.0;
  return x;
}

@inline
function min2(a: f64, b: f64): f64 {
  return a < b ? a : b;
}

@inline
function max2(a: f64, b: f64): f64 {
  return a > b ? a : b;
}

@inline
function min4(a: f64, b: f64, c: f64, d: f64): f64 {
  return min2(min2(a, b), min2(c, d));
}

@inline
function max4(a: f64, b: f64, c: f64, d: f64): f64 {
  return max2(max2(a, b), max2(c, d));
}

/**
 * Forward scalar evaluation of the SDF tape at point (x, y, z).
 * Propagates active provenance IDs and caches intermediate node values in `val[]`.
 */
export function evalForward(rootId: u32, x: f64, y: f64, z: f64): f64 {
  if (rootId >= nodeCount) {
    setOutProv(0);
    return 0.0;
  }

  const root: i32 = <i32>rootId;
  for (let i: i32 = 0; i <= root; i++) {
    const op = unchecked(opCode[i]);
    const a = unchecked(argA[i]);
    const b = unchecked(argB[i]);
    const c = unchecked(argC[i]);
    let v: f64 = 0.0;
    let p: u32 = 0;

    if (op == OP_CONST) {
      v = unchecked(constVal[i]);
    } else if (op == OP_PARAM) {
      v = unchecked(params[a]);
    } else if (op == OP_X) {
      v = x;
    } else if (op == OP_Y) {
      v = y;
    } else if (op == OP_Z) {
      v = z;
    } else if (op == OP_NEG) {
      v = -unchecked(val[a]);
      p = unchecked(activeProv[a]);
    } else if (op == OP_ABS) {
      v = Math.abs(unchecked(val[a]));
      p = unchecked(activeProv[a]);
    } else if (op == OP_SQRT) {
      const va = unchecked(val[a]);
      v = va > 0.0 ? Math.sqrt(va) : 0.0;
      p = unchecked(activeProv[a]);
    } else if (op == OP_SQUARE) {
      const va = unchecked(val[a]);
      v = va * va;
      p = unchecked(activeProv[a]);
    } else if (op == OP_SIN) {
      v = Math.sin(unchecked(val[a]));
      p = unchecked(activeProv[a]);
    } else if (op == OP_COS) {
      v = Math.cos(unchecked(val[a]));
      p = unchecked(activeProv[a]);
    } else if (op == OP_ADD) {
      v = unchecked(val[a]) + unchecked(val[b]);
      const pa = unchecked(activeProv[a]);
      p = pa != 0 ? pa : unchecked(activeProv[b]);
    } else if (op == OP_SUB) {
      v = unchecked(val[a]) - unchecked(val[b]);
      const pa = unchecked(activeProv[a]);
      p = pa != 0 ? pa : unchecked(activeProv[b]);
    } else if (op == OP_MUL) {
      v = unchecked(val[a]) * unchecked(val[b]);
      const pa = unchecked(activeProv[a]);
      p = pa != 0 ? pa : unchecked(activeProv[b]);
    } else if (op == OP_DIV) {
      const vb = unchecked(val[b]);
      v = vb != 0.0 ? unchecked(val[a]) / vb : 0.0;
      const pa = unchecked(activeProv[a]);
      p = pa != 0 ? pa : unchecked(activeProv[b]);
    } else if (op == OP_MIN) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const pa = unchecked(activeProv[a]);
      const pb = unchecked(activeProv[b]);
      if (va <= vb) {
        v = va;
        p = pa != 0 ? pa : pb;
      } else {
        v = vb;
        p = pb != 0 ? pb : pa;
      }
    } else if (op == OP_MAX) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const pa = unchecked(activeProv[a]);
      const pb = unchecked(activeProv[b]);
      if (va >= vb) {
        v = va;
        p = pa != 0 ? pa : pb;
      } else {
        v = vb;
        p = pb != 0 ? pb : pa;
      }
    } else if (op == OP_SMIN) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const vk = unchecked(val[c]);
      const pa = unchecked(activeProv[a]);
      const pb = unchecked(activeProv[b]);
      if (vk <= 1e-12) {
        v = va <= vb ? va : vb;
      } else {
        const h = clamp01(0.5 + (0.5 * (vb - va)) / vk);
        v = vb * (1.0 - h) + va * h - vk * h * (1.0 - h);
      }
      p = va <= vb ? (pa != 0 ? pa : pb) : (pb != 0 ? pb : pa);
    } else if (op == OP_SMAX) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const vk = unchecked(val[c]);
      const pa = unchecked(activeProv[a]);
      const pb = unchecked(activeProv[b]);
      if (vk <= 1e-12) {
        v = va >= vb ? va : vb;
      } else {
        const h = clamp01(0.5 - (0.5 * (vb - va)) / vk);
        v = vb * (1.0 - h) + va * h + vk * h * (1.0 - h);
      }
      p = va >= vb ? (pa != 0 ? pa : pb) : (pb != 0 ? pb : pa);
    }

    const explicitProv = unchecked(provId[i]);
    if (explicitProv != 0) {
      p = explicitProv;
    }

    unchecked((val[i] = v));
    unchecked((activeProv[i] = p));
  }

  setOutProv(unchecked(activeProv[root]));
  return unchecked(val[root]);
}

/**
 * Forward + reverse-mode autodiff evaluation at (x, y, z).
 * Writes spatial gradients to outGradX/Y/Z and parameter gradients to paramGrads[].
 */
export function evalWithGradients(rootId: u32, x: f64, y: f64, z: f64): f64 {
  if (rootId >= nodeCount) {
    setOutGrad(0.0, 0.0, 0.0);
    setOutProv(0);
    return 0.0;
  }

  const dist = evalForward(rootId, x, y, z);
  const root: i32 = <i32>rootId;

  for (let i: i32 = 0; i <= root; i++) {
    unchecked((adj[i] = 0.0));
  }
  const pCount: i32 = <i32>paramCount;
  for (let p: i32 = 0; p < pCount; p++) {
    unchecked((paramGrads[p] = 0.0));
  }

  unchecked((adj[root] = 1.0));
  let gx: f64 = 0.0;
  let gy: f64 = 0.0;
  let gz: f64 = 0.0;

  for (let i: i32 = root; i >= 0; i--) {
    const g = unchecked(adj[i]);
    if (g == 0.0) continue;

    const op = unchecked(opCode[i]);
    const a = unchecked(argA[i]);
    const b = unchecked(argB[i]);
    const c = unchecked(argC[i]);

    if (op == OP_CONST) {
      continue;
    } else if (op == OP_PARAM) {
      unchecked((paramGrads[a] += g));
    } else if (op == OP_X) {
      gx += g;
    } else if (op == OP_Y) {
      gy += g;
    } else if (op == OP_Z) {
      gz += g;
    } else if (op == OP_NEG) {
      unchecked((adj[a] -= g));
    } else if (op == OP_ABS) {
      const va = unchecked(val[a]);
      if (va > 0.0) unchecked((adj[a] += g));
      else if (va < 0.0) unchecked((adj[a] -= g));
    } else if (op == OP_SQRT) {
      const va = unchecked(val[a]);
      if (va > 1e-18) {
        unchecked((adj[a] += g * (0.5 / Math.sqrt(va))));
      }
    } else if (op == OP_SQUARE) {
      unchecked((adj[a] += g * 2.0 * unchecked(val[a])));
    } else if (op == OP_SIN) {
      unchecked((adj[a] += g * Math.cos(unchecked(val[a]))));
    } else if (op == OP_COS) {
      unchecked((adj[a] -= g * Math.sin(unchecked(val[a]))));
    } else if (op == OP_ADD) {
      unchecked((adj[a] += g));
      unchecked((adj[b] += g));
    } else if (op == OP_SUB) {
      unchecked((adj[a] += g));
      unchecked((adj[b] -= g));
    } else if (op == OP_MUL) {
      unchecked((adj[a] += g * unchecked(val[b])));
      unchecked((adj[b] += g * unchecked(val[a])));
    } else if (op == OP_DIV) {
      const vb = unchecked(val[b]);
      if (vb != 0.0) {
        const va = unchecked(val[a]);
        unchecked((adj[a] += g / vb));
        unchecked((adj[b] -= (g * va) / (vb * vb)));
      }
    } else if (op == OP_MIN) {
      if (unchecked(val[a]) <= unchecked(val[b])) {
        unchecked((adj[a] += g));
      } else {
        unchecked((adj[b] += g));
      }
    } else if (op == OP_MAX) {
      if (unchecked(val[a]) >= unchecked(val[b])) {
        unchecked((adj[a] += g));
      } else {
        unchecked((adj[b] += g));
      }
    } else if (op == OP_SMIN) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const vk = unchecked(val[c]);
      if (vk <= 1e-12) {
        if (va <= vb) unchecked((adj[a] += g));
        else unchecked((adj[b] += g));
      } else {
        const h = clamp01(0.5 + (0.5 * (vb - va)) / vk);
        unchecked((adj[a] += g * h));
        unchecked((adj[b] += g * (1.0 - h)));
        unchecked((adj[c] -= g * h * (1.0 - h)));
      }
    } else if (op == OP_SMAX) {
      const va = unchecked(val[a]);
      const vb = unchecked(val[b]);
      const vk = unchecked(val[c]);
      if (vk <= 1e-12) {
        if (va >= vb) unchecked((adj[a] += g));
        else unchecked((adj[b] += g));
      } else {
        const h = clamp01(0.5 - (0.5 * (vb - va)) / vk);
        unchecked((adj[a] += g * h));
        unchecked((adj[b] += g * (1.0 - h)));
        unchecked((adj[c] += g * h * (1.0 - h)));
      }
    }
  }

  setOutGrad(gx, gy, gz);
  return dist;
}

/**
 * Sound interval arithmetic evaluation over AABB [xMin, xMax] x [yMin, yMax] x [zMin, zMax].
 * Stores guaranteed enclosing bounds [ivMin, ivMax] in outIvMin / outIvMax.
 */
export function evalInterval(
  rootId: u32,
  xMin: f64,
  xMax: f64,
  yMin: f64,
  yMax: f64,
  zMin: f64,
  zMax: f64,
): void {
  if (rootId >= nodeCount) {
    setOutIv(0.0, 0.0);
    return;
  }

  const root: i32 = <i32>rootId;
  for (let i: i32 = 0; i <= root; i++) {
    const op = unchecked(opCode[i]);
    const a = unchecked(argA[i]);
    const b = unchecked(argB[i]);
    const c = unchecked(argC[i]);
    let lo: f64 = 0.0;
    let hi: f64 = 0.0;

    if (op == OP_CONST) {
      const cv = unchecked(constVal[i]);
      lo = cv;
      hi = cv;
    } else if (op == OP_PARAM) {
      const pv = unchecked(params[a]);
      lo = pv;
      hi = pv;
    } else if (op == OP_X) {
      lo = xMin;
      hi = xMax;
    } else if (op == OP_Y) {
      lo = yMin;
      hi = yMax;
    } else if (op == OP_Z) {
      lo = zMin;
      hi = zMax;
    } else if (op == OP_NEG) {
      lo = -unchecked(ivMax[a]);
      hi = -unchecked(ivMin[a]);
    } else if (op == OP_ABS) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      if (alo >= 0.0) {
        lo = alo;
        hi = ahi;
      } else if (ahi <= 0.0) {
        lo = -ahi;
        hi = -alo;
      } else {
        lo = 0.0;
        hi = max2(-alo, ahi);
      }
    } else if (op == OP_SQRT) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      lo = alo > 0.0 ? Math.sqrt(alo) : 0.0;
      hi = ahi > 0.0 ? Math.sqrt(ahi) : 0.0;
    } else if (op == OP_SQUARE) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      if (alo >= 0.0) {
        lo = alo * alo;
        hi = ahi * ahi;
      } else if (ahi <= 0.0) {
        lo = ahi * ahi;
        hi = alo * alo;
      } else {
        lo = 0.0;
        hi = max2(alo * alo, ahi * ahi);
      }
    } else if (op == OP_SIN) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      if (!isFinite(alo) || !isFinite(ahi) || ahi - alo >= TWO_PI) {
        lo = -1.0;
        hi = 1.0;
      } else {
        const sa = Math.sin(alo);
        const sb = Math.sin(ahi);
        lo = min2(sa, sb);
        hi = max2(sa, sb);
        const kMax = Math.floor((ahi - HALF_PI) / TWO_PI);
        const tMax = HALF_PI + kMax * TWO_PI;
        if (tMax >= alo - 1e-12) hi = 1.0;
        const kMin = Math.floor((ahi + HALF_PI) / TWO_PI);
        const tMin = -HALF_PI + kMin * TWO_PI;
        if (tMin >= alo - 1e-12) lo = -1.0;
        lo = max2(-1.0, lo - 1e-15);
        hi = min2(1.0, hi + 1e-15);
      }
    } else if (op == OP_COS) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      if (!isFinite(alo) || !isFinite(ahi) || ahi - alo >= TWO_PI) {
        lo = -1.0;
        hi = 1.0;
      } else {
        const ca = Math.cos(alo);
        const cb = Math.cos(ahi);
        lo = min2(ca, cb);
        hi = max2(ca, cb);
        const kMax = Math.floor(ahi / TWO_PI);
        const tMax = kMax * TWO_PI;
        if (tMax >= alo - 1e-12) hi = 1.0;
        const kMin = Math.floor((ahi - Math.PI) / TWO_PI);
        const tMin = Math.PI + kMin * TWO_PI;
        if (tMin >= alo - 1e-12) lo = -1.0;
        lo = max2(-1.0, lo - 1e-15);
        hi = min2(1.0, hi + 1e-15);
      }
    } else if (op == OP_ADD) {
      lo = unchecked(ivMin[a]) + unchecked(ivMin[b]);
      hi = unchecked(ivMax[a]) + unchecked(ivMax[b]);
    } else if (op == OP_SUB) {
      lo = unchecked(ivMin[a]) - unchecked(ivMax[b]);
      hi = unchecked(ivMax[a]) - unchecked(ivMin[b]);
    } else if (op == OP_MUL) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      const blo = unchecked(ivMin[b]);
      const bhi = unchecked(ivMax[b]);
      if (!isFinite(alo) || !isFinite(ahi) || !isFinite(blo) || !isFinite(bhi)) {
        lo = -Infinity;
        hi = Infinity;
      } else {
        const p1 = alo * blo;
        const p2 = alo * bhi;
        const p3 = ahi * blo;
        const p4 = ahi * bhi;
        lo = min4(p1, p2, p3, p4);
        hi = max4(p1, p2, p3, p4);
      }
    } else if (op == OP_DIV) {
      const alo = unchecked(ivMin[a]);
      const ahi = unchecked(ivMax[a]);
      const blo = unchecked(ivMin[b]);
      const bhi = unchecked(ivMax[b]);
      if ((blo <= 0.0 && bhi >= 0.0) || !isFinite(alo) || !isFinite(ahi) || !isFinite(blo) || !isFinite(bhi)) {
        lo = -Infinity;
        hi = Infinity;
      } else {
        const rlo = 1.0 / bhi;
        const rhi = 1.0 / blo;
        const p1 = alo * rlo;
        const p2 = alo * rhi;
        const p3 = ahi * rlo;
        const p4 = ahi * rhi;
        lo = min4(p1, p2, p3, p4);
        hi = max4(p1, p2, p3, p4);
      }
    } else if (op == OP_MIN) {
      lo = min2(unchecked(ivMin[a]), unchecked(ivMin[b]));
      hi = min2(unchecked(ivMax[a]), unchecked(ivMax[b]));
    } else if (op == OP_MAX) {
      lo = max2(unchecked(ivMin[a]), unchecked(ivMin[b]));
      hi = max2(unchecked(ivMax[a]), unchecked(ivMax[b]));
    } else if (op == OP_SMIN) {
      const minLo = min2(unchecked(ivMin[a]), unchecked(ivMin[b]));
      const minHi = min2(unchecked(ivMax[a]), unchecked(ivMax[b]));
      const khi = unchecked(ivMax[c]);
      const slack = khi > 0.0 ? 0.25 * khi : 0.0;
      lo = minLo - slack;
      hi = minHi;
    } else if (op == OP_SMAX) {
      const maxLo = max2(unchecked(ivMin[a]), unchecked(ivMin[b]));
      const maxHi = max2(unchecked(ivMax[a]), unchecked(ivMax[b]));
      const khi = unchecked(ivMax[c]);
      const slack = khi > 0.0 ? 0.25 * khi : 0.0;
      lo = maxLo;
      hi = maxHi + slack;
    }

    unchecked((ivMin[i] = lo));
    unchecked((ivMax[i] = hi));
  }

  setOutIv(unchecked(ivMin[root]), unchecked(ivMax[root]));
}

/**
 * Classifies an AABB cell using sound interval arithmetic:
 *  1 = strictly outside (ivMin > 0)
 * -1 = strictly inside  (ivMax < 0)
 *  0 = ambiguous / may intersect zero-level surface
 */
export function classifyBox(
  rootId: u32,
  xMin: f64,
  xMax: f64,
  yMin: f64,
  yMax: f64,
  zMin: f64,
  zMax: f64,
): i32 {
  if (rootId >= nodeCount) return 0;
  evalInterval(rootId, xMin, xMax, yMin, yMax, zMin, zMax);
  const lo = unchecked(ivMin[rootId]);
  const hi = unchecked(ivMax[rootId]);
  if (lo > 0.0) return 1;
  if (hi < 0.0) return -1;
  return 0;
}

/**
 * Fidget-style interval tape shortening: evaluates interval bounds over the given
 * AABB, marks only reachable active branches across MIN/MAX/SMIN/SMAX nodes,
 * and compacts active node IDs into `shortNodes[0..shortCount-1]`.
 */
export function shortenTapeForBox(
  rootId: u32,
  xMin: f64,
  xMax: f64,
  yMin: f64,
  yMax: f64,
  zMin: f64,
  zMax: f64,
): u32 {
  shortCount = 0;
  if (rootId >= nodeCount) return 0;

  evalInterval(rootId, xMin, xMax, yMin, yMax, zMin, zMax);
  const root: i32 = <i32>rootId;
  for (let i: i32 = 0; i <= root; i++) {
    unchecked((shortMark[i] = 0));
  }
  unchecked((shortMark[root] = 1));

  for (let i: i32 = root; i >= 0; i--) {
    if (unchecked(shortMark[i]) == 0) continue;
    const op = unchecked(opCode[i]);
    const a = unchecked(argA[i]);
    const b = unchecked(argB[i]);
    const c = unchecked(argC[i]);

    if (op >= OP_NEG && op <= OP_COS) {
      unchecked((shortMark[a] = 1));
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV) {
      unchecked((shortMark[a] = 1));
      unchecked((shortMark[b] = 1));
    } else if (op == OP_MIN) {
      if (unchecked(ivMax[a]) < unchecked(ivMin[b])) {
        unchecked((shortMark[a] = 1));
      } else if (unchecked(ivMax[b]) < unchecked(ivMin[a])) {
        unchecked((shortMark[b] = 1));
      } else {
        unchecked((shortMark[a] = 1));
        unchecked((shortMark[b] = 1));
      }
    } else if (op == OP_MAX) {
      if (unchecked(ivMin[a]) > unchecked(ivMax[b])) {
        unchecked((shortMark[a] = 1));
      } else if (unchecked(ivMin[b]) > unchecked(ivMax[a])) {
        unchecked((shortMark[b] = 1));
      } else {
        unchecked((shortMark[a] = 1));
        unchecked((shortMark[b] = 1));
      }
    } else if (op == OP_SMIN) {
      const kHi = unchecked(ivMax[c]);
      const slack = kHi > 0.0 ? kHi : 0.0;
      if (unchecked(ivMax[a]) + slack <= unchecked(ivMin[b])) {
        unchecked((shortMark[a] = 1));
      } else if (unchecked(ivMax[b]) + slack <= unchecked(ivMin[a])) {
        unchecked((shortMark[b] = 1));
      } else {
        unchecked((shortMark[a] = 1));
        unchecked((shortMark[b] = 1));
        unchecked((shortMark[c] = 1));
      }
    } else if (op == OP_SMAX) {
      const kHi = unchecked(ivMax[c]);
      const slack = kHi > 0.0 ? kHi : 0.0;
      if (unchecked(ivMin[a]) >= unchecked(ivMax[b]) + slack) {
        unchecked((shortMark[a] = 1));
      } else if (unchecked(ivMin[b]) >= unchecked(ivMax[a]) + slack) {
        unchecked((shortMark[b] = 1));
      } else {
        unchecked((shortMark[a] = 1));
        unchecked((shortMark[b] = 1));
        unchecked((shortMark[c] = 1));
      }
    }
  }

  let count: u32 = 0;
  for (let i: i32 = 0; i <= root; i++) {
    if (unchecked(shortMark[i]) != 0) {
      unchecked((shortNodes[count] = <u32>i));
      count++;
    }
  }
  shortCount = count;
  return count;
}

export function getShortenedNodeCount(): u32 {
  return shortCount;
}
