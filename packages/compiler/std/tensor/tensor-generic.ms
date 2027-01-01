// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Zero-Copy Tensor Views (L3, zero stage0 deps):
//   - Ref-counted TensorStorage<T> / TensorStorageF32 descriptor (device-ready with deviceId)
//   - Arbitrary-rank TensorF32 & TensorF64 views with inline dims/strides for rank <= 4
//     and spillover ptr<i32> for rank > 4 (zero extra heap alloc for common 1D-4D ML shapes)
//   - Generic Tensor<T> & TensorStorage<T> templates
//   - O(1) zero-copy views: reshape, transpose, permute, sliceDim, unsqueeze, squeeze, broadcastTo
//   - Broadcast elementwise ops & operator overloads: +, -, *, /, @ (matmul), unary -, [i, j], [lo:hi]
//   - Reductions & norms: sum, mean, max, softmax, rmsNorm, layerNorm
//   - Factories: zeros, ones, full, fromPtr, arange

import { stdAlloc } from "../alloc/arena";
import { expF32, rsqrtF32 } from "../math/elementary";

export const TENSOR_DEV_CPU: i32 = 0;

// Generic storage & view templates (monomorphized on demand for any T)
export struct TensorStorage<T> {
  data: ptr<T>;
  len: i32;
  refCount: i32;
  deviceId: i32;
}

export struct Tensor<T> {
  storage: usize;
  offset: i32;
  rank: i32;
  s0: i32;
  s1: i32;
  s2: i32;
  s3: i32;
  st0: i32;
  st1: i32;
  st2: i32;
  st3: i32;
  extShape: ptr<i32>;
  extStrides: ptr<i32>;
}

// Concrete f32 zero-copy tensor view with full operator overloading (+, -, *, /, @, -, [], [lo:hi])
export struct TensorStorageF32 {
  data: ptr<f32>;
  len: i32;
  refCount: i32;
  deviceId: i32;
}

export struct TensorF32 {
  storage: usize;
  offset: i32;
  rank: i32;
  s0: i32;
  s1: i32;
  s2: i32;
  s3: i32;
  st0: i32;
  st1: i32;
  st2: i32;
  st3: i32;
  extShape: ptr<i32>;
  extStrides: ptr<i32>;
}

function tf32StorageNew(data: ptr<f32>, len: i32, deviceId: i32): usize {
  let sp: usize = stdAlloc(sizeof(TensorStorageF32));
  let s: TensorStorageF32 = sp as TensorStorageF32;
  s.data = data;
  s.len = len;
  s.refCount = 1;
  s.deviceId = deviceId;
  return sp;
}

export function tf32Retain(t: TensorF32): void {
  if (t.storage != 0) {
    let s: TensorStorageF32 = t.storage as TensorStorageF32;
    s.refCount += 1;
  }
}

export function tf32Release(t: TensorF32): void {
  if (t.storage != 0) {
    let s: TensorStorageF32 = t.storage as TensorStorageF32;
    if (s.refCount > 0) s.refCount -= 1;
  }
}

export function tf32Data(t: TensorF32): ptr<f32> {
  if (t.storage == 0) return 0 as ptr<f32>;
  return (t.storage as TensorStorageF32).data;
}

export function tf32Device(t: TensorF32): i32 {
  if (t.storage == 0) return TENSOR_DEV_CPU;
  return (t.storage as TensorStorageF32).deviceId;
}

export function tf32Dim(t: TensorF32, axis: i32): i32 {
  let a: i32 = (axis + t.rank) if axis < 0 else axis;
  if (a < 0 || a >= t.rank) return 1;
  if (t.rank <= 4) {
    if (a == 0) return t.s0;
    if (a == 1) return t.s1;
    if (a == 2) return t.s2;
    return t.s3;
  }
  return t.extShape[a];
}

export function tf32Stride(t: TensorF32, axis: i32): i32 {
  let a: i32 = (axis + t.rank) if axis < 0 else axis;
  if (a < 0 || a >= t.rank) return 0;
  if (t.rank <= 4) {
    if (a == 0) return t.st0;
    if (a == 1) return t.st1;
    if (a == 2) return t.st2;
    return t.st3;
  }
  return t.extStrides[a];
}

