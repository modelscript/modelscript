// SPDX-License-Identifier: AGPL-3.0-or-later
// Strided f32 N-D Tensor (rank 0..4) with NumPy broadcasting, matmul, conv1d/conv2d, and reductions.
import { alloc } from "../mem/arena";
import { exp, sqrt, sqrtF32, tanh } from "../core/math";

export const DTYPE_F32: i32 = 0;
export const DTYPE_F64: i32 = 1;
export const DTYPE_I32: i32 = 2;
export const DTYPE_Q8_0: i32 = 3;
export const DTYPE_Q4_0: i32 = 4;

const F32_LAYOUT_DENSE: i32 = 0;
const F32_LAYOUT_BROADCAST: i32 = 3;

const F32_BIN_ADD: i32 = 0;
const F32_BIN_SUB: i32 = 1;
const F32_BIN_MUL: i32 = 2;
const F32_BIN_DIV: i32 = 3;

const F32_UN_NEG: i32 = 0;
const F32_UN_RELU: i32 = 1;
const F32_UN_SIGMOID: i32 = 2;
const F32_UN_TANH: i32 = 3;
const F32_UN_EXP: i32 = 4;
const F32_UN_SQRT: i32 = 5;

export class TensorF32 {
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
  data: f32*;
  scalarVal: f32;
}

function tf32DenseNumel(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): i32 {
  if (rank <= 0) return 1;
  if (rank == 1) return s0 if s0 > 0 else 0;
  if (rank == 2) return (s0 * s1) if (s0 > 0 && s1 > 0) else 0;
  if (rank == 3) return (s0 * s1 * s2) if (s0 > 0 && s1 > 0 && s2 > 0) else 0;
  return (s0 * s1 * s2 * s3) if (s0 > 0 && s1 > 0 && s2 > 0 && s3 > 0) else 0;
}

function tf32InitStrides(t: TensorF32): void {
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

export function tf32Null(): TensorF32 {
  unsafe {
    return 0 as TensorF32;
  }
}

export function tf32IsValid(t: TensorF32): bool {
  unsafe {
    return (t as usize) != 0;
  }
}

export function tf32Numel(t: TensorF32): i32 {
  if (!tf32IsValid(t)) return 0;
  return tf32DenseNumel(t.rank, t.s0, t.s1, t.s2, t.s3);
}

export function tf32Shape(t: TensorF32, dim: i32): i32 {
  if (!tf32IsValid(t)) return 0;
  if (dim == 0) return t.s0;
  if (dim == 1) return t.s1;
  if (dim == 2) return t.s2;
  if (dim == 3) return t.s3;
  return 0;
}

export function tf32Stride(t: TensorF32, dim: i32): i32 {
  if (!tf32IsValid(t)) return 0;
  if (dim == 0) return t.st0;
  if (dim == 1) return t.st1;
  if (dim == 2) return t.st2;
  if (dim == 3) return t.st3;
  return 0;
}

export function tf32Scalar(v: f32): TensorF32 {
  let t = new TensorF32();
  t.rank = 0;
  t.s0 = 1;
  t.s1 = 1;
  t.s2 = 1;
  t.s3 = 1;
  t.st0 = 0;
  t.st1 = 0;
  t.st2 = 0;
  t.st3 = 0;
  t.layout = F32_LAYOUT_BROADCAST;
  unsafe {
    t.data = 0 as f32*;
  }
  t.scalarVal = v;
  return t;
}

export function tf32Zeros(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): TensorF32 {
  if (rank <= 0) return tf32Scalar(0.0f32);
  let t = new TensorF32();
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  tf32InitStrides(t);
  t.layout = F32_LAYOUT_DENSE;
  let n: i32 = tf32DenseNumel(rank, t.s0, t.s1, t.s2, t.s3);
  let allocN: usize = (n if n > 0 else 1) as usize;
  unsafe {
    t.data = alloc(allocN * 4) as f32*;
  }
  t.scalarVal = 0.0f32;
  return t;
}

export function tf32Fill(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, v: f32): TensorF32 {
  let t = tf32Zeros(rank, s0, s1, s2, s3);
  if (rank <= 0) {
    t.scalarVal = v;
    return t;
  }
  let n: i32 = tf32Numel(t);
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) t.data[i] = v;
  }
  return t;
}

