// SPDX-License-Identifier: AGPL-3.0-or-later
// Ranked Tensor Descriptor (rank 0..4), Strided/Sparse/Diag/Broadcast Layouts, & Broadcast Ops.
import { stdAlloc } from "../alloc/arena";
import { absF64, cosApprox, expApprox, sinApprox } from "../math/ad/dual-unboxed";

export const LAYOUT_DENSE: i32 = 0;
export const LAYOUT_CSR: i32 = 1;
export const LAYOUT_DIAG: i32 = 2;
export const LAYOUT_BROADCAST: i32 = 3;

export struct Tensor {
  rank: i32;
  s0: i32;
  s1: i32;
  s2: i32;
  s3: i32;
  st0: i32;
  st1: i32;
  st2: i32;
  st3: i32;
  layout: i32;
  dataPtr: usize;
  scalarVal: f64;
}

const OP_BIN_ADD: i32 = 0;
const OP_BIN_SUB: i32 = 1;
const OP_BIN_MUL: i32 = 2;
const OP_BIN_DIV: i32 = 3;

const OP_UN_SIN: i32 = 0;
const OP_UN_COS: i32 = 1;
const OP_UN_EXP: i32 = 2;

function computeDenseNumel(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): i32 {
  if (rank <= 0) return 1;
  if (rank == 1) return s0 if s0 > 0 else 0;
  if (rank == 2) return s0 * s1 if (s0 > 0 && s1 > 0) else 0;
  if (rank == 3) return s0 * s1 * s2 if (s0 > 0 && s1 > 0 && s2 > 0) else 0;
  return s0 * s1 * s2 * s3 if (s0 > 0 && s1 > 0 && s2 > 0 && s3 > 0) else 0;
}

function initDenseStrides(t: Tensor): void {
  if (t.rank <= 0) {
    t.st0 = 0;
    t.st1 = 0;
    t.st2 = 0;
    t.st3 = 0;
  } else if (t.rank == 1) {
    t.st0 = 1;
    t.st1 = 0;
    t.st2 = 0;
    t.st3 = 0;
  } else if (t.rank == 2) {
    t.st0 = t.s1;
    t.st1 = 1;
    t.st2 = 0;
    t.st3 = 0;
  } else if (t.rank == 3) {
    t.st0 = t.s1 * t.s2;
    t.st1 = t.s2;
    t.st2 = 1;
    t.st3 = 0;
  } else {
    t.st0 = t.s1 * t.s2 * t.s3;
    t.st1 = t.s2 * t.s3;
    t.st2 = t.s3;
    t.st3 = 1;
  }
}

export function tensorScalar(v: f64): usize {
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = 0;
  t.s0 = 1;
  t.s1 = 1;
  t.s2 = 1;
  t.s3 = 1;
  t.st0 = 0;
  t.st1 = 0;
  t.st2 = 0;
  t.st3 = 0;
  t.layout = LAYOUT_BROADCAST;
  t.dataPtr = 0;
  t.scalarVal = v;
  return tp;
}

export function tensorIsScalar(tPtr: usize): bool {
  if (tPtr == 0) return false;
  return (tPtr as Tensor).rank == 0;
}

export function tensorScalarVal(tPtr: usize): f64 {
  if (tPtr == 0) return 0.0;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  if (t.dataPtr == 0) return 0.0;
  return (t.dataPtr as ptr<f64>)[0];
}

export function tensorSetScalar(tPtr: usize, v: f64): void {
  if (tPtr == 0) return;
  let t: Tensor = (tPtr as Tensor);
  t.scalarVal = v;
  if (t.rank > 0 && t.dataPtr != 0 && t.layout == LAYOUT_DENSE) {
    (t.dataPtr as ptr<f64>)[0] = v;
  }
}

export function tensorRank(tPtr: usize): i32 {
  return (tPtr as Tensor).rank if tPtr != 0 else 0;
}

export function tensorShape(tPtr: usize, dim: i32): i32 {
  if (tPtr == 0) return 0;
  let t: Tensor = (tPtr as Tensor);
  if (dim == 0) return t.s0;
  if (dim == 1) return t.s1;
  if (dim == 2) return t.s2;
  if (dim == 3) return t.s3;
  return 0;
}