function tf32SetDim(t: TensorF32, axis: i32, val: i32): void {
  if (t.rank <= 4) {
    if (axis == 0) t.s0 = val;
    else if (axis == 1) t.s1 = val;
    else if (axis == 2) t.s2 = val;
    else if (axis == 3) t.s3 = val;
  } else {
    t.extShape[axis] = val;
  }
}

function tf32SetStride(t: TensorF32, axis: i32, val: i32): void {
  if (t.rank <= 4) {
    if (axis == 0) t.st0 = val;
    else if (axis == 1) t.st1 = val;
    else if (axis == 2) t.st2 = val;
    else if (axis == 3) t.st3 = val;
  } else {
    t.extStrides[axis] = val;
  }
}

export function tf32Numel(t: TensorF32): i32 {
  if (t.rank <= 0) return 1;
  let n: i32 = 1;
  for (let i: i32 = 0; i < t.rank; i += 1) n = n * tf32Dim(t, i);
  return n;
}

function tf32AllocDesc(rank: i32): TensorF32 {
  let tp: usize = stdAlloc(sizeof(TensorF32));
  let t: TensorF32 = tp as TensorF32;
  t.storage = 0;
  t.offset = 0;
  t.rank = rank;
  t.s0 = 1; t.s1 = 1; t.s2 = 1; t.s3 = 1;
  t.st0 = 0; t.st1 = 0; t.st2 = 0; t.st3 = 0;
  if (rank > 4) {
    t.extShape = stdAlloc(rank * 4) as ptr<i32>;
    t.extStrides = stdAlloc(rank * 4) as ptr<i32>;
  } else {
    t.extShape = 0 as ptr<i32>;
    t.extStrides = 0 as ptr<i32>;
  }
  return t;
}

function tf32FillDenseStrides(t: TensorF32): void {
  let stride: i32 = 1;
  let i: i32 = t.rank - 1;
  while (i >= 0) {
    tf32SetStride(t, i, stride);
    stride = stride * tf32Dim(t, i);
    i -= 1;
  }
}

export function tf32CloneView(src: TensorF32): TensorF32 {
  let t: TensorF32 = tf32AllocDesc(src.rank);
  t.storage = src.storage;
  t.offset = src.offset;
  if (src.rank <= 4) {
    t.s0 = src.s0; t.s1 = src.s1; t.s2 = src.s2; t.s3 = src.s3;
    t.st0 = src.st0; t.st1 = src.st1; t.st2 = src.st2; t.st3 = src.st3;
  } else {
    for (let i: i32 = 0; i < src.rank; i += 1) {
      t.extShape[i] = src.extShape[i];
      t.extStrides[i] = src.extStrides[i];
    }
  }
  tf32Retain(t);
  return t;
}

// ============================================================================
// Factories
// ============================================================================

export function tf32FromPtrDims(data: ptr<f32>, rank: i32, dims: ptr<i32>): TensorF32 {
  let t: TensorF32 = tf32AllocDesc(rank);
  let n: i32 = 1;
  for (let i: i32 = 0; i < rank; i += 1) {
    let d: i32 = dims[i] if dims[i] > 0 else 1;
    tf32SetDim(t, i, d);
    n = n * d;
  }
  tf32FillDenseStrides(t);
  t.storage = tf32StorageNew(data, n, TENSOR_DEV_CPU);
  return t;
}

export function tf32FromPtr1D(data: ptr<f32>, d0: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(4) as ptr<i32>;
  dims[0] = d0;
  return tf32FromPtrDims(data, 1, dims);
}

export function tf32FromPtr2D(data: ptr<f32>, d0: i32, d1: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(8) as ptr<i32>;
  dims[0] = d0; dims[1] = d1;
  return tf32FromPtrDims(data, 2, dims);
}

export function tf32FromPtr3D(data: ptr<f32>, d0: i32, d1: i32, d2: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(12) as ptr<i32>;
  dims[0] = d0; dims[1] = d1; dims[2] = d2;
  return tf32FromPtrDims(data, 3, dims);
}