export function tf321D(len: i32): TensorF32 {
  return tf32Zeros(1, len, 1, 1, 1);
}

export function tf322D(rows: i32, cols: i32): TensorF32 {
  return tf32Zeros(2, rows, cols, 1, 1);
}

export function tf323D(d0: i32, d1: i32, d2: i32): TensorF32 {
  return tf32Zeros(3, d0, d1, d2, 1);
}

export function tf32FromPtr(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, src: f32*): TensorF32 {
  let t = tf32Zeros(rank, s0, s1, s2, s3);
  if (rank <= 0) {
    unsafe {
      if ((src as usize) != 0) t.scalarVal = src[0];
    }
    return t;
  }
  let n: i32 = tf32Numel(t);
  unsafe {
    if ((src as usize) != 0) {
      for (let i: i32 = 0; i < n; i += 1) t.data[i] = src[i];
    }
  }
  return t;
}

export function tf32WrapPtr(rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, src: f32*): TensorF32 {
  if (rank <= 0) return tf32FromPtr(rank, s0, s1, s2, s3, src);
  let t = new TensorF32();
  t.rank = rank;
  t.s0 = s0 if s0 > 0 else 1;
  t.s1 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  t.s2 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  t.s3 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  tf32InitStrides(t);
  t.layout = F32_LAYOUT_DENSE;
  t.data = src;
  t.scalarVal = 0.0f32;
  return t;
}

export function tf32Reshape(src: TensorF32, rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): TensorF32 {
  if (!tf32IsValid(src)) return tf32Null();
  let r0: i32 = s0 if s0 > 0 else 1;
  let r1: i32 = (s1 if s1 > 0 else 1) if rank >= 2 else 1;
  let r2: i32 = (s2 if s2 > 0 else 1) if rank >= 3 else 1;
  let r3: i32 = (s3 if s3 > 0 else 1) if rank >= 4 else 1;
  if (tf32DenseNumel(rank, r0, r1, r2, r3) != tf32Numel(src)) return tf32Null();
  let t = new TensorF32();
  t.rank = rank;
  t.s0 = r0;
  t.s1 = r1;
  t.s2 = r2;
  t.s3 = r3;
  tf32InitStrides(t);
  t.layout = src.layout;
  t.data = src.data;
  t.scalarVal = src.scalarVal;
  return t;
}