export function tensorStride(tPtr: usize, dim: i32): i32 {
  if (tPtr == 0) return 0;
  let t: Tensor = (tPtr as Tensor);
  if (dim == 0) return t.st0;
  if (dim == 1) return t.st1;
  if (dim == 2) return t.st2;
  if (dim == 3) return t.st3;
  return 0;
}

export function tensorDataPtr(tPtr: usize): ptr<f64> {
  if (tPtr == 0) return 0 as ptr<f64>;
  return (tPtr as Tensor).dataPtr as ptr<f64>;
}

export function tensorZeros(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): usize {
  if (rank <= 0) return tensorScalar(0.0);
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  initDenseStrides(t);
  t.layout = LAYOUT_DENSE;
  let n: i32 = computeDenseNumel(rank, t.s0, t.s1, t.s2, t.s3);
  t.dataPtr = stdAlloc((n if n > 0 else 1) * 8);
  t.scalarVal = 0.0;
  return tp;
}

export function tensor1D(len: i32): usize {
  return tensorZeros(1, len, 1, 1, 1);
}

export function tensor2D(rows: i32, cols: i32): usize {
  return tensorZeros(2, rows, cols, 1, 1);
}

export function tensorFromPtr(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, data: ptr<f64>): usize {
  if (rank <= 0) {
    let v: f64 = data[0] if (data as usize) != 0 else 0.0;
    return tensorScalar(v);
  }
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  initDenseStrides(t);
  t.layout = LAYOUT_DENSE;
  t.dataPtr = data as usize;
  t.scalarVal = 0.0;
  return tp;
}

export function tensorDiag(n: i32, diagData: ptr<f64>): usize {
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = 2;
  t.s0 = n;
  t.s1 = n;
  t.s2 = 1;
  t.s3 = 1;
  t.st0 = 1;
  t.st1 = 0;
  t.st2 = 0;
  t.st3 = 0;
  t.layout = LAYOUT_DIAG;
  t.dataPtr = (diagData as usize) if (diagData as usize) != 0 else stdAlloc((n if n > 0 else 1) * 8);
  t.scalarVal = 0.0;
  return tp;
}

export function tensorBroadcast(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, v: f64): usize {
  if (rank <= 0) return tensorScalar(v);
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  t.st0 = 0;
  t.st1 = 0;
  t.st2 = 0;
  t.st3 = 0;
  t.layout = LAYOUT_BROADCAST;
  t.dataPtr = 0;
  t.scalarVal = v;
  return tp;
}

export function tensorTranspose2D(tPtr: usize): usize {
  if (tPtr == 0) return 0;
  let src: Tensor = (tPtr as Tensor);
  if (src.rank != 2) return tPtr;
  let tp: usize = stdAlloc(sizeof(Tensor));
  let t: Tensor = (tp as Tensor);
  t.rank = 2;
  t.s0 = src.s1;
  t.s1 = src.s0;
  t.s2 = 1;
  t.s3 = 1;
  t.st0 = src.st1;
  t.st1 = src.st0;
  t.st2 = 0;
  t.st3 = 0;
  t.layout = src.layout;
  t.dataPtr = src.dataPtr;
  t.scalarVal = src.scalarVal;
  return tp;
}

export function tensorNumel(tPtr: usize): i32 {
  if (tPtr == 0) return 0;
  let t: Tensor = (tPtr as Tensor);
  return computeDenseNumel(t.rank, t.s0, t.s1, t.s2, t.s3);
}

export function tensorGet1(tPtr: usize, idx: i32): f64 {
  if (tPtr == 0) return 0.0;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  if (t.dataPtr == 0) return 0.0;
  let d: ptr<f64> = t.dataPtr as ptr<f64>;
  if (t.layout == LAYOUT_DIAG) return d[0] if idx == 0 else 0.0;
  return d[idx * t.st0];
}

export function tensorSet1(tPtr: usize, idx: i32, v: f64): void {
  if (tPtr == 0) return;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  if (t.dataPtr == 0 || t.layout == LAYOUT_BROADCAST) return;
  let d: ptr<f64> = t.dataPtr as ptr<f64>;
  d[idx * t.st0] = v;
}

