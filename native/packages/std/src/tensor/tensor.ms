// SPDX-License-Identifier: AGPL-3.0-or-later
// Strided f64 N-D Tensor (rank 0..4) with NumPy broadcasting, matmul, conv1d/conv2d, and reductions.
import { alloc, scratchMark, scratchReset, scratchAlloc } from "../mem/arena";
import { abs, cos, exp, log, sin, sqrt, tanh } from "../core/math";

export const LAYOUT_DENSE: i32 = 0;
export const LAYOUT_CSR: i32 = 1;
export const LAYOUT_DIAG: i32 = 2;
export const LAYOUT_BROADCAST: i32 = 3;

const OP_BIN_ADD: i32 = 0;
const OP_BIN_SUB: i32 = 1;
const OP_BIN_MUL: i32 = 2;
const OP_BIN_DIV: i32 = 3;

const OP_UN_NEG: i32 = 0;
const OP_UN_SIN: i32 = 1;
const OP_UN_COS: i32 = 2;
const OP_UN_EXP: i32 = 3;
const OP_UN_LOG: i32 = 4;
const OP_UN_SQRT: i32 = 5;
const OP_UN_TANH: i32 = 6;
const OP_UN_RELU: i32 = 7;
const OP_UN_SIGMOID: i32 = 8;

export class Tensor {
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
  data: f64*;
  scalarVal: f64;
}

function tensorDenseNumel(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): i32 {
  if (rank <= 0) return 1;
  if (rank == 1) return s0 if s0 > 0 else 0;
  if (rank == 2) return (s0 * s1) if (s0 > 0 && s1 > 0) else 0;
  if (rank == 3) return (s0 * s1 * s2) if (s0 > 0 && s1 > 0 && s2 > 0) else 0;
  return (s0 * s1 * s2 * s3) if (s0 > 0 && s1 > 0 && s2 > 0 && s3 > 0) else 0;
}

function tensorInitDenseStrides(t: Tensor): void {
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

export function tensorScalar(v: f64): Tensor {
  let t = new Tensor();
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
  unsafe {
    t.data = 0 as f64*;
  }
  t.scalarVal = v;
  return t;
}

export function tensorNull(): Tensor {
  unsafe {
    return 0 as Tensor;
  }
}

export function tensorIsValid(t: Tensor): bool {
  unsafe {
    return (t as usize) != 0;
  }
}

export function tensorIsScalar(t: Tensor): bool {
  if (!tensorIsValid(t)) return false;
  return t.rank == 0;
}

export function tensorScalarVal(t: Tensor): f64 {
  if (!tensorIsValid(t)) return 0.0;
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0;
    return t.data[0];
  }
}

export function tensorSetScalar(t: Tensor, v: f64): void {
  if (!tensorIsValid(t)) return;
  t.scalarVal = v;
  unsafe {
    if (t.rank > 0 && (t.data as usize) != 0 && t.layout == LAYOUT_DENSE) {
      t.data[0] = v;
    }
  }
}

export function tensorRank(t: Tensor): i32 {
  if (!tensorIsValid(t)) return 0;
  return t.rank;
}

export function tensorShape(t: Tensor, dim: i32): i32 {
  if (!tensorIsValid(t)) return 0;
  if (dim == 0) return t.s0;
  if (dim == 1) return t.s1;
  if (dim == 2) return t.s2;
  if (dim == 3) return t.s3;
  return 0;
}

export function tensorStride(t: Tensor, dim: i32): i32 {
  if (!tensorIsValid(t)) return 0;
  if (dim == 0) return t.st0;
  if (dim == 1) return t.st1;
  if (dim == 2) return t.st2;
  if (dim == 3) return t.st3;
  return 0;
}

export function tensorData(t: Tensor): f64* {
  if (!tensorIsValid(t)) {
    unsafe {
      return 0 as f64*;
    }
  }
  return t.data;
}

export function tensorNumel(t: Tensor): i32 {
  if (!tensorIsValid(t)) return 0;
  return tensorDenseNumel(t.rank, t.s0, t.s1, t.s2, t.s3);
}