export function tf32Transpose2D(src: TensorF32): TensorF32 {
  if (!tf32IsValid(src) || src.rank != 2) return tf32Null();
  let t = new TensorF32();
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

export function tf32Slice2D(t: TensorF32, r0: i32, r1: i32, c0: i32, c1: i32): TensorF32 {
  if (!tf32IsValid(t) || r1 <= r0 || c1 <= c0) return tf32Null();
  if (t.rank != 2 || r0 < 0 || r1 > t.s0 || c0 < 0 || c1 > t.s1) return tf32Null();
  let v = new TensorF32();
  v.rank = 2;
  v.s0 = r1 - r0;
  v.s1 = c1 - c0;
  v.s2 = 1;
  v.s3 = 1;
  v.st0 = t.st0;
  v.st1 = t.st1;
  v.st2 = 0;
  v.st3 = 0;
  v.layout = F32_LAYOUT_DENSE;
  unsafe {
    let base: usize = t.data as usize;
    let off: usize = ((r0 * t.st0 + c0 * t.st1) as usize) * 4;
    v.data = (base + off) as f32*;
  }
  v.scalarVal = 0.0f32;
  return v;
}

export function tf32Get1(t: TensorF32, idx: i32): f32 {
  if (!tf32IsValid(t)) return 0.0f32;
  if (t.rank == 0 || t.layout == F32_LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0f32;
    return t.data[idx * t.st0];
  }
}

export function tf32Set1(t: TensorF32, idx: i32, v: f32): void {
  if (!tf32IsValid(t)) return;
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  unsafe {
    if ((t.data as usize) == 0) return;
    t.data[idx * t.st0] = v;
  }
}

export function tf32Get2(t: TensorF32, r: i32, c: i32): f32 {
  if (!tf32IsValid(t)) return 0.0f32;
  if (t.rank == 0 || t.layout == F32_LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    if ((t.data as usize) == 0) return 0.0f32;
    if (t.rank == 1) return t.data[r * t.st0];
    return t.data[r * t.st0 + c * t.st1];
  }
}

export function tf32Set2(t: TensorF32, r: i32, c: i32, v: f32): void {
  if (!tf32IsValid(t)) return;
  if (t.rank == 0) {
    t.scalarVal = v;
    return;
  }
  unsafe {
    if ((t.data as usize) == 0) return;
    if (t.rank == 1) {
      t.data[r * t.st0] = v;
      return;
    }
    t.data[r * t.st0 + c * t.st1] = v;
  }
}

function tf32LeftPaddedShape(t: TensorF32, padIdx: i32): i32 {
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 1;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.s0;
  if (d == 1) return t.s1;
  if (d == 2) return t.s2;
  return t.s3;
}

function tf32LeftPaddedStride(t: TensorF32, padIdx: i32): i32 {
  if (t.layout == F32_LAYOUT_BROADCAST || t.rank == 0) return 0;
  let offset: i32 = 4 - t.rank;
  if (padIdx < offset) return 0;
  let d: i32 = padIdx - offset;
  if (d == 0) return t.st0;
  if (d == 1) return t.st1;
  if (d == 2) return t.st2;
  return t.st3;
}

function tf32ReadBroadcast(
  t: TensorF32,
  d0: i32,
  d1: i32,
  d2: i32,
  d3: i32,
  e0: i32,
  e1: i32,
  e2: i32,
  e3: i32
): f32 {
  if (t.rank == 0 || t.layout == F32_LAYOUT_BROADCAST) return t.scalarVal;
  unsafe {
    return t.data[d0 * e0 + d1 * e1 + d2 * e2 + d3 * e3];
  }
}

function tf32ApplyBin(op: i32, a: f32, b: f32): f32 {
  if (op == F32_BIN_ADD) return a + b;
  if (op == F32_BIN_SUB) return a - b;
  if (op == F32_BIN_MUL) return a * b;
  return a / b;
}

function tf32ApplyUn(op: i32, a: f32): f32 {
  if (op == F32_UN_NEG) return -a;
  if (op == F32_UN_RELU) return a if a > 0.0f32 else 0.0f32;
  if (op == F32_UN_SQRT) return sqrtF32(a);
  if (op == F32_UN_EXP) return exp(a as f64) as f32;
  if (op == F32_UN_TANH) return tanh(a as f64) as f32;
  return (1.0 / (1.0 + exp(-(a as f64)))) as f32;
}

function tf32BinaryBroadcast(a: TensorF32, b: TensorF32, op: i32): TensorF32 {
  if (!tf32IsValid(a) || !tf32IsValid(b)) return tf32Null();
  if (a.rank == 0 && b.rank == 0) {
    return tf32Scalar(tf32ApplyBin(op, a.scalarVal, b.scalarVal));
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
    let sa: i32 = tf32LeftPaddedShape(a, d);
    let sb: i32 = tf32LeftPaddedShape(b, d);
    let sta: i32 = tf32LeftPaddedStride(a, d);
    let stb: i32 = tf32LeftPaddedStride(b, d);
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
      return tf32Null();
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

  let out = tf32Zeros(outRank, r0, r1, r2, r3);
  let k: i32 = 0;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            let va: f32 = tf32ReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
            let vb: f32 = tf32ReadBroadcast(b, d0, d1, d2, d3, be0, be1, be2, be3);
            out.data[k] = tf32ApplyBin(op, va, vb);
            k += 1;
          }
        }
      }
    }
  }
  return out;
}

function tf32UnaryMap(a: TensorF32, op: i32): TensorF32 {
  if (!tf32IsValid(a)) return tf32Null();
  if (a.rank == 0) return tf32Scalar(tf32ApplyUn(op, a.scalarVal));
  let out = tf32Zeros(a.rank, a.s0, a.s1, a.s2, a.s3);
  let os0: i32 = tf32LeftPaddedShape(a, 0);
  let os1: i32 = tf32LeftPaddedShape(a, 1);
  let os2: i32 = tf32LeftPaddedShape(a, 2);
  let os3: i32 = tf32LeftPaddedShape(a, 3);
  let ae0: i32 = tf32LeftPaddedStride(a, 0);
  let ae1: i32 = tf32LeftPaddedStride(a, 1);
  let ae2: i32 = tf32LeftPaddedStride(a, 2);
  let ae3: i32 = tf32LeftPaddedStride(a, 3);
  let k: i32 = 0;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            let va: f32 = tf32ReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
            out.data[k] = tf32ApplyUn(op, va);
            k += 1;
          }
        }
      }
    }
  }
  return out;
}

