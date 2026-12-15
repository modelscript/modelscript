// SPDX-License-Identifier: AGPL-3.0-or-later
// High-performance f32 Ranked Tensor (rank 0..4) for ML, Neural Networks, & GPU interop.
// Allocates via std/alloc/allocator (no stage0 dependency).

import { allocBytes } from "../alloc/allocator";
import { gemmF32 } from "../linalg/linalg";

export const DTYPE_F32: i32 = 0;
export const DTYPE_F64: i32 = 1;
export const DTYPE_I32: i32 = 2;
export const DTYPE_Q8_0: i32 = 3;
export const DTYPE_Q4_0: i32 = 4;

export struct TensorF32 {
  rank: i32;
  s0: i32;
  s1: i32;
  s2: i32;
  s3: i32;
  st0: i32;
  st1: i32;
  st2: i32;
  st3: i32;
  dataPtr: ptr<f32>;
}

export fn tf32Numel(t: TensorF32): i32 {
  if (t.rank <= 0) return 1;
  if (t.rank == 1) return t.s0;
  if (t.rank == 2) return t.s0 * t.s1;
  if (t.rank == 3) return t.s0 * t.s1 * t.s2;
  return t.s0 * t.s1 * t.s2 * t.s3;
}

function tf32InitStrides(t: TensorF32): void {
  if (t.rank <= 0) {
    t.st0 = 0; t.st1 = 0; t.st2 = 0; t.st3 = 0;
  } else if (t.rank == 1) {
    t.st0 = 1; t.st1 = 0; t.st2 = 0; t.st3 = 0;
  } else if (t.rank == 2) {
    t.st0 = t.s1; t.st1 = 1; t.st2 = 0; t.st3 = 0;
  } else if (t.rank == 3) {
    t.st0 = t.s1 * t.s2; t.st1 = t.s2; t.st2 = 1; t.st3 = 0;
  } else {
    t.st0 = t.s1 * t.s2 * t.s3; t.st1 = t.s2 * t.s3; t.st2 = t.s3; t.st3 = 1;
  }
}

export fn tf32Zeros(allocPtr: usize, rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): usize {
  let tp: usize = allocBytes(allocPtr, sizeof(TensorF32));
  let t: TensorF32 = changetype<TensorF32>(tp);
  t.rank = rank;
  t.s0 = s0 > 0 ? s0 : 1;
  t.s1 = s1 > 0 ? s1 : 1;
  t.s2 = s2 > 0 ? s2 : 1;
  t.s3 = s3 > 0 ? s3 : 1;
  tf32InitStrides(t);
  let n: i32 = tf32Numel(t);
  t.dataPtr = allocBytes(allocPtr, n * 4) as ptr<f32>;
  for (let i: i32 = 0; i < n; i += 1) t.dataPtr[i] = 0.0 as f32;
  return tp;
}

export fn tf32FromPtr(allocPtr: usize, rank: i32, s0: i32, s1: i32, s2: i32, s3: i32, src: ptr<f32>): usize {
  let tp: usize = tf32Zeros(allocPtr, rank, s0, s1, s2, s3);
  let t: TensorF32 = changetype<TensorF32>(tp);
  let n: i32 = tf32Numel(t);
  for (let i: i32 = 0; i < n; i += 1) t.dataPtr[i] = src[i];
  return tp;
}

export fn tf32Reshape(allocPtr: usize, tPtr: usize, rank: i32, s0: i32, s1: i32, s2: i32, s3: i32): usize {
  if (tPtr == 0) return 0;
  let src: TensorF32 = changetype<TensorF32>(tPtr);
  let tp: usize = allocBytes(allocPtr, sizeof(TensorF32));
  let t: TensorF32 = changetype<TensorF32>(tp);
  t.rank = rank;
  t.s0 = s0 > 0 ? s0 : 1;
  t.s1 = s1 > 0 ? s1 : 1;
  t.s2 = s2 > 0 ? s2 : 1;
  t.s3 = s3 > 0 ? s3 : 1;
  if (tf32Numel(t) != tf32Numel(src)) return 0;
  tf32InitStrides(t);
  t.dataPtr = src.dataPtr;
  return tp;
}