export function tensorZeros(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): Tensor {
  if (rank <= 0) return tensorScalar(0.0);
  let t = new Tensor();
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  tensorInitDenseStrides(t);
  t.layout = LAYOUT_DENSE;
  let n: i32 = tensorDenseNumel(rank, t.s0, t.s1, t.s2, t.s3);
  let allocN: usize = (n if n > 0 else 1) as usize;
  unsafe {
    t.data = alloc(allocN * 8) as f64*;
  }
  t.scalarVal = 0.0;
  return t;
}

export function tensorFill(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, val: f64): Tensor {
  let t = tensorZeros(rank, s0, s1, s2, s3);
  if (rank <= 0) {
    t.scalarVal = val;
    return t;
  }
  let n: i32 = tensorNumel(t);
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      t.data[i] = val;
    }
  }
  return t;
}

export function tensorOnes(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): Tensor {
  return tensorFill(rank, s0, s1, s2, s3, 1.0);
}

export function tensor1D(len: i32): Tensor {
  return tensorZeros(1, len, 1, 1, 1);
}

export function tensor2D(rows: i32, cols: i32): Tensor {
  return tensorZeros(2, rows, cols, 1, 1);
}

export function tensor3D(d0: i32, d1: i32, d2: i32): Tensor {
  return tensorZeros(3, d0, d1, d2, 1);
}

export function tensor4D(d0: i32, d1: i32, d2: i32, d3: i32): Tensor {
  return tensorZeros(4, d0, d1, d2, d3);
}

export function tensorFromPtr(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, src: f64*): Tensor {
  if (rank <= 0) {
    let v: f64 = 0.0;
    unsafe {
      if ((src as usize) != 0) v = src[0];
    }
    return tensorScalar(v);
  }
  let t = new Tensor();
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  tensorInitDenseStrides(t);
  t.layout = LAYOUT_DENSE;
  t.data = src;
  t.scalarVal = 0.0;
  return t;
}

export function tensorDiag(n: i32, diagData: f64*): Tensor {
  let t = new Tensor();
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
  unsafe {
    if ((diagData as usize) != 0) {
      t.data = diagData;
    } else {
      let allocN: usize = (n if n > 0 else 1) as usize;
      t.data = alloc(allocN * 8) as f64*;
    }
  }
  t.scalarVal = 0.0;
  return t;
}

export function tensorBroadcast(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, v: f64): Tensor {
  if (rank <= 0) return tensorScalar(v);
  let t = new Tensor();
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
  unsafe {
    t.data = 0 as f64*;
  }
  t.scalarVal = v;
  return t;
}

function tensorLeftPaddedShape(t: Tensor, padIdx: i32): i32 {
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 1;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.s0;
  if (d == 1) return t.s1;
  if (d == 2) return t.s2;
  return t.s3;
}

function tensorLeftPaddedStride(t: Tensor, padIdx: i32): i32 {
  if (t.layout == LAYOUT_BROADCAST || t.rank == 0) return 0;
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 0;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.st0;
  if (d == 1) return t.st1;
  if (d == 2) return t.st2;
  return t.st3;
}

function tensorReadBroadcast(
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
  unsafe {
    if (t.layout == LAYOUT_DIAG) {
      let r: i32 = d2 if t.s0 > 1 else 0;
      let c: i32 = d3 if t.s1 > 1 else 0;
      return t.data[r] if r == c else 0.0;
    }
    return t.data[d0 * e0 + d1 * e1 + d2 * e2 + d3 * e3];
  }
}

export function tensorReshape(t: Tensor, rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): Tensor {
  if (!tensorIsValid(t)) return tensorNull();
  let r0: i32 = s0 if s0 > 0 else 1;
  let r1: i32 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  let r2: i32 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  let r3: i32 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  if (tensorDenseNumel(rank, r0, r1, r2, r3) != tensorNumel(t)) return tensorNull();
  let out = new Tensor();
  out.rank = rank;
  out.s0 = r0;
  out.s1 = r1;
  out.s2 = r2;
  out.s3 = r3;
  tensorInitDenseStrides(out);
  out.layout = t.layout;
  out.data = t.data;
  out.scalarVal = t.scalarVal;
  return out;
}