export function tf32Add(a: TensorF32, b: TensorF32): TensorF32 {
  return tf32BinaryBroadcast(a, b, F32_BIN_ADD);
}

export function tf32Sub(a: TensorF32, b: TensorF32): TensorF32 {
  return tf32BinaryBroadcast(a, b, F32_BIN_SUB);
}

export function tf32Mul(a: TensorF32, b: TensorF32): TensorF32 {
  return tf32BinaryBroadcast(a, b, F32_BIN_MUL);
}

export function tf32Div(a: TensorF32, b: TensorF32): TensorF32 {
  return tf32BinaryBroadcast(a, b, F32_BIN_DIV);
}

export function tf32Neg(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_NEG);
}

export function tf32Relu(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_RELU);
}

export function tf32Sigmoid(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_SIGMOID);
}

export function tf32Tanh(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_TANH);
}

export function tf32Exp(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_EXP);
}

export function tf32Sqrt(a: TensorF32): TensorF32 {
  return tf32UnaryMap(a, F32_UN_SQRT);
}

export function tf32Dot(a: TensorF32, b: TensorF32): f32 {
  if (!tf32IsValid(a) || !tf32IsValid(b)) return 0.0f32;
  if (a.rank == 0 && b.rank == 0) return a.scalarVal * b.scalarVal;
  if (a.rank != 1 || b.rank != 1 || a.s0 != b.s0) return 0.0f32;
  let acc: f32 = 0.0f32;
  unsafe {
    for (let i: i32 = 0; i < a.s0; i += 1) {
      acc += a.data[i * a.st0] * b.data[i * b.st0];
    }
  }
  return acc;
}