export function tf32FromPtr4D(data: ptr<f32>, d0: i32, d1: i32, d2: i32, d3: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(16) as ptr<i32>;
  dims[0] = d0; dims[1] = d1; dims[2] = d2; dims[3] = d3;
  return tf32FromPtrDims(data, 4, dims);
}

export function tf32FullDims(rank: i32, dims: ptr<i32>, val: f32): TensorF32 {
  let n: i32 = 1;
  for (let i: i32 = 0; i < rank; i += 1) n = n * (dims[i] if dims[i] > 0 else 1);
  let data: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  for (let i: i32 = 0; i < n; i += 1) data[i] = val;
  return tf32FromPtrDims(data, rank, dims);
}

export function tf32Zeros1D(d0: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(4) as ptr<i32>;
  dims[0] = d0;
  return tf32FullDims(1, dims, 0.0f32);
}

export function tf32Zeros2D(d0: i32, d1: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(8) as ptr<i32>;
  dims[0] = d0; dims[1] = d1;
  return tf32FullDims(2, dims, 0.0f32);
}

export function tf32Zeros3D(d0: i32, d1: i32, d2: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(12) as ptr<i32>;
  dims[0] = d0; dims[1] = d1; dims[2] = d2;
  return tf32FullDims(3, dims, 0.0f32);
}

export function tf32Zeros4D(d0: i32, d1: i32, d2: i32, d3: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(16) as ptr<i32>;
  dims[0] = d0; dims[1] = d1; dims[2] = d2; dims[3] = d3;
  return tf32FullDims(4, dims, 0.0f32);
}

export function tf32Ones2D(d0: i32, d1: i32): TensorF32 {
  let dims: ptr<i32> = stdAlloc(8) as ptr<i32>;
  dims[0] = d0; dims[1] = d1;
  return tf32FullDims(2, dims, 1.0f32);
}

export function tf32Arange(n: i32, start: f32, step: f32): TensorF32 {
  let data: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  for (let i: i32 = 0; i < n; i += 1) data[i] = start + (i as f32) * step;
  return tf32FromPtr1D(data, n);
}

// ============================================================================
// Element Indexing (arbitrary rank, stride-aware)
// ============================================================================

export function tf32FlatOffset(t: TensorF32, flatIdx: i32): i32 {
  let rem: i32 = flatIdx;
  let off: i32 = t.offset;
  let i: i32 = t.rank - 1;
  while (i >= 0) {
    let d: i32 = tf32Dim(t, i);
    let coord: i32 = rem % d;
    rem = rem / d;
    off = off + coord * tf32Stride(t, i);
    i -= 1;
  }
  return off;
}

export function tf32GetAt(t: TensorF32, coords: ptr<i32>): f32 {
  let off: i32 = t.offset;
  for (let i: i32 = 0; i < t.rank; i += 1) {
    off = off + coords[i] * tf32Stride(t, i);
  }
  return tf32Data(t)[off];
}

export function tf32Get1(t: TensorF32, i0: i32): f32 {
  return tf32Data(t)[t.offset + i0 * tf32Stride(t, 0)];
}

export function tf32Get2(t: TensorF32, i0: i32, i1: i32): f32 {
  return tf32Data(t)[t.offset + i0 * tf32Stride(t, 0) + i1 * tf32Stride(t, 1)];
}

export function tf32Get3(t: TensorF32, i0: i32, i1: i32, i2: i32): f32 {
  return tf32Data(t)[t.offset + i0 * tf32Stride(t, 0) + i1 * tf32Stride(t, 1) + i2 * tf32Stride(t, 2)];
}

export function tf32Get4(t: TensorF32, i0: i32, i1: i32, i2: i32, i3: i32): f32 {
  return tf32Data(t)[
    t.offset +
    i0 * tf32Stride(t, 0) +
    i1 * tf32Stride(t, 1) +
    i2 * tf32Stride(t, 2) +
    i3 * tf32Stride(t, 3)
  ];
}

export function tf32Set2(t: TensorF32, i0: i32, i1: i32, v: f32): void {
  tf32Data(t)[t.offset + i0 * tf32Stride(t, 0) + i1 * tf32Stride(t, 1)] = v;
}