export function tensorTranspose2D(src: Tensor): Tensor {
  if (!tensorIsValid(src)) return tensorNull();
  if (src.rank != 2) return src;
  let t = new Tensor();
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
  t.data = src.data;
  t.scalarVal = src.scalarVal;
  return t;
}

export function tensorTransposeAxes(src: Tensor, a0: i32, a1: i32, a2: i32, a3: i32): Tensor {
  if (!tensorIsValid(src) || src.rank <= 0) return src;
  let t = new Tensor();
  t.rank = src.rank;
  t.layout = src.layout;
  t.data = src.data;
  t.scalarVal = src.scalarVal;
  t.s0 = 1;
  t.s1 = 1;
  t.s2 = 1;
  t.s3 = 1;
  t.st0 = 0;
  t.st1 = 0;
  t.st2 = 0;
  t.st3 = 0;
  for (let d: i32 = 0; d < src.rank; d += 1) {
    let ax: i32 = a0 if d == 0 else (a1 if d == 1 else (a2 if d == 2 else a3));
    if (ax < 0 || ax >= src.rank) return tensorNull();
    let sd: i32 = tensorShape(src, ax);
    let std: i32 = tensorStride(src, ax);
    if (d == 0) {
      t.s0 = sd;
      t.st0 = std;
    } else if (d == 1) {
      t.s1 = sd;
      t.st1 = std;
    } else if (d == 2) {
      t.s2 = sd;
      t.st2 = std;
    } else {
      t.s3 = sd;
      t.st3 = std;
    }
  }
  return t;
}

export function tensorContiguous(a: Tensor): Tensor {
  if (!tensorIsValid(a)) return tensorNull();
  if (a.rank == 0) return tensorScalar(a.scalarVal);
  let out = tensorZeros(a.rank, a.s0, a.s1, a.s2, a.s3);
  let os0: i32 = tensorLeftPaddedShape(a, 0);
  let os1: i32 = tensorLeftPaddedShape(a, 1);
  let os2: i32 = tensorLeftPaddedShape(a, 2);
  let os3: i32 = tensorLeftPaddedShape(a, 3);
  let ae0: i32 = tensorLeftPaddedStride(a, 0);
  let ae1: i32 = tensorLeftPaddedStride(a, 1);
  let ae2: i32 = tensorLeftPaddedStride(a, 2);
  let ae3: i32 = tensorLeftPaddedStride(a, 3);
  let k: i32 = 0;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            out.data[k] = tensorReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
            k += 1;
          }
        }
      }
    }
  }
  return out;
}

export function tensorSlice2D(t: Tensor, r0: i32, r1: i32, c0: i32, c1: i32): Tensor {
  if (!tensorIsValid(t) || r1 <= r0 || c1 <= c0) return tensorNull();
  if (t.rank != 2 || t.layout != LAYOUT_DENSE) return tensorNull();
  if (r0 < 0 || r1 > t.s0 || c0 < 0 || c1 > t.s1) return tensorNull();
  let v = new Tensor();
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
  unsafe {
    let base: usize = t.data as usize;
    let off: usize = ((r0 * t.st0 + c0 * t.st1) as usize) * 8;
    v.data = (base + off) as f64*;
  }
  v.scalarVal = 0.0;
  return v;
}

export function tensorGet1(t: Tensor, idx: i32): f64 {
  if (!tensorIsValid(t)) return 0.0;
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0;
    if (t.layout == LAYOUT_DIAG) return t.data[0] if idx == 0 else 0.0;
    return t.data[idx * t.st0];
  }
}

export function tensorSet1(t: Tensor, idx: i32, v: f64): void {
  if (!tensorIsValid(t)) return;
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  unsafe {
    if ((t.data as usize) == 0 || t.layout == LAYOUT_BROADCAST) return;
    t.data[idx * t.st0] = v;
  }
}