export function tf32Matmul(a: TensorF32, b: TensorF32): TensorF32 {
  if (!tf32IsValid(a) || !tf32IsValid(b)) return tf32Null();
  if (a.rank == 1 && b.rank == 1) return tf32Scalar(tf32Dot(a, b));
  if (a.rank == 2 && b.rank == 1) {
    if (b.s0 != a.s1) return tf32Null();
    let out = tf321D(a.s0);
    unsafe {
      for (let r: i32 = 0; r < a.s0; r += 1) {
        let acc: f32 = 0.0f32;
        for (let c: i32 = 0; c < a.s1; c += 1) {
          acc += a.data[r * a.st0 + c * a.st1] * b.data[c * b.st0];
        }
        out.data[r] = acc;
      }
    }
    return out;
  }
  if (a.rank == 1 && b.rank == 2) {
    if (b.s0 != a.s0) return tf32Null();
    let out = tf321D(b.s1);
    unsafe {
      for (let c: i32 = 0; c < b.s1; c += 1) {
        let acc: f32 = 0.0f32;
        for (let r: i32 = 0; r < a.s0; r += 1) {
          acc += a.data[r * a.st0] * b.data[r * b.st0 + c * b.st1];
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
    if (b.s0 != k) return tf32Null();
    let out = tf322D(m, n);
    unsafe {
      for (let r: i32 = 0; r < m; r += 1) {
        let rOff: i32 = r * a.st0;
        let outOff: i32 = r * n;
        for (let c: i32 = 0; c < n; c += 1) {
          let acc: f32 = 0.0f32;
          for (let j: i32 = 0; j < k; j += 1) {
            acc += a.data[rOff + j * a.st1] * b.data[j * b.st0 + c * b.st1];
          }
          out.data[outOff + c] = acc;
        }
      }
    }
    return out;
  }
  if (a.rank == 3 && b.rank == 3) {
    let batches: i32 = a.s0;
    let m: i32 = a.s1;
    let k: i32 = a.s2;
    let n: i32 = b.s2;
    if (b.s0 != batches || b.s1 != k) return tf32Null();
    let out = tf323D(batches, m, n);
    unsafe {
      for (let bi: i32 = 0; bi < batches; bi += 1) {
        for (let r: i32 = 0; r < m; r += 1) {
          for (let c: i32 = 0; c < n; c += 1) {
            let acc: f32 = 0.0f32;
            for (let j: i32 = 0; j < k; j += 1) {
              acc +=
                a.data[bi * a.st0 + r * a.st1 + j * a.st2] *
                b.data[bi * b.st0 + j * b.st1 + c * b.st2];
            }
            out.data[(bi * m + r) * n + c] = acc;
          }
        }
      }
    }
    return out;
  }
  return tf32Null();
}

export function tf32Conv1D(x: TensorF32, kernel: TensorF32, stride: i32, pad: i32): TensorF32 {
  if (!tf32IsValid(x) || !tf32IsValid(kernel)) return tf32Null();
  if (x.rank != 1 || kernel.rank != 1 || stride <= 0 || pad < 0) return tf32Null();
  let inLen: i32 = x.s0;
  let kLen: i32 = kernel.s0;
  let outLen: i32 = (inLen + 2 * pad - kLen) / stride + 1;
  if (outLen <= 0) return tf32Null();
  let out = tf321D(outLen);
  unsafe {
    for (let o: i32 = 0; o < outLen; o += 1) {
      let acc: f32 = 0.0f32;
      for (let ki: i32 = 0; ki < kLen; ki += 1) {
        let xi: i32 = o * stride + ki - pad;
        if (xi >= 0 && xi < inLen) {
          acc += tf32Get1(x, xi) * tf32Get1(kernel, ki);
        }
      }
      out.data[o] = acc;
    }
  }
  return out;
}

export function tf32Conv2D(
  x: TensorF32,
  kernel: TensorF32,
  strideH: i32,
  strideW: i32,
  padH: i32,
  padW: i32
): TensorF32 {
  if (!tf32IsValid(x) || !tf32IsValid(kernel)) return tf32Null();
  if (x.rank != 2 || kernel.rank != 2 || strideH <= 0 || strideW <= 0 || padH < 0 || padW < 0) {
    return tf32Null();
  }
  let inH: i32 = x.s0;
  let inW: i32 = x.s1;
  let kH: i32 = kernel.s0;
  let kW: i32 = kernel.s1;
  let outH: i32 = (inH + 2 * padH - kH) / strideH + 1;
  let outW: i32 = (inW + 2 * padW - kW) / strideW + 1;
  if (outH <= 0 || outW <= 0) return tf32Null();
  let out = tf322D(outH, outW);
  unsafe {
    for (let oh: i32 = 0; oh < outH; oh += 1) {
      for (let ow: i32 = 0; ow < outW; ow += 1) {
        let acc: f32 = 0.0f32;
        for (let kh: i32 = 0; kh < kH; kh += 1) {
          let ih: i32 = oh * strideH + kh - padH;
          if (ih < 0 || ih >= inH) continue;
          for (let kw: i32 = 0; kw < kW; kw += 1) {
            let iw: i32 = ow * strideW + kw - padW;
            if (iw >= 0 && iw < inW) {
              acc += tf32Get2(x, ih, iw) * tf32Get2(kernel, kh, kw);
            }
          }
        }
        out.data[oh * outW + ow] = acc;
      }
    }
  }
  return out;
}

export function tf32Sum(a: TensorF32): f32 {
  if (!tf32IsValid(a)) return 0.0f32;
  if (a.rank == 0) return a.scalarVal;
  let n: i32 = tf32Numel(a);
  if (a.layout == F32_LAYOUT_BROADCAST) return a.scalarVal * (n as f32);
  let os0: i32 = tf32LeftPaddedShape(a, 0);
  let os1: i32 = tf32LeftPaddedShape(a, 1);
  let os2: i32 = tf32LeftPaddedShape(a, 2);
  let os3: i32 = tf32LeftPaddedShape(a, 3);
  let ae0: i32 = tf32LeftPaddedStride(a, 0);
  let ae1: i32 = tf32LeftPaddedStride(a, 1);
  let ae2: i32 = tf32LeftPaddedStride(a, 2);
  let ae3: i32 = tf32LeftPaddedStride(a, 3);
  let total: f32 = 0.0f32;
  unsafe {
    for (let d0: i32 = 0; d0 < os0; d0 += 1) {
      for (let d1: i32 = 0; d1 < os1; d1 += 1) {
        for (let d2: i32 = 0; d2 < os2; d2 += 1) {
          for (let d3: i32 = 0; d3 < os3; d3 += 1) {
            total += a.data[d0 * ae0 + d1 * ae1 + d2 * ae2 + d3 * ae3];
          }
        }
      }
    }
  }
  return total;
}

export function tf32Mean(a: TensorF32): f32 {
  let n: i32 = tf32Numel(a);
  if (n <= 0) return 0.0f32;
  return tf32Sum(a) / (n as f32);
}

export function tf32Max(a: TensorF32): f32 {
  if (!tf32IsValid(a)) return 0.0f32;
  if (a.rank == 0 || a.layout == F32_LAYOUT_BROADCAST) return a.scalarVal;
  let os0: i32 = tf32LeftPaddedShape(a, 0);
  let os1: i32 = tf32LeftPaddedShape(a, 1);
  let os2: i32 = tf32LeftPaddedShape(a, 2);
  let os3: i32 = tf32LeftPaddedShape(a, 3);
  let ae0: i32 = tf32LeftPaddedStride(a, 0);
  let ae1: i32 = tf32LeftPaddedStride(a, 1);
  let ae2: i32 = tf32LeftPaddedStride(a, 2);
  let ae3: i32 = tf32LeftPaddedStride(a, 3);
  let first: bool = true;
  let best: f32 = 0.0f32;
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let v: f32 = tf32ReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3);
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

export function tf32SumRows2D(a: TensorF32): TensorF32 {
  if (!tf32IsValid(a) || a.rank != 2) return tf32Null();
  let out = tf321D(a.s0);
  unsafe {
    for (let r: i32 = 0; r < a.s0; r += 1) {
      let acc: f32 = 0.0f32;
      for (let c: i32 = 0; c < a.s1; c += 1) {
        acc += a.data[r * a.st0 + c * a.st1];
      }
      out.data[r] = acc;
    }
  }
  return out;
}

export function tf32SumAxis(a: TensorF32, axis: i32): TensorF32 {
  if (!tf32IsValid(a)) return tf32Null();
  if (a.rank <= 1) return tf32Scalar(tf32Sum(a));
  if (a.rank == 2) {
    if (axis == 1) return tf32SumRows2D(a);
    if (axis == 0) {
      let out = tf321D(a.s1);
      unsafe {
        for (let c: i32 = 0; c < a.s1; c += 1) {
          let acc: f32 = 0.0f32;
          for (let r: i32 = 0; r < a.s0; r += 1) {
            acc += a.data[r * a.st0 + c * a.st1];
          }
          out.data[c] = acc;
        }
      }
      return out;
    }
  }
  return tf32Null();
}

export function tf32ArgmaxRows2D(a: TensorF32): i32* {
  if (!tf32IsValid(a) || a.rank != 2) {
    unsafe {
      return 0 as i32*;
    }
  }
  unsafe {
    let out = alloc((a.s0 as usize) * 4) as i32*;
    for (let r: i32 = 0; r < a.s0; r += 1) {
      let bestI: i32 = 0;
      let bestV: f32 = a.data[r * a.st0];
      for (let c: i32 = 1; c < a.s1; c += 1) {
        let v: f32 = a.data[r * a.st0 + c * a.st1];
        if (v > bestV) {
          bestV = v;
          bestI = c;
        }
      }
      out[r] = bestI;
    }
    return out;
  }
}

export function tf32NormL2(a: TensorF32): f32 {
  if (!tf32IsValid(a)) return 0.0f32;
  let sumSq: f64 = 0.0;
  let os0: i32 = tf32LeftPaddedShape(a, 0);
  let os1: i32 = tf32LeftPaddedShape(a, 1);
  let os2: i32 = tf32LeftPaddedShape(a, 2);
  let os3: i32 = tf32LeftPaddedShape(a, 3);
  let ae0: i32 = tf32LeftPaddedStride(a, 0);
  let ae1: i32 = tf32LeftPaddedStride(a, 1);
  let ae2: i32 = tf32LeftPaddedStride(a, 2);
  let ae3: i32 = tf32LeftPaddedStride(a, 3);
  for (let d0: i32 = 0; d0 < os0; d0 += 1) {
    for (let d1: i32 = 0; d1 < os1; d1 += 1) {
      for (let d2: i32 = 0; d2 < os2; d2 += 1) {
        for (let d3: i32 = 0; d3 < os3; d3 += 1) {
          let v: f64 = tf32ReadBroadcast(a, d0, d1, d2, d3, ae0, ae1, ae2, ae3) as f64;
          sumSq += v * v;
        }
      }
    }
  }
  return sqrt(sumSq) as f32;
}