export function tensorGet2(tPtr: usize, r: i32, c: i32): f64 {
  if (tPtr == 0) return 0.0;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  if (t.dataPtr == 0) return 0.0;
  let d: ptr<f64> = t.dataPtr as ptr<f64>;
  if (t.rank == 1) return d[r * t.st0];
  if (t.layout == LAYOUT_DIAG) return d[r] if r == c else 0.0;
  return d[r * t.st0 + c * t.st1];
}

export function tensorSet2(tPtr: usize, r: i32, c: i32, v: f64): void {
  if (tPtr == 0) return;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  if (t.dataPtr == 0 || t.layout == LAYOUT_BROADCAST) return;
  let d: ptr<f64> = t.dataPtr as ptr<f64>;
  if (t.rank == 1) {
    d[r * t.st0] = v;
    return;
  }
  if (t.layout == LAYOUT_DIAG) {
    if (r == c) d[r] = v;
    return;
  }
  d[r * t.st0 + c * t.st1] = v;
}

function getLeftPaddedShape(t: Tensor, padIdx: i32): i32 {
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 1;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.s0;
  if (d == 1) return t.s1;
  if (d == 2) return t.s2;
  return t.s3;
}

function getLeftPaddedStride(t: Tensor, padIdx: i32): i32 {
  if (t.layout == LAYOUT_BROADCAST || t.rank == 0) return 0;
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 0;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.st0;
  if (d == 1) return t.st1;
  if (d == 2) return t.st2;
  return t.st3;
}

function readBroadcastElem(
  t: Tensor,
  d0: i32,
  d1: i32,
  d2: i32,
  d3: i32,
  e0: i32,
  e1: i32,
  e2: i32,
  e3: i32
): f64 {
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  let ptrF: ptr<f64> = t.dataPtr as ptr<f64>;
  if (t.layout == LAYOUT_DIAG) {
    let r: i32 = d2 if t.s0 > 1 else 0;
    let c: i32 = d3 if t.s1 > 1 else 0;
    return ptrF[r] if r == c else 0.0;
  }
  return ptrF[d0 * e0 + d1 * e1 + d2 * e2 + d3 * e3];
}

function applyBinaryOp(op: i32, a: f64, b: f64): f64 {
  if (op == OP_BIN_ADD) return a + b;
  if (op == OP_BIN_SUB) return a - b;
  if (op == OP_BIN_MUL) return a * b;
  return a / b;
}

function applyUnaryOp(op: i32, a: f64): f64 {
  if (op == OP_UN_SIN) return sinApprox(a);
  if (op == OP_UN_COS) return cosApprox(a);
  return expApprox(a);
}

function tensorBinaryBroadcast(aPtr: usize, bPtr: usize, op: i32): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: Tensor = (aPtr as Tensor);
  let b: Tensor = (bPtr as Tensor);
  if (a.rank == 0 && b.rank == 0) {
    return tensorScalar(applyBinaryOp(op, a.scalarVal, b.scalarVal));
  }
  let outRank: i32 = a.rank if a.rank > b.rank else b.rank;

  let os0: i32 = 1;
  let os1: i32 = 1;
  let os2: i32 = 1;
  let os3: i32 = 1;
  let ae0: i32 = 0;
  let ae1: i32 = 0;
  let ae2: i32 = 0;
  let ae3: i32 = 0;
  let be0: i32 = 0;
  let be1: i32 = 0;
  let be2: i32 = 0;
  let be3: i32 = 0;

  for (let d: i32 = 0; d < 4; d += 1) {
    let sa: i32 = getLeftPaddedShape(a, d);
    let sb: i32 = getLeftPaddedShape(b, d);
    let sta: i32 = getLeftPaddedStride(a, d);
    let stb: i32 = getLeftPaddedStride(b, d);
    let so: i32 = sa;
    let ea: i32 = sta;
    let eb: i32 = stb;
    if (sa == sb) {
      so = sa;
    } else if (sa == 1) {
      so = sb;
      ea = 0;
    } else if (sb == 1) {
      so = sa;
      eb = 0;
    } else {
      return 0;
    }
    if (d == 0) { os0 = so; ae0 = ea; be0 = eb; }
    else if (d == 1) { os1 = so; ae1 = ea; be1 = eb; }
    else if (d == 2) { os2 = so; ae2 = ea; be2 = eb; }
    else { os3 = so; ae3 = ea; be3 = eb; }
  }

  let off: i32 = 4 - outRank;
  let r0: i32 = os0 if off <= 0 else (os1 if off == 1 else (os2 if off == 2 else os3));
  let r1: i32 = (os1 if off == 0 else (os2 if off == 1 else os3)) if outRank >= 2 else 1;
  let r2: i32 = (os2 if off == 0 else os3) if outRank >= 3 else 1;
  let r3: i32 = os3 if outRank >= 4 else 1;

  let outPtr: usize = tensorZeros(outRank, r0, r1, r2, r3);
  let outT: Tensor = (outPtr as Tensor);
  let dst: ptr<f64> = outT.dataPtr as ptr<f64>;
  let k: i32 = 0;

  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let va: f64 = readBroadcastElem(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
          let vb: f64 = readBroadcastElem(b, d0, d1, d2, d3, be0, be1, be2, be3);
          dst[k] = applyBinaryOp(op, va, vb);
          k += 1;
        }
      }
    }
  }
  return outPtr;
}