// ============================================================================
// O(1) Zero-Copy View Operations
// ============================================================================

export function tf32IsContiguous(t: TensorF32): bool {
  let expected: i32 = 1;
  let i: i32 = t.rank - 1;
  while (i >= 0) {
    let d: i32 = tf32Dim(t, i);
    if (d != 1 && tf32Stride(t, i) != expected) return false;
    expected = expected * d;
    i -= 1;
  }
  return true;
}

export function tf32Contiguous(t: TensorF32): TensorF32 {
  if (tf32IsContiguous(t) && t.offset == 0) return tf32CloneView(t);
  let dims: ptr<i32> = stdAlloc((t.rank if t.rank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < t.rank; i += 1) dims[i] = tf32Dim(t, i);
  let n: i32 = tf32Numel(t);
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let srcData: ptr<f32> = tf32Data(t);
  for (let i: i32 = 0; i < n; i += 1) {
    outData[i] = srcData[tf32FlatOffset(t, i)];
  }
  return tf32FromPtrDims(outData, t.rank, dims);
}

export function tf32ReshapeDims(t: TensorF32, newRank: i32, newDims: ptr<i32>): TensorF32 {
  let src: TensorF32 = t if tf32IsContiguous(t) else tf32Contiguous(t);
  let v: TensorF32 = tf32AllocDesc(newRank);
  v.storage = src.storage;
  v.offset = src.offset;
  for (let i: i32 = 0; i < newRank; i += 1) tf32SetDim(v, i, newDims[i]);
  tf32FillDenseStrides(v);
  tf32Retain(v);
  return v;
}

export function tf32Transpose2D(t: TensorF32): TensorF32 {
  let v: TensorF32 = tf32CloneView(t);
  if (v.rank >= 2) {
    let a: i32 = v.rank - 2;
    let b: i32 = v.rank - 1;
    let da: i32 = tf32Dim(v, a);
    let db: i32 = tf32Dim(v, b);
    let sa: i32 = tf32Stride(v, a);
    let sb: i32 = tf32Stride(v, b);
    tf32SetDim(v, a, db);
    tf32SetDim(v, b, da);
    tf32SetStride(v, a, sb);
    tf32SetStride(v, b, sa);
  }
  return v;
}

export function tf32Permute(t: TensorF32, order: ptr<i32>): TensorF32 {
  let v: TensorF32 = tf32AllocDesc(t.rank);
  v.storage = t.storage;
  v.offset = t.offset;
  for (let i: i32 = 0; i < t.rank; i += 1) {
    let srcAxis: i32 = order[i];
    tf32SetDim(v, i, tf32Dim(t, srcAxis));
    tf32SetStride(v, i, tf32Stride(t, srcAxis));
  }
  tf32Retain(v);
  return v;
}

export function tf32SliceDim(t: TensorF32, axis: i32, start: i32, end: i32): TensorF32 {
  let a: i32 = (axis + t.rank) if axis < 0 else axis;
  let d: i32 = tf32Dim(t, a);
  let lo: i32 = start if start >= 0 else 0;
  let hi: i32 = end if (end >= 0 && end <= d) else d;
  if (hi < lo) hi = lo;
  let v: TensorF32 = tf32CloneView(t);
  v.offset = v.offset + lo * tf32Stride(t, a);
  tf32SetDim(v, a, hi - lo);
  return v;
}

export function tf32Unsqueeze(t: TensorF32, axis: i32): TensorF32 {
  let newRank: i32 = t.rank + 1;
  let a: i32 = (axis + newRank) if axis < 0 else axis;
  let v: TensorF32 = tf32AllocDesc(newRank);
  v.storage = t.storage;
  v.offset = t.offset;
  let srcI: i32 = 0;
  for (let i: i32 = 0; i < newRank; i += 1) {
    if (i == a) {
      tf32SetDim(v, i, 1);
      tf32SetStride(v, i, 0);
    } else {
      tf32SetDim(v, i, tf32Dim(t, srcI));
      tf32SetStride(v, i, tf32Stride(t, srcI));
      srcI += 1;
    }
  }
  tf32Retain(v);
  return v;
}

export function tf32Squeeze(t: TensorF32, axis: i32): TensorF32 {
  let a: i32 = (axis + t.rank) if axis < 0 else axis;
  if (t.rank <= 1 || tf32Dim(t, a) != 1) return tf32CloneView(t);
  let v: TensorF32 = tf32AllocDesc(t.rank - 1);
  v.storage = t.storage;
  v.offset = t.offset;
  let dstI: i32 = 0;
  for (let i: i32 = 0; i < t.rank; i += 1) {
    if (i != a) {
      tf32SetDim(v, dstI, tf32Dim(t, i));
      tf32SetStride(v, dstI, tf32Stride(t, i));
      dstI += 1;
    }
  }
  tf32Retain(v);
  return v;
}

export function tf32BroadcastTo(t: TensorF32, targetRank: i32, targetDims: ptr<i32>): TensorF32 {
  let v: TensorF32 = tf32AllocDesc(targetRank);
  v.storage = t.storage;
  v.offset = t.offset;
  let diff: i32 = targetRank - t.rank;
  for (let i: i32 = 0; i < targetRank; i += 1) {
    let td: i32 = targetDims[i];
    tf32SetDim(v, i, td);
    if (i < diff) {
      tf32SetStride(v, i, 0);
    } else {
      let sd: i32 = tf32Dim(t, i - diff);
      let ss: i32 = tf32Stride(t, i - diff);
      tf32SetStride(v, i, 0 if (sd == 1 && td > 1) else ss);
    }
  }
  tf32Retain(v);
  return v;
}

// ============================================================================
// Broadcast Elementwise Arithmetic, MatMul, Reductions & Norms
// ============================================================================

function tf32BinaryBroadcast(a: TensorF32, b: TensorF32, op: i32): TensorF32 {
  let outRank: i32 = a.rank if a.rank >= b.rank else b.rank;
  let outDims: ptr<i32> = stdAlloc((outRank if outRank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < outRank; i += 1) {
    let ai: i32 = i - (outRank - a.rank);
    let bi: i32 = i - (outRank - b.rank);
    let da: i32 = tf32Dim(a, ai) if ai >= 0 else 1;
    let db: i32 = tf32Dim(b, bi) if bi >= 0 else 1;
    outDims[i] = da if da >= db else db;
  }
  let ba: TensorF32 = tf32BroadcastTo(a, outRank, outDims);
  let bb: TensorF32 = tf32BroadcastTo(b, outRank, outDims);
  let n: i32 = 1;
  for (let i: i32 = 0; i < outRank; i += 1) n = n * outDims[i];
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let pa: ptr<f32> = tf32Data(ba);
  let pb: ptr<f32> = tf32Data(bb);
  for (let i: i32 = 0; i < n; i += 1) {
    let va: f32 = pa[tf32FlatOffset(ba, i)];
    let vb: f32 = pb[tf32FlatOffset(bb, i)];
    if (op == 0) outData[i] = va + vb;
    else if (op == 1) outData[i] = va - vb;
    else if (op == 2) outData[i] = va * vb;
    else outData[i] = va / vb;
  }
  return tf32FromPtrDims(outData, outRank, outDims);
}

export function tf32Add(a: TensorF32, b: TensorF32): TensorF32 { return tf32BinaryBroadcast(a, b, 0); }
export function tf32Sub(a: TensorF32, b: TensorF32): TensorF32 { return tf32BinaryBroadcast(a, b, 1); }
export function tf32Mul(a: TensorF32, b: TensorF32): TensorF32 { return tf32BinaryBroadcast(a, b, 2); }
export function tf32Div(a: TensorF32, b: TensorF32): TensorF32 { return tf32BinaryBroadcast(a, b, 3); }

export function tf32Neg(a: TensorF32): TensorF32 {
  let n: i32 = tf32Numel(a);
  let dims: ptr<i32> = stdAlloc((a.rank if a.rank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < a.rank; i += 1) dims[i] = tf32Dim(a, i);
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let pa: ptr<f32> = tf32Data(a);
  for (let i: i32 = 0; i < n; i += 1) outData[i] = -pa[tf32FlatOffset(a, i)];
  return tf32FromPtrDims(outData, a.rank, dims);
}

export function tf32MatMul(a: TensorF32, b: TensorF32): TensorF32 {
  let m: i32 = tf32Dim(a, a.rank - 2);
  let k: i32 = tf32Dim(a, a.rank - 1);
  let n: i32 = tf32Dim(b, b.rank - 1);
  let pa: ptr<f32> = tf32Data(a);
  let pb: ptr<f32> = tf32Data(b);
  if (a.rank <= 2 && b.rank <= 2) {
    let outData: ptr<f32> = stdAlloc((m * n if m * n > 0 else 1) * 4) as ptr<f32>;
    let aS0: i32 = tf32Stride(a, 0);
    let aS1: i32 = tf32Stride(a, 1);
    let bS0: i32 = tf32Stride(b, 0);
    let bS1: i32 = tf32Stride(b, 1);
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let acc: f32 = 0.0f32;
        for (let p: i32 = 0; p < k; p += 1) {
          acc = acc + pa[a.offset + i * aS0 + p * aS1] * pb[b.offset + p * bS0 + j * bS1];
        }
        outData[i * n + j] = acc;
      }
    }
    return tf32FromPtr2D(outData, m, n);
  }
  // 3D batched matmul (B, M, K) @ (B, K, N) -> (B, M, N)
  let batch: i32 = tf32Dim(a, 0);
  let outData: ptr<f32> = stdAlloc((batch * m * n if batch * m * n > 0 else 1) * 4) as ptr<f32>;
  let aSb: i32 = tf32Stride(a, 0);
  let aS0: i32 = tf32Stride(a, 1);
  let aS1: i32 = tf32Stride(a, 2);
  let bSb: i32 = tf32Stride(b, 0) if b.rank >= 3 else 0;
  let bS0: i32 = tf32Stride(b, b.rank - 2);
  let bS1: i32 = tf32Stride(b, b.rank - 1);
  for (let bi: i32 = 0; bi < batch; bi += 1) {
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let acc: f32 = 0.0f32;
        for (let p: i32 = 0; p < k; p += 1) {
          acc = acc + pa[a.offset + bi * aSb + i * aS0 + p * aS1] * pb[b.offset + bi * bSb + p * bS0 + j * bS1];
        }
        outData[bi * m * n + i * n + j] = acc;
      }
    }
  }
  return tf32FromPtr3D(outData, batch, m, n);
}

