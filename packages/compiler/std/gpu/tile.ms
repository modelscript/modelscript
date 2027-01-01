// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Tile / Matrix-Core Abstraction (L3, zero stage0 deps).
// Models block-level tiles matching SPIR-V cooperative matrices, Intel Xe DPAS,
// AMDGPU WMMA/MFMA, WGSL register tiles, and CPU AVX/NEON FMA microkernels.

import { stdAlloc } from "../alloc/arena";
import { Vec4f32, vec4f32Fma, vec4f32Load, vec4f32Splat, vec4f32Store } from "../math/simd";

export struct TileF32 {
  rows: i32;
  cols: i32;
  data: ptr<f32>;
}

export function tileNewF32(rows: i32, cols: i32): TileF32 {
  let r: i32 = rows if rows > 0 else 1;
  let c: i32 = cols if cols > 0 else 1;
  let tp: usize = stdAlloc(sizeof(TileF32));
  let t: TileF32 = tp as TileF32;
  t.rows = r;
  t.cols = c;
  t.data = stdAlloc(r * c * 4) as ptr<f32>;
  tileZeroF32(t);
  return t;
}

export function tileZeroF32(t: TileF32): void {
  let n: i32 = t.rows * t.cols;
  for (let i: i32 = 0; i < n; i += 1) t.data[i] = 0.0f32;
}

// Bounds-checked zero-padded 2D tile load from row-major matrix src[srcRows, srcCols].
export function tileLoad2DF32(
  dst: TileF32,
  src: ptr<f32>,
  srcRows: i32,
  srcCols: i32,
  rowOff: i32,
  colOff: i32
): void {
  for (let r: i32 = 0; r < dst.rows; r += 1) {
    let gr: i32 = rowOff + r;
    let dOff: i32 = r * dst.cols;
    let validR: bool = gr >= 0 && gr < srcRows;
    for (let c: i32 = 0; c < dst.cols; c += 1) {
      let gc: i32 = colOff + c;
      if (validR && gc >= 0 && gc < srcCols) {
        dst.data[dOff + c] = src[gr * srcCols + gc];
      } else {
        dst.data[dOff + c] = 0.0f32;
      }
    }
  }
}

// Bounds-checked 2D tile store into row-major matrix dst[dstRows, dstCols].
export function tileStore2DF32(
  src: TileF32,
  dst: ptr<f32>,
  dstRows: i32,
  dstCols: i32,
  rowOff: i32,
  colOff: i32
): void {
  for (let r: i32 = 0; r < src.rows; r += 1) {
    let gr: i32 = rowOff + r;
    if (gr < 0 || gr >= dstRows) continue;
    let sOff: i32 = r * src.cols;
    for (let c: i32 = 0; c < src.cols; c += 1) {
      let gc: i32 = colOff + c;
      if (gc >= 0 && gc < dstCols) {
        dst[gr * dstCols + gc] = src.data[sOff + c];
      }
    }
  }
}

// Cooperative matrix multiply-accumulate: acc += a @ b (register-blocked 4-wide Vec4f32 FMA).
export function tileMmaF32(a: TileF32, b: TileF32, acc: TileF32): void {
  let m: i32 = a.rows;
  let k: i32 = a.cols;
  let n: i32 = b.cols;
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    let cRow: i32 = i * n;
    let j: i32 = 0;
    while (j + 4 <= n) {
      let cv: Vec4f32 = vec4f32Load(acc.data, cRow + j);
      for (let p: i32 = 0; p < k; p += 1) {
        let av: Vec4f32 = vec4f32Splat(a.data[aRow + p]);
        let bv: Vec4f32 = vec4f32Load(b.data, p * n + j);
        cv = vec4f32Fma(av, bv, cv);
      }
      vec4f32Store(acc.data, cRow + j, cv);
      j += 4;
    }
    while (j < n) {
      let sum: f32 = acc.data[cRow + j];
      for (let p: i32 = 0; p < k; p += 1) {
        sum = sum + a.data[aRow + p] * b.data[p * n + j];
      }
      acc.data[cRow + j] = sum;
      j += 1;
    }
  }
}

// Matrix-core intrinsic tile multiply-accumulate: lowers to hardware fma/DPAS/v_fma_f32 via mma_f32.
export function tileMmaIntrinsicF32(a: TileF32, b: TileF32, acc: TileF32): void {
  let m: i32 = a.rows;
  let k: i32 = a.cols;
  let n: i32 = b.cols;
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    let cRow: i32 = i * n;
    for (let j: i32 = 0; j < n; j += 1) {
      let sum: f32 = acc.data[cRow + j];
      for (let p: i32 = 0; p < k; p += 1) {
        sum = mma_f32(a.data[aRow + p], b.data[p * n + j], sum);
      }
      acc.data[cRow + j] = sum;
    }
  }
}

export function tileReduceRowMaxF32(t: TileF32, outRowMax: ptr<f32>): void {
  for (let r: i32 = 0; r < t.rows; r += 1) {
    let off: i32 = r * t.cols;
    let mx: f32 = t.data[off];
    for (let c: i32 = 1; c < t.cols; c += 1) {
      if (t.data[off + c] > mx) mx = t.data[off + c];
    }
    outRowMax[r] = mx;
  }
}

export function tileReduceRowSumF32(t: TileF32, outRowSum: ptr<f32>): void {
  for (let r: i32 = 0; r < t.rows; r += 1) {
    let off: i32 = r * t.cols;
    let s: f32 = 0.0f32;
    for (let c: i32 = 0; c < t.cols; c += 1) {
      s = s + t.data[off + c];
    }
    outRowSum[r] = s;
  }
}

// Portable tiled GEMM built directly on TileF32 cooperative MMA primitives.
export function tiledGemmViaTileF32(
  a: ptr<f32>,
  b: ptr<f32>,
  c: ptr<f32>,
  m: i32,
  n: i32,
  k: i32,
  tileM: i32,
  tileN: i32,
  tileK: i32
): void {
  let tA: TileF32 = tileNewF32(tileM, tileK);
  let tB: TileF32 = tileNewF32(tileK, tileN);
  let tC: TileF32 = tileNewF32(tileM, tileN);
  for (let rm: i32 = 0; rm < m; rm += tileM) {
    for (let cn: i32 = 0; cn < n; cn += tileN) {
      tileZeroF32(tC);
      for (let pk: i32 = 0; pk < k; pk += tileK) {
        tileLoad2DF32(tA, a, m, k, rm, pk);
        tileLoad2DF32(tB, b, k, n, pk, cn);
        tileMmaF32(tA, tB, tC);
      }
      tileStore2DF32(tC, c, m, n, rm, cn);
    }
  }
}