function tensorUnaryMap(aPtr: usize, op: i32): usize {
  if (aPtr == 0) return 0;
  let a: Tensor = (aPtr as Tensor);
  if (a.rank == 0) {
    return tensorScalar(applyUnaryOp(op, a.scalarVal));
  }
  if (a.layout == LAYOUT_BROADCAST) {
    return tensorBroadcast(a.rank, a.s0, a.s1, a.s2, a.s3, applyUnaryOp(op, a.scalarVal));
  }
  let outPtr: usize = tensorZeros(a.rank, a.s0, a.s1, a.s2, a.s3);
  let outT: Tensor = (outPtr as Tensor);
  let dst: ptr<f64> = outT.dataPtr as ptr<f64>;
  let os0: i32 = getLeftPaddedShape(a, 0);
  let os1: i32 = getLeftPaddedShape(a, 1);
  let os2: i32 = getLeftPaddedShape(a, 2);
  let os3: i32 = getLeftPaddedShape(a, 3);
  let ae0: i32 = getLeftPaddedStride(a, 0);
  let ae1: i32 = getLeftPaddedStride(a, 1);
  let ae2: i32 = getLeftPaddedStride(a, 2);
  let ae3: i32 = getLeftPaddedStride(a, 3);

  let k: i32 = 0;
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let va: f64 = readBroadcastElem(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
          dst[k] = applyUnaryOp(op, va);
          k += 1;
        }
      }
    }
  }
  return outPtr;
}

export function tensorAdd(aPtr: usize, bPtr: usize): usize {
  return tensorBinaryBroadcast(aPtr, bPtr, OP_BIN_ADD);
}

export function tensorSub(aPtr: usize, bPtr: usize): usize {
  return tensorBinaryBroadcast(aPtr, bPtr, OP_BIN_SUB);
}

export function tensorMul(aPtr: usize, bPtr: usize): usize {
  return tensorBinaryBroadcast(aPtr, bPtr, OP_BIN_MUL);
}

export function tensorDiv(aPtr: usize, bPtr: usize): usize {
  return tensorBinaryBroadcast(aPtr, bPtr, OP_BIN_DIV);
}

export function tensorSin(aPtr: usize): usize {
  return tensorUnaryMap(aPtr, OP_UN_SIN);
}

export function tensorCos(aPtr: usize): usize {
  return tensorUnaryMap(aPtr, OP_UN_COS);
}

export function tensorExp(aPtr: usize): usize {
  return tensorUnaryMap(aPtr, OP_UN_EXP);
}