export function tensorGet2(t: Tensor, r: i32, c: i32): f64 {
  if (!tensorIsValid(t)) return 0.0;
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0;
    if (t.rank == 1) return t.data[r * t.st0];
    if (t.layout == LAYOUT_DIAG) return t.data[r] if r == c else 0.0;
    return t.data[r * t.st0 + c * t.st1];
  }
}

export function tensorSet2(t: Tensor, r: i32, c: i32, v: f64): void {
  if (!tensorIsValid(t)) return;
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  unsafe {
    if ((t.data as usize) == 0 || t.layout == LAYOUT_BROADCAST) return;
    if (t.rank == 1) {
      t.data[r * t.st0] = v;
      return;
    }
    if (t.layout == LAYOUT_DIAG) {
      if (r == c) t.data[r] = v;
      return;
    }
    t.data[r * t.st0 + c * t.st1] = v;
  }
}

export function tensorGet3(t: Tensor, i0: i32, i1: i32, i2: i32): f64 {
  if (!tensorIsValid(t)) return 0.0;
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0;
    return t.data[i0 * t.st0 + i1 * t.st1 + i2 * t.st2];
  }
}

export function tensorSet3(t: Tensor, i0: i32, i1: i32, i2: i32, v: f64): void {
  if (!tensorIsValid(t) || t.rank == 0 || t.layout == LAYOUT_BROADCAST) return;
  unsafe {
    if ((t.data as usize) == 0) return;
    t.data[i0 * t.st0 + i1 * t.st1 + i2 * t.st2] = v;
  }
}

export function tensorGet4(t: Tensor, i0: i32, i1: i32, i2: i32, i3: i32): f64 {
  if (!tensorIsValid(t)) return 0.0;
  if (t.rank == 0 || t.layout == LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0;
    return t.data[i0 * t.st0 + i1 * t.st1 + i2 * t.st2 + i3 * t.st3];
  }
}

export function tensorSet4(t: Tensor, i0: i32, i1: i32, i2: i32, i3: i32, v: f64): void {
  if (!tensorIsValid(t) || t.rank == 0 || t.layout == LAYOUT_BROADCAST) return;
  unsafe {
    if ((t.data as usize) == 0) return;
    t.data[i0 * t.st0 + i1 * t.st1 + i2 * t.st2 + i3 * t.st3] = v;
  }
}

function tensorApplyBin(op: i32, a: f64, b: f64): f64 {
  if (op == OP_BIN_ADD) return a + b;
  if (op == OP_BIN_SUB) return a - b;
  if (op == OP_BIN_MUL) return a * b;
  return a / b;
}

function tensorApplyUn(op: i32, a: f64): f64 {
  if (op == OP_UN_NEG) return -a;
  if (op == OP_UN_SIN) return sin(a);
  if (op == OP_UN_COS) return cos(a);
  if (op == OP_UN_EXP) return exp(a);
  if (op == OP_UN_LOG) return log(a);
  if (op == OP_UN_SQRT) return sqrt(a);
  if (op == OP_UN_TANH) return tanh(a);
  if (op == OP_UN_RELU) return a if a > 0.0 else 0.0;
  return 1.0 / (1.0 + exp(-a));
}

function tensorBinaryBroadcast(a: Tensor, b: Tensor, op: i32): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank == 0 && b.rank == 0) {
    return tensorScalar(tensorApplyBin(op, a.scalarVal, b.scalarVal));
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
    let sa: i32 = tensorLeftPaddedShape(a, d);
    let sb: i32 = tensorLeftPaddedShape(b, d);
    let sta: i32 = tensorLeftPaddedStride(a, d);
    let stb: i32 = tensorLeftPaddedStride(b, d);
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
      return tensorNull();
    }
    if (d == 0) {
      os0 = so;
      ae0 = ea;
      be0 = eb;
    } else if (d == 1) {
      os1 = so;
      ae1 = ea;
      be1 = eb;
    } else if (d == 2) {
      os2 = so;
      ae2 = ea;
      be2 = eb;
    } else {
      os3 = so;
      ae3 = ea;
      be3 = eb;
    }
  }

  let off: i32 = 4 - outRank;
  let r0: i32 = os0 if off <= 0 else (os1 if off == 1 else (os2 if off == 2 else os3));
  let r1: i32 = (os1 if off == 0 else (os2 if off == 1 else os3)) if outRank >= 2 else 1;
  let r2: i32 = (os2 if off == 0 else os3) if outRank >= 3 else 1;
  let r3: i32 = os3 if outRank >= 4 else 1;

  let out = tensorZeros(outRank, r0, r1, r2, r3);
  let k: i32 = 0;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            let va: f64 = tensorReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
            let vb: f64 = tensorReadBroadcast(b, d0, d1, d2, d3, be0, be1, be2, be3);
            out.data[k] = tensorApplyBin(op, va, vb);
            k += 1;
          }
        }
      }
    }
  }
  return out;
}