export fn tf32Transpose2D(allocPtr: usize, aPtr: usize): usize {
  if (aPtr == 0) return 0;
  let a: TensorF32 = changetype<TensorF32>(aPtr);
  if (a.rank != 2) return 0;
  let outPtr: usize = tf32Zeros(allocPtr, 2, a.s1, a.s0, 1, 1);
  let out: TensorF32 = changetype<TensorF32>(outPtr);
  for (let r: i32 = 0; r < a.s0; r += 1) {
    for (let c: i32 = 0; c < a.s1; c += 1) {
      out.dataPtr[c * a.s0 + r] = a.dataPtr[r * a.st0 + c * a.st1];
    }
  }
  return outPtr;
}

export fn tf32Matmul(allocPtr: usize, aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: TensorF32 = changetype<TensorF32>(aPtr);
  let b: TensorF32 = changetype<TensorF32>(bPtr);
  if (a.rank != 2 || b.rank != 2 || a.s1 != b.s0) return 0;
  let outPtr: usize = tf32Zeros(allocPtr, 2, a.s0, b.s1, 1, 1);
  let out: TensorF32 = changetype<TensorF32>(outPtr);
  gemmF32(a.s0, b.s1, a.s1, 1.0 as f32, a.dataPtr, b.dataPtr, 0.0 as f32, out.dataPtr);
  return outPtr;
}

export fn tf32Add(allocPtr: usize, aPtr: usize, bPtr: usize): usize {
  if (aPtr == 0 || bPtr == 0) return 0;
  let a: TensorF32 = changetype<TensorF32>(aPtr);
  let b: TensorF32 = changetype<TensorF32>(bPtr);
  let n: i32 = tf32Numel(a);
  if (n != tf32Numel(b)) return 0;
  let outPtr: usize = tf32Zeros(allocPtr, a.rank, a.s0, a.s1, a.s2, a.s3);
  let out: TensorF32 = changetype<TensorF32>(outPtr);
  for (let i: i32 = 0; i < n; i += 1) out.dataPtr[i] = a.dataPtr[i] + b.dataPtr[i];
  return outPtr;
}

export fn tf32SumRows2D(allocPtr: usize, aPtr: usize): usize {
  if (aPtr == 0) return 0;
  let a: TensorF32 = changetype<TensorF32>(aPtr);
  if (a.rank != 2) return 0;
  let outPtr: usize = tf32Zeros(allocPtr, 1, a.s0, 1, 1, 1);
  let out: TensorF32 = changetype<TensorF32>(outPtr);
  for (let r: i32 = 0; r < a.s0; r += 1) {
    let acc: f32 = 0.0 as f32;
    let off: i32 = r * a.s1;
    for (let c: i32 = 0; c < a.s1; c += 1) acc = acc + a.dataPtr[off + c];
    out.dataPtr[r] = acc;
  }
  return outPtr;
}

export fn tf32ArgmaxRows2D(allocPtr: usize, aPtr: usize): ptr<i32> {
  if (aPtr == 0) return 0 as ptr<i32>;
  let a: TensorF32 = changetype<TensorF32>(aPtr);
  if (a.rank != 2) return 0 as ptr<i32>;
  let out: ptr<i32> = allocBytes(allocPtr, a.s0 * 4) as ptr<i32>;
  for (let r: i32 = 0; r < a.s0; r += 1) {
    let off: i32 = r * a.s1;
    let bestI: i32 = 0;
    let bestV: f32 = a.dataPtr[off];
    for (let c: i32 = 1; c < a.s1; c += 1) {
      if (a.dataPtr[off + c] > bestV) {
        bestV = a.dataPtr[off + c];
        bestI = c;
      }
    }
    out[r] = bestI;
  }
  return out;
}