export function tensorSum(aPtr: usize): f64 {
  if (aPtr == 0) return 0.0;
  let a: Tensor = (aPtr as Tensor);
  if (a.rank == 0) return a.scalarVal;
  let n: i32 = tensorNumel(aPtr);
  if (a.layout == LAYOUT_BROADCAST) return a.scalarVal * (n as f64);
  if (a.dataPtr == 0) return 0.0;
  let src: ptr<f64> = a.dataPtr as ptr<f64>;
  if (a.layout == LAYOUT_DIAG) {
    let diagLen: i32 = a.s0 if a.s0 < a.s1 else a.s1;
    let s: f64 = 0.0;
    for (let i: i32 = 0; i < diagLen; i += 1) s += src[i];
    return s;
  }
  let os0: i32 = getLeftPaddedShape(a, 0);
  let os1: i32 = getLeftPaddedShape(a, 1);
  let os2: i32 = getLeftPaddedShape(a, 2);
  let os3: i32 = getLeftPaddedShape(a, 3);
  let ae0: i32 = getLeftPaddedStride(a, 0);
  let ae1: i32 = getLeftPaddedStride(a, 1);
  let ae2: i32 = getLeftPaddedStride(a, 2);
  let ae3: i32 = getLeftPaddedStride(a, 3);
  let total: f64 = 0.0;
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          total += src[d0 * ae0 + d1 * ae1 + d2 * ae2 + d3 * ae3];
        }
      }
    }
  }
  return total;
}

export function tensorDot(aPtr: usize, bPtr: usize): f64 {
  if (aPtr == 0 || bPtr == 0) return 0.0;
  let a: Tensor = (aPtr as Tensor);
  let b: Tensor = (bPtr as Tensor);
  if (a.rank == 0 && b.rank == 0) return a.scalarVal * b.scalarVal;
  let n: i32 = tensorNumel(aPtr);
  if (n != tensorNumel(bPtr)) return 0.0;
  if (a.rank == 1 && b.rank == 1 && a.layout == LAYOUT_DENSE && b.layout == LAYOUT_DENSE) {
    let ap: ptr<f64> = a.dataPtr as ptr<f64>;
    let bp: ptr<f64> = b.dataPtr as ptr<f64>;
    let sum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      sum += ap[i * a.st0] * bp[i * b.st0];
    }
    return sum;
  }
  let prodPtr: usize = tensorMul(aPtr, bPtr);
  return tensorSum(prodPtr);
}

export function tensorMatmul(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: Tensor = (aPtr as Tensor);
  let b: Tensor = (bPtr as Tensor);
  if (a.rank == 1 && b.rank == 1) {
    return tensorScalar(tensorDot(aPtr, bPtr));
  }
  if (a.rank == 2 && b.rank == 1) {
    let m: i32 = a.s0;
    let k: i32 = a.s1;
    if (b.s0 != k) return 0;
    let outPtr: usize = tensor1D(m);
    let outD: ptr<f64> = (outPtr as Tensor).dataPtr as ptr<f64>;
    for (let r: i32 = 0; r < m; r += 1) {
      let acc: f64 = 0.0;
      for (let c: i32 = 0; c < k; c += 1) {
        acc += tensorGet2(aPtr, r, c) * tensorGet1(bPtr, c);
      }
      outD[r] = acc;
    }
    return outPtr;
  }
  if (a.rank == 1 && b.rank == 2) {
    let k: i32 = a.s0;
    let n: i32 = b.s1;
    if (b.s0 != k) return 0;
    let outPtr: usize = tensor1D(n);
    let outD: ptr<f64> = (outPtr as Tensor).dataPtr as ptr<f64>;
    for (let c: i32 = 0; c < n; c += 1) {
      let acc: f64 = 0.0;
      for (let r: i32 = 0; r < k; r += 1) {
        acc += tensorGet1(aPtr, r) * tensorGet2(bPtr, r, c);
      }
      outD[c] = acc;
    }
    return outPtr;
  }
  if (a.rank == 2 && b.rank == 2) {
    let m: i32 = a.s0;
    let k: i32 = a.s1;
    let n: i32 = b.s1;
    if (b.s0 != k) return 0;
    let outPtr: usize = tensor2D(m, n);
    let outD: ptr<f64> = (outPtr as Tensor).dataPtr as ptr<f64>;
    if (a.layout == LAYOUT_DENSE && b.layout == LAYOUT_DENSE) {
      let ap: ptr<f64> = a.dataPtr as ptr<f64>;
      let bp: ptr<f64> = b.dataPtr as ptr<f64>;
      for (let r: i32 = 0; r < m; r += 1) {
        let rOff: i32 = r * a.st0;
        let outOff: i32 = r * n;
        for (let c: i32 = 0; c < n; c += 1) {
          let acc: f64 = 0.0;
          for (let j: i32 = 0; j < k; j += 1) {
            acc += ap[rOff + j * a.st1] * bp[j * b.st0 + c * b.st1];
          }
          outD[outOff + c] = acc;
        }
      }
    } else {
      for (let r: i32 = 0; r < m; r += 1) {
        let outOff: i32 = r * n;
        for (let c: i32 = 0; c < n; c += 1) {
          let acc: f64 = 0.0;
          for (let j: i32 = 0; j < k; j += 1) {
            acc += tensorGet2(aPtr, r, j) * tensorGet2(bPtr, j, c);
          }
          outD[outOff + c] = acc;
        }
      }
    }
    return outPtr;
  }
  return 0;
}