function tensorUnaryMap(a: Tensor, op: i32): Tensor {
  if (!tensorIsValid(a)) return tensorNull();
  if (a.rank == 0) return tensorScalar(tensorApplyUn(op, a.scalarVal));
  if (a.layout == LAYOUT_BROADCAST) {
    return tensorBroadcast(a.rank, a.s0, a.s1, a.s2, a.s3, tensorApplyUn(op, a.scalarVal));
  }
  let out = tensorZeros(a.rank, a.s0, a.s1, a.s2, a.s3);
  let os0: i32 = tensorLeftPaddedShape(a, 0);
  let os1: i32 = tensorLeftPaddedShape(a, 1);
  let os2: i32 = tensorLeftPaddedShape(a, 2);
  let os3: i32 = tensorLeftPaddedShape(a, 3);
  let ae0: i32 = tensorLeftPaddedStride(a, 0);
  let ae1: i32 = tensorLeftPaddedStride(a, 1);
  let ae2: i32 = tensorLeftPaddedStride(a, 2);
  let ae3: i32 = tensorLeftPaddedStride(a, 3);
  let k: i32 = 0;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            let va: f64 = tensorReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
            out.data[k] = tensorApplyUn(op, va);
            k += 1;
          }
        }
      }
    }
  }
  return out;
}

export function tensorAdd(a: Tensor, b: Tensor): Tensor {
  return tensorBinaryBroadcast(a, b, OP_BIN_ADD);
}

export function tensorSub(a: Tensor, b: Tensor): Tensor {
  return tensorBinaryBroadcast(a, b, OP_BIN_SUB);
}

export function tensorMul(a: Tensor, b: Tensor): Tensor {
  return tensorBinaryBroadcast(a, b, OP_BIN_MUL);
}

export function tensorDiv(a: Tensor, b: Tensor): Tensor {
  return tensorBinaryBroadcast(a, b, OP_BIN_DIV);
}

export function tensorNeg(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_NEG);
}

export function tensorSin(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_SIN);
}

export function tensorCos(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_COS);
}

export function tensorExp(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_EXP);
}

export function tensorLog(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_LOG);
}

export function tensorSqrt(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_SQRT);
}

export function tensorTanh(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_TANH);
}

export function tensorRelu(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_RELU);
}

export function tensorSigmoid(a: Tensor): Tensor {
  return tensorUnaryMap(a, OP_UN_SIGMOID);
}

export function tensorSum(a: Tensor): f64 {
  if (!tensorIsValid(a)) return 0.0;
  if (a.rank == 0) return a.scalarVal;
  let n: i32 = tensorNumel(a);
  if (a.layout == LAYOUT_BROADCAST) return a.scalarVal * (n as f64);
  unsafe {
    if ((a.data as usize) == 0) return 0.0;
    if (a.layout == LAYOUT_DIAG) {
      let diagLen: i32 = a.s0 if a.s0 < a.s1 else a.s1;
      let s: f64 = 0.0;
      for (let i: i32 = 0; i < diagLen; i += 1) s += a.data[i];
      return s;
    }
    let os0: i32 = tensorLeftPaddedShape(a, 0);
    let os1: i32 = tensorLeftPaddedShape(a, 1);
    let os2: i32 = tensorLeftPaddedShape(a, 2);
    let os3: i32 = tensorLeftPaddedShape(a, 3);
    let ae0: i32 = tensorLeftPaddedStride(a, 0);
    let ae1: i32 = tensorLeftPaddedStride(a, 1);
    let ae2: i32 = tensorLeftPaddedStride(a, 2);
    let ae3: i32 = tensorLeftPaddedStride(a, 3);
    let total: f64 = 0.0;
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            total += a.data[d0 * ae0 + d1 * ae1 + d2 * ae2 + d3 * ae3];
          }
        }
      }
    }
    return total;
  }
}