// Operator overloading hooks for TensorF32 (+, -, *, /, @, unary -, [r, c], [lo:hi])
export function TensorF32__opAdd(a: TensorF32, b: TensorF32): TensorF32 { return tf32Add(a, b); }
export function TensorF32__opSub(a: TensorF32, b: TensorF32): TensorF32 { return tf32Sub(a, b); }
export function TensorF32__opMul(a: TensorF32, b: TensorF32): TensorF32 { return tf32Mul(a, b); }
export function TensorF32__opDiv(a: TensorF32, b: TensorF32): TensorF32 { return tf32Div(a, b); }
export function TensorF32__opMatMul(a: TensorF32, b: TensorF32): TensorF32 { return tf32MatMul(a, b); }
export function TensorF32__opNeg(a: TensorF32): TensorF32 { return tf32Neg(a); }
export function TensorF32__opIndex(a: TensorF32, i0: i32, i1: i32): f32 { return tf32Get2(a, i0, i1); }
export function TensorF32__opSlice(a: TensorF32, lo: i32, hi: i32): TensorF32 { return tf32SliceDim(a, 0, lo, hi); }

// Reductions & Normalizations
export function tf32Sum(t: TensorF32): f32 {
  let n: i32 = tf32Numel(t);
  let pa: ptr<f32> = tf32Data(t);
  let s: f32 = 0.0f32;
  for (let i: i32 = 0; i < n; i += 1) s = s + pa[tf32FlatOffset(t, i)];
  return s;
}