// Zero-copy strided 2D slice view: A[r0:r1, c0:c1] (MATLAB / Fortran slicing)
export function tensorSlice2D(tPtr: usize, r0: i32, r1: i32, c0: i32, c1: i32): usize {
  if (tPtr == 0 || r1 <= r0 || c1 <= c0) return 0;
  let t: Tensor = (tPtr as Tensor);
  if (t.rank != 2 || t.layout != LAYOUT_DENSE) return 0;
  if (r0 < 0 || r1 > t.s0 || c0 < 0 || c1 > t.s1) return 0;
  let vp: usize = stdAlloc(sizeof(Tensor));
  let v: Tensor = (vp as Tensor);
  v.rank = 2;
  v.s0 = r1 - r0;
  v.s1 = c1 - c0;
  v.s2 = 1;
  v.s3 = 1;
  v.st0 = t.st0;
  v.st1 = t.st1;
  v.st2 = 0;
  v.st3 = 0;
  v.layout = LAYOUT_DENSE;
  v.dataPtr = t.dataPtr + (((r0 * t.st0 + c0 * t.st1) * 8) as usize);
  v.scalarVal = 0.0;
  return vp;
}

// MATLAB A \ b dense linear solve via partial-pivoted Gaussian elimination
export function tensorBackslash(aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: Tensor = (aPtr as Tensor);
  let b: Tensor = (bPtr as Tensor);
  if (a.rank != 2 || b.rank != 1 || a.s0 != a.s1 || a.s0 != b.s0) return 0;
  let n: i32 = a.s0;
  if (n <= 0) return 0;

  let mat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let rhs: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n; i += 1) {
    rhs[i] = tensorGet1(bPtr, i);
    for (let j: i32 = 0; j < n; j += 1) {
      mat[i * n + j] = tensorGet2(aPtr, i, j);
    }
  }

  for (let k: i32 = 0; k < n; k += 1) {
    let piv: i32 = k;
    let best: f64 = absF64(mat[k * n + k]);
    for (let i: i32 = k + 1; i < n; i += 1) {
      let cand: f64 = absF64(mat[i * n + k]);
      if (cand > best) {
        best = cand;
        piv = i;
      }
    }
    if (best < 1e-15) return 0;
    if (piv != k) {
      for (let j: i32 = k; j < n; j += 1) {
        let tmp: f64 = mat[k * n + j];
        mat[k * n + j] = mat[piv * n + j];
        mat[piv * n + j] = tmp;
      }
      let tb: f64 = rhs[k];
      rhs[k] = rhs[piv];
      rhs[piv] = tb;
    }
    let diag: f64 = mat[k * n + k];
    for (let i: i32 = k + 1; i < n; i += 1) {
      let factor: f64 = mat[i * n + k] / diag;
      for (let j: i32 = k; j < n; j += 1) {
        mat[i * n + j] = mat[i * n + j] - factor * mat[k * n + j];
      }
      rhs[i] = rhs[i] - factor * rhs[k];
    }
  }

  let outPtr: usize = tensor1D(n);
  let outD: ptr<f64> = (outPtr as Tensor).dataPtr as ptr<f64>;
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = rhs[i];
    for (let j: i32 = i + 1; j < n; j += 1) {
      sum -= mat[i * n + j] * outD[j];
    }
    outD[i] = sum / mat[i * n + i];
    i -= 1;
  }
  return outPtr;
}