export function tensorMean(a: Tensor): f64 {
  let n: i32 = tensorNumel(a);
  if (n <= 0) return 0.0;
  return tensorSum(a) / (n as f64);
}

export function tensorMax(a: Tensor): f64 {
  if (!tensorIsValid(a)) return 0.0;
  if (a.rank == 0 || a.layout == LAYOUT_BROADCAST) return a.scalarVal;
  let os0: i32 = tensorLeftPaddedShape(a, 0);
  let os1: i32 = tensorLeftPaddedShape(a, 1);
  let os2: i32 = tensorLeftPaddedShape(a, 2);
  let os3: i32 = tensorLeftPaddedShape(a, 3);
  let ae0: i32 = tensorLeftPaddedStride(a, 0);
  let ae1: i32 = tensorLeftPaddedStride(a, 1);
  let ae2: i32 = tensorLeftPaddedStride(a, 2);
  let ae3: i32 = tensorLeftPaddedStride(a, 3);
  let first: bool = true;
  let best: f64 = 0.0;
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let v: f64 = tensorReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
          if (first || v > best) {
            best = v;
            first = false;
          }
        }
      }
    }
  }
  return best;
}

export function tensorMin(a: Tensor): f64 {
  if (!tensorIsValid(a)) return 0.0;
  if (a.rank == 0 || a.layout == LAYOUT_BROADCAST) return a.scalarVal;
  let os0: i32 = tensorLeftPaddedShape(a, 0);
  let os1: i32 = tensorLeftPaddedShape(a, 1);
  let os2: i32 = tensorLeftPaddedShape(a, 2);
  let os3: i32 = tensorLeftPaddedShape(a, 3);
  let ae0: i32 = tensorLeftPaddedStride(a, 0);
  let ae1: i32 = tensorLeftPaddedStride(a, 1);
  let ae2: i32 = tensorLeftPaddedStride(a, 2);
  let ae3: i32 = tensorLeftPaddedStride(a, 3);
  let first: bool = true;
  let best: f64 = 0.0;
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let v: f64 = tensorReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
          if (first || v < best) {
            best = v;
            first = false;
          }
        }
      }
    }
  }
  return best;
}

// Sum reduction along a single axis for rank 1..2 tensors.
export function tensorSumAxis(a: Tensor, axis: i32): Tensor {
  if (!tensorIsValid(a)) return tensorNull();
  if (a.rank <= 1) return tensorScalar(tensorSum(a));
  if (a.rank == 2) {
    if (axis == 0) {
      let out = tensor1D(a.s1);
      unsafe {
        for (let c: i32 = 0; c < a.s1; c += 1) {
          let acc: f64 = 0.0;
          for (let r: i32 = 0; r < a.s0; r += 1) acc += tensorGet2(a, r, c);
          out.data[c] = acc;
        }
      }
      return out;
    }
    if (axis == 1) {
      let out = tensor1D(a.s0);
      unsafe {
        for (let r: i32 = 0; r < a.s0; r += 1) {
          let acc: f64 = 0.0;
          for (let c: i32 = 0; c < a.s1; c += 1) acc += tensorGet2(a, r, c);
          out.data[r] = acc;
        }
      }
      return out;
    }
  }
  return tensorNull();
}