export function tf32Mean(t: TensorF32): f32 {
  let n: i32 = tf32Numel(t);
  if (n <= 0) return 0.0f32;
  return tf32Sum(t) / (n as f32);
}

export function tf32Max(t: TensorF32): f32 {
  let n: i32 = tf32Numel(t);
  if (n <= 0) return 0.0f32;
  let pa: ptr<f32> = tf32Data(t);
  let mx: f32 = pa[tf32FlatOffset(t, 0)];
  for (let i: i32 = 1; i < n; i += 1) {
    let v: f32 = pa[tf32FlatOffset(t, i)];
    if (v > mx) mx = v;
  }
  return mx;
}

export function tf32SoftmaxLast(t: TensorF32): TensorF32 {
  let c: TensorF32 = tf32Contiguous(t);
  let cols: i32 = tf32Dim(c, c.rank - 1);
  let n: i32 = tf32Numel(c);
  let rows: i32 = n / (cols if cols > 0 else 1);
  let dims: ptr<i32> = stdAlloc((c.rank if c.rank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < c.rank; i += 1) dims[i] = tf32Dim(c, i);
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let src: ptr<f32> = tf32Data(c);
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let mx: f32 = src[off];
    for (let j: i32 = 1; j < cols; j += 1) {
      if (src[off + j] > mx) mx = src[off + j];
    }
    let sum: f32 = 0.0f32;
    for (let j: i32 = 0; j < cols; j += 1) {
      let e: f32 = expF32(src[off + j] - mx);
      outData[off + j] = e;
      sum = sum + e;
    }
    let inv: f32 = (1.0f32) / sum;
    for (let j: i32 = 0; j < cols; j += 1) outData[off + j] = outData[off + j] * inv;
  }
  return tf32FromPtrDims(outData, c.rank, dims);
}