export function tensorDot(a: Tensor, b: Tensor): f64 {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return 0.0;
  if (a.rank == 0 && b.rank == 0) return a.scalarVal * b.scalarVal;
  let n: i32 = tensorNumel(a);
  if (n != tensorNumel(b)) return 0.0;
  if (a.rank == 1 && b.rank == 1 && a.layout == LAYOUT_DENSE && b.layout == LAYOUT_DENSE) {
    let sum: f64 = 0.0;
    unsafe {
      for (let i: i32 = 0; i < n; i += 1) {
        sum += a.data[i * a.st0] * b.data[i * b.st0];
      }
    }
    return sum;
  }
  let prod = tensorMul(a, b);
  return tensorSum(prod);
}

export function tensorMatmul(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank == 1 && b.rank == 1) {
    return tensorScalar(tensorDot(a, b));
  }
  if (a.rank == 2 && b.rank == 1) {
    let m: i32 = a.s0;
    let k: i32 = a.s1;
    if (b.s0 != k) return tensorNull();
    let out = tensor1D(m);
    unsafe {
      for (let r: i32 = 0; r < m; r += 1) {
        let acc: f64 = 0.0;
        for (let c: i32 = 0; c < k; c += 1) {
          acc += tensorGet2(a, r, c) * tensorGet1(b, c);
        }
        out.data[r] = acc;
      }
    }
    return out;
  }
  if (a.rank == 1 && b.rank == 2) {
    let k: i32 = a.s0;
    let n: i32 = b.s1;
    if (b.s0 != k) return tensorNull();
    let out = tensor1D(n);
    unsafe {
      for (let c: i32 = 0; c < n; c += 1) {
        let acc: f64 = 0.0;
        for (let r: i32 = 0; r < k; r += 1) {
          acc += tensorGet1(a, r) * tensorGet2(b, r, c);
        }
        out.data[c] = acc;
      }
    }
    return out;
  }
  if (a.rank == 2 && b.rank == 2) {
    let m: i32 = a.s0;
    let k: i32 = a.s1;
    let n: i32 = b.s1;
    if (b.s0 != k) return tensorNull();
    let out = tensor2D(m, n);
    unsafe {
      if (a.layout == LAYOUT_DENSE && b.layout == LAYOUT_DENSE) {
        for (let r: i32 = 0; r < m; r += 1) {
          let rOff: i32 = r * a.st0;
          let outOff: i32 = r * n;
          for (let c: i32 = 0; c < n; c += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += a.data[rOff + j * a.st1] * b.data[j * b.st0 + c * b.st1];
            }
            out.data[outOff + c] = acc;
          }
        }
      } else {
        for (let r: i32 = 0; r < m; r += 1) {
          let outOff: i32 = r * n;
          for (let c: i32 = 0; c < n; c += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += tensorGet2(a, r, j) * tensorGet2(b, j, c);
            }
            out.data[outOff + c] = acc;
          }
        }
      }
    }
    return out;
  }
  // Batched 3D matmul: (B, M, K) @ (B, K, N) -> (B, M, N)
  if (a.rank == 3 && b.rank == 3) {
    let batches: i32 = a.s0;
    let m: i32 = a.s1;
    let k: i32 = a.s2;
    let n: i32 = b.s2;
    if (b.s0 != batches || b.s1 != k) return tensorNull();
    let out = tensor3D(batches, m, n);
    unsafe {
      for (let bi: i32 = 0; bi < batches; bi += 1) {
        for (let r: i32 = 0; r < m; r += 1) {
          for (let c: i32 = 0; c < n; c += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += tensorGet3(a, bi, r, j) * tensorGet3(b, bi, j, c);
            }
            out.data[(bi * m + r) * n + c] = acc;
          }
        }
      }
    }
    return out;
  }
  return tensorNull();
}

// 1D cross-correlation / convolution with configurable stride and zero-padding.
export function tensorConv1D(x: Tensor, kernel: Tensor, stride: i32, pad: i32): Tensor {
  if (!tensorIsValid(x) || !tensorIsValid(kernel)) return tensorNull();
  if (x.rank != 1 || kernel.rank != 1 || stride <= 0 || pad < 0) return tensorNull();
  let inLen: i32 = x.s0;
  let kLen: i32 = kernel.s0;
  let outLen: i32 = (inLen + 2 * pad - kLen) / stride + 1;
  if (outLen <= 0) return tensorNull();
  let out = tensor1D(outLen);
  unsafe {
    for (let o: i32 = 0; o < outLen; o += 1) {
      let acc: f64 = 0.0;
      for (let ki: i32 = 0; ki < kLen; ki += 1) {
        let xi: i32 = o * stride + ki - pad;
        if (xi >= 0 && xi < inLen) {
          acc += tensorGet1(x, xi) * tensorGet1(kernel, ki);
        }
      }
      out.data[o] = acc;
    }
  }
  return out;
}

// 2D cross-correlation / convolution with configurable stride and zero-padding.
export function tensorConv2D(
  x: Tensor,
  kernel: Tensor,
  strideH: i32,
  strideW: i32,
  padH: i32,
  padW: i32
): Tensor {
  if (!tensorIsValid(x) || !tensorIsValid(kernel)) return tensorNull();
  if (x.rank != 2 || kernel.rank != 2 || strideH <= 0 || strideW <= 0 || padH < 0 || padW < 0) {
    return tensorNull();
  }
  let inH: i32 = x.s0;
  let inW: i32 = x.s1;
  let kH: i32 = kernel.s0;
  let kW: i32 = kernel.s1;
  let outH: i32 = (inH + 2 * padH - kH) / strideH + 1;
  let outW: i32 = (inW + 2 * padW - kW) / strideW + 1;
  if (outH <= 0 || outW <= 0) return tensorNull();
  let out = tensor2D(outH, outW);
  unsafe {
    for (let oh: i32 = 0; oh < outH; oh += 1) {
      for (let ow: i32 = 0; ow < outW; ow += 1) {
        let acc: f64 = 0.0;
        for (let kh: i32 = 0; kh < kH; kh += 1) {
          let ih: i32 = oh * strideH + kh - padH;
          if (ih < 0 || ih >= inH) continue;
          for (let kw: i32 = 0; kw < kW; kw += 1) {
            let iw: i32 = ow * strideW + kw - padW;
            if (iw >= 0 && iw < inW) {
              acc += tensorGet2(x, ih, iw) * tensorGet2(kernel, kh, kw);
            }
          }
        }
        out.data[oh * outW + ow] = acc;
      }
    }
  }
  return out;
}

// Dense linear solve A \ b via partial-pivoted Gaussian elimination.
@alloc(ManualScratch)
export function tensorBackslash(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank != 2 || b.rank != 1 || a.s0 != a.s1 || a.s0 != b.s0) return tensorNull();
  let n: i32 = a.s0;
  if (n <= 0) return tensorNull();

  let savedPos: usize = scratchMark();
  let nUsize: usize = n as usize;
  let mat: f64* = 0 as f64*;
  let rhs: f64* = 0 as f64*;
  unsafe {
    mat = scratchAlloc(nUsize * nUsize * 8) as f64*;
    rhs = scratchAlloc(nUsize * 8) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      rhs[i] = tensorGet1(b, i);
      for (let j: i32 = 0; j < n; j += 1) {
        mat[i * n + j] = tensorGet2(a, i, j);
      }
    }

    for (let k: i32 = 0; k < n; k += 1) {
      let piv: i32 = k;
      let best: f64 = abs(mat[k * n + k]);
      for (let i: i32 = k + 1; i < n; i += 1) {
        let cand: f64 = abs(mat[i * n + k]);
        if (cand > best) {
          best = cand;
          piv = i;
        }
      }
      if (best < 1e-15) {
        scratchReset(savedPos);
        return tensorNull();
      }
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
  }

  let out = tensor1D(n);
  unsafe {
    let i: i32 = n - 1;
    while (i >= 0) {
      let sum: f64 = rhs[i];
      for (let j: i32 = i + 1; j < n; j += 1) {
        sum -= mat[i * n + j] * out.data[j];
      }
      out.data[i] = sum / mat[i * n + i];
      i -= 1;
    }
  }
  scratchReset(savedPos);
  return out;
}