export function tf32RmsNormLast(t: TensorF32, weight: ptr<f32>, eps: f32): TensorF32 {
  let c: TensorF32 = tf32Contiguous(t);
  let cols: i32 = tf32Dim(c, c.rank - 1);
  let n: i32 = tf32Numel(c);
  let rows: i32 = n / (cols if cols > 0 else 1);
  let dims: ptr<i32> = stdAlloc((c.rank if c.rank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < c.rank; i += 1) dims[i] = tf32Dim(c, i);
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let src: ptr<f32> = tf32Data(c);
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let ss: f32 = 0.0f32;
    for (let j: i32 = 0; j < cols; j += 1) {
      let v: f32 = src[off + j];
      ss = ss + v * v;
    }
    let invRms: f32 = rsqrtF32(ss / (cols as f32) + eps);
    for (let j: i32 = 0; j < cols; j += 1) {
      let w: f32 = weight[j] if (weight as usize) != 0 else 1.0f32;
      outData[off + j] = src[off + j] * invRms * w;
    }
  }
  return tf32FromPtrDims(outData, c.rank, dims);
}

export function tf32LayerNormLast(t: TensorF32, gamma: ptr<f32>, beta: ptr<f32>, eps: f32): TensorF32 {
  let c: TensorF32 = tf32Contiguous(t);
  let cols: i32 = tf32Dim(c, c.rank - 1);
  let n: i32 = tf32Numel(c);
  let rows: i32 = n / (cols if cols > 0 else 1);
  let dims: ptr<i32> = stdAlloc((c.rank if c.rank > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < c.rank; i += 1) dims[i] = tf32Dim(c, i);
  let outData: ptr<f32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<f32>;
  let src: ptr<f32> = tf32Data(c);
  for (let r: i32 = 0; r < rows; r += 1) {
    let off: i32 = r * cols;
    let mean: f32 = 0.0f32;
    for (let j: i32 = 0; j < cols; j += 1) mean = mean + src[off + j];
    mean = mean / (cols as f32);
    let varSum: f32 = 0.0f32;
    for (let j: i32 = 0; j < cols; j += 1) {
      let d: f32 = src[off + j] - mean;
      varSum = varSum + d * d;
    }
    let invStd: f32 = rsqrtF32(varSum / (cols as f32) + eps);
    for (let j: i32 = 0; j < cols; j += 1) {
      let g: f32 = gamma[j] if (gamma as usize) != 0 else 1.0f32;
      let b: f32 = beta[j] if (beta as usize) != 0 else 0.0f32;
      outData[off + j] = (src[off + j] - mean) * invStd * g + b;
    }
  }
  return tf32FromPtrDims(outData, c.rank, dims);
}
