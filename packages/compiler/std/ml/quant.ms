// SPDX-License-Identifier: AGPL-3.0-or-later
// Block-Quantized ML Formats & Fused Dequant-MatMul Kernels (L3, zero stage0 deps):
//   - Q8_0 (32 elements/block): 2-byte f16 scale + 32 signed i8 quants = 34 bytes/block
//   - Q4_0 (32 elements/block): 2-byte f16 scale + 16 packed u8 nibbles (offset 8) = 18 bytes/block

import { f16ToF32, f32ToF16, f32ToF8e4m3, f8e4m3ToF32 } from "../core/float_lowp";

export const QK_BLOCK: i32 = 32;
export const Q8_0_BLOCK_BYTES: i32 = 34;
export const Q4_0_BLOCK_BYTES: i32 = 18;
export const QK_K: i32 = 256;
export const Q4_K_SUB_BLOCKS: i32 = 8;
export const Q4_K_BLOCK_BYTES: i32 = 148; // 2B d + 2B dmin + 8B sub-scales + 8B sub-mins + 128B quants

function absF32Q(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

function readU16Le(buf: ptr<u8>, off: i32): u16 {
  let lo: i32 = buf[off] as i32;
  let hi: i32 = buf[off + 1] as i32;
  return (lo | (hi << 8)) as u16;
}

function writeU16Le(buf: ptr<u8>, off: i32, v: u16): void {
  let iv: i32 = v as i32;
  buf[off] = (iv & 0xff) as u8;
  buf[off + 1] = ((iv >> 8) & 0xff) as u8;
}

function signExtI8(b: u8): i32 {
  let v: i32 = b as i32;
  return (v - 256) if v >= 128 else v;
}

function roundToI32(x: f32): i32 {
  return ((x + 0.5f32) as i32) if x >= (0.0f32) else ((x - 0.5f32) as i32);
}

// Quantize `numBlocks * 32` f32 values into Q8_0 blocks.
export function quantizeQ8_0(src: ptr<f32>, dst: ptr<u8>, numBlocks: i32): void {
  for (let b: i32 = 0; b < numBlocks; b += 1) {
    let sOff: i32 = b * QK_BLOCK;
    let dOff: i32 = b * Q8_0_BLOCK_BYTES;
    let amax: f32 = 0.0f32;
    for (let i: i32 = 0; i < QK_BLOCK; i += 1) {
      let av: f32 = absF32Q(src[sOff + i]);
      if (av > amax) amax = av;
    }
    let scale: f32 = amax / (127.0f32);
    let invScale: f32 = ((1.0f32) / scale) if scale != (0.0f32) else 0.0f32;
    writeU16Le(dst, dOff, f32ToF16(scale));
    for (let i: i32 = 0; i < QK_BLOCK; i += 1) {
      let q: i32 = roundToI32(src[sOff + i] * invScale);
      if (q > 127) q = 127;
      if (q < -128) q = -128;
      dst[dOff + 2 + i] = (q & 0xff) as u8;
    }
  }
}

export function dequantizeQ8_0(src: ptr<u8>, dst: ptr<f32>, numBlocks: i32): void {
  for (let b: i32 = 0; b < numBlocks; b += 1) {
    let sOff: i32 = b * Q8_0_BLOCK_BYTES;
    let dOff: i32 = b * QK_BLOCK;
    let scale: f32 = f16ToF32(readU16Le(src, sOff));
    for (let i: i32 = 0; i < QK_BLOCK; i += 1) {
      dst[dOff + i] = scale * (signExtI8(src[sOff + 2 + i]) as f32);
    }
  }
}

// Fused Q8_0 dequant-matmul: C[M, N] = A[M, K] @ W_q8[N, K]^T (K must be multiple of 32).
export function matmulQ8_0F32(
  a: ptr<f32>,
  wQ8: ptr<u8>,
  out: ptr<f32>,
  m: i32,
  n: i32,
  k: i32
): void {
  let blocksPerRow: i32 = k / QK_BLOCK;
  let rowBytes: i32 = blocksPerRow * Q8_0_BLOCK_BYTES;
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      let wRow: i32 = j * rowBytes;
      let acc: f32 = 0.0f32;
      for (let b: i32 = 0; b < blocksPerRow; b += 1) {
        let blkOff: i32 = wRow + b * Q8_0_BLOCK_BYTES;
        let scale: f32 = f16ToF32(readU16Le(wQ8, blkOff));
        let kBase: i32 = aRow + b * QK_BLOCK;
        let dot: f32 = 0.0f32;
        for (let t: i32 = 0; t < QK_BLOCK; t += 1) {
          dot = dot + a[kBase + t] * (signExtI8(wQ8[blkOff + 2 + t]) as f32);
        }
        acc = acc + dot * scale;
      }
      out[i * n + j] = acc;
    }
  }
}

// Quantize `numBlocks * 32` f32 values into Q4_0 blocks (ggml layout: lo nibble = [0..15], hi nibble = [16..31]).
export function quantizeQ4_0(src: ptr<f32>, dst: ptr<u8>, numBlocks: i32): void {
  for (let b: i32 = 0; b < numBlocks; b += 1) {
    let sOff: i32 = b * QK_BLOCK;
    let dOff: i32 = b * Q4_0_BLOCK_BYTES;
    let amax: f32 = 0.0f32;
    for (let i: i32 = 0; i < QK_BLOCK; i += 1) {
      let av: f32 = absF32Q(src[sOff + i]);
      if (av > amax) amax = av;
    }
    let scale: f32 = amax / (7.0f32);
    let invScale: f32 = ((1.0f32) / scale) if scale != (0.0f32) else 0.0f32;
    writeU16Le(dst, dOff, f32ToF16(scale));
    for (let i: i32 = 0; i < 16; i += 1) {
      let q0: i32 = roundToI32(src[sOff + i] * invScale) + 8;
      let q1: i32 = roundToI32(src[sOff + i + 16] * invScale) + 8;
      if (q0 < 0) q0 = 0;
      if (q0 > 15) q0 = 15;
      if (q1 < 0) q1 = 0;
      if (q1 > 15) q1 = 15;
      dst[dOff + 2 + i] = (q0 | (q1 << 4)) as u8;
    }
  }
}

export function dequantizeQ4_0(src: ptr<u8>, dst: ptr<f32>, numBlocks: i32): void {
  for (let b: i32 = 0; b < numBlocks; b += 1) {
    let sOff: i32 = b * Q4_0_BLOCK_BYTES;
    let dOff: i32 = b * QK_BLOCK;
    let scale: f32 = f16ToF32(readU16Le(src, sOff));
    for (let i: i32 = 0; i < 16; i += 1) {
      let byteVal: i32 = src[sOff + 2 + i] as i32;
      let q0: i32 = (byteVal & 0xf) - 8;
      let q1: i32 = ((byteVal >> 4) & 0xf) - 8;
      dst[dOff + i] = scale * (q0 as f32);
      dst[dOff + i + 16] = scale * (q1 as f32);
    }
  }
}

// Fused Q4_0 dequant-matmul: C[M, N] = A[M, K] @ W_q4[N, K]^T (K must be multiple of 32).
export function matmulQ4_0F32(
  a: ptr<f32>,
  wQ4: ptr<u8>,
  out: ptr<f32>,
  m: i32,
  n: i32,
  k: i32
): void {
  let blocksPerRow: i32 = k / QK_BLOCK;
  let rowBytes: i32 = blocksPerRow * Q4_0_BLOCK_BYTES;
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      let wRow: i32 = j * rowBytes;
      let acc: f32 = 0.0f32;
      for (let b: i32 = 0; b < blocksPerRow; b += 1) {
        let blkOff: i32 = wRow + b * Q4_0_BLOCK_BYTES;
        let scale: f32 = f16ToF32(readU16Le(wQ4, blkOff));
        let kBase: i32 = aRow + b * QK_BLOCK;
        let dot: f32 = 0.0f32;
        for (let t: i32 = 0; t < 16; t += 1) {
          let byteVal: i32 = wQ4[blkOff + 2 + t] as i32;
          let q0: i32 = (byteVal & 0xf) - 8;
          let q1: i32 = ((byteVal >> 4) & 0xf) - 8;
          dot = dot + a[kBase + t] * (q0 as f32) + a[kBase + t + 16] * (q1 as f32);
        }
        acc = acc + dot * scale;
      }
      out[i * n + j] = acc;
    }
  }
}

// ============================================================================
// Q4_K Super-Block Quantization (256 elems = 8 sub-blocks of 32)
// Layout (148 bytes/super-block):
//   [0..1]   f16 super-scale d
//   [2..3]   f16 super-min dmin
//   [4..11]  8 x u8 sub-block scale (0..63)
//   [12..19] 8 x u8 sub-block min (0..63)
//   [20..147] 128 x u8 packed 4-bit unsigned quants (lo = even, hi = odd)
// ============================================================================

export function quantizeQ4_K(src: ptr<f32>, dst: ptr<u8>, numSuperBlocks: i32): void {
  for (let sb: i32 = 0; sb < numSuperBlocks; sb += 1) {
    let sBase: i32 = sb * QK_K;
    let dBase: i32 = sb * Q4_K_BLOCK_BYTES;
    let maxSubScale: f32 = 0.0f32;
    let maxSubMin: f32 = 0.0f32;
    for (let sub: i32 = 0; sub < Q4_K_SUB_BLOCKS; sub += 1) {
      let off: i32 = sBase + sub * QK_BLOCK;
      let vmin: f32 = src[off];
      let vmax: f32 = src[off];
      for (let t: i32 = 1; t < QK_BLOCK; t += 1) {
        let v: f32 = src[off + t];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      let negMin: f32 = -vmin if vmin < (0.0f32) else 0.0f32;
      let effMax: f32 = vmax if vmax > (0.0f32) else 0.0f32;
      let sc: f32 = (effMax + negMin) / (15.0f32);
      if (sc > maxSubScale) maxSubScale = sc;
      if (negMin > maxSubMin) maxSubMin = negMin;
    }
    let d: f32 = maxSubScale / (63.0f32);
    let dmin: f32 = maxSubMin / (63.0f32);
    let dQ: f32 = f16ToF32(f32ToF16(d));
    let dminQ: f32 = f16ToF32(f32ToF16(dmin));
    writeU16Le(dst, dBase, f32ToF16(d));
    writeU16Le(dst, dBase + 2, f32ToF16(dmin));

    for (let sub: i32 = 0; sub < Q4_K_SUB_BLOCKS; sub += 1) {
      let off: i32 = sBase + sub * QK_BLOCK;
      let vmin: f32 = src[off];
      let vmax: f32 = src[off];
      for (let t: i32 = 1; t < QK_BLOCK; t += 1) {
        let v: f32 = src[off + t];
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      let negMin: f32 = -vmin if vmin < (0.0f32) else 0.0f32;
      let effMax: f32 = vmax if vmax > (0.0f32) else 0.0f32;
      let subSc: f32 = (effMax + negMin) / (15.0f32);
      let qsc: i32 = roundToI32(subSc / dQ) if dQ > (0.0f32) else 0;
      let qmin: i32 = roundToI32(negMin / dminQ) if dminQ > (0.0f32) else 0;
      if (qsc < 0) qsc = 0;
      if (qsc > 63) qsc = 63;
      if (qmin < 0) qmin = 0;
      if (qmin > 63) qmin = 63;
      dst[dBase + 4 + sub] = qsc as u8;
      dst[dBase + 12 + sub] = qmin as u8;

      let effSc: f32 = dQ * (qsc as f32);
      let effMin: f32 = dminQ * (qmin as f32);
      let invSc: f32 = ((1.0f32) / effSc) if effSc > (0.0f32) else 0.0f32;
      let qOff: i32 = dBase + 20 + sub * 16;
      for (let t: i32 = 0; t < 16; t += 1) {
        let q0: i32 = roundToI32((src[off + t * 2] + effMin) * invSc);
        let q1: i32 = roundToI32((src[off + t * 2 + 1] + effMin) * invSc);
        if (q0 < 0) q0 = 0;
        if (q0 > 15) q0 = 15;
        if (q1 < 0) q1 = 0;
        if (q1 > 15) q1 = 15;
        dst[qOff + t] = (q0 | (q1 << 4)) as u8;
      }
    }
  }
}

export function dequantizeQ4_K(src: ptr<u8>, dst: ptr<f32>, numSuperBlocks: i32): void {
  for (let sb: i32 = 0; sb < numSuperBlocks; sb += 1) {
    let sBase: i32 = sb * Q4_K_BLOCK_BYTES;
    let dBase: i32 = sb * QK_K;
    let d: f32 = f16ToF32(readU16Le(src, sBase));
    let dmin: f32 = f16ToF32(readU16Le(src, sBase + 2));
    for (let sub: i32 = 0; sub < Q4_K_SUB_BLOCKS; sub += 1) {
      let effSc: f32 = d * ((src[sBase + 4 + sub] as i32) as f32);
      let effMin: f32 = dmin * ((src[sBase + 12 + sub] as i32) as f32);
      let qOff: i32 = sBase + 20 + sub * 16;
      let oOff: i32 = dBase + sub * QK_BLOCK;
      for (let t: i32 = 0; t < 16; t += 1) {
        let bval: i32 = src[qOff + t] as i32;
        dst[oOff + t * 2] = effSc * ((bval & 0xf) as f32) - effMin;
        dst[oOff + t * 2 + 1] = effSc * (((bval >> 4) & 0xf) as f32) - effMin;
      }
    }
  }
}

export function matmulQ4_KF32(
  a: ptr<f32>,
  wQ4k: ptr<u8>,
  out: ptr<f32>,
  m: i32,
  n: i32,
  k: i32
): void {
  let sbPerRow: i32 = k / QK_K;
  let rowBytes: i32 = sbPerRow * Q4_K_BLOCK_BYTES;
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      let wRow: i32 = j * rowBytes;
      let acc: f32 = 0.0f32;
      for (let sb: i32 = 0; sb < sbPerRow; sb += 1) {
        let sBase: i32 = wRow + sb * Q4_K_BLOCK_BYTES;
        let d: f32 = f16ToF32(readU16Le(wQ4k, sBase));
        let dmin: f32 = f16ToF32(readU16Le(wQ4k, sBase + 2));
        for (let sub: i32 = 0; sub < Q4_K_SUB_BLOCKS; sub += 1) {
          let effSc: f32 = d * ((wQ4k[sBase + 4 + sub] as i32) as f32);
          let effMin: f32 = dmin * ((wQ4k[sBase + 12 + sub] as i32) as f32);
          let qOff: i32 = sBase + 20 + sub * 16;
          let kBase: i32 = aRow + sb * QK_K + sub * QK_BLOCK;
          let dot: f32 = 0.0f32;
          let aSum: f32 = 0.0f32;
          for (let t: i32 = 0; t < 16; t += 1) {
            let bval: i32 = wQ4k[qOff + t] as i32;
            let a0: f32 = a[kBase + t * 2];
            let a1: f32 = a[kBase + t * 2 + 1];
            dot = dot + a0 * ((bval & 0xf) as f32) + a1 * (((bval >> 4) & 0xf) as f32);
            aSum = aSum + a0 + a1;
          }
          acc = acc + effSc * dot - effMin * aSum;
        }
      }
      out[i * n + j] = acc;
    }
  }
}

// ============================================================================
// Symmetric Per-Row INT8 & FP8 E4M3 Quantization / MatMul
// ============================================================================

export function quantizeInt8PerRow(
  src: ptr<f32>,
  dstQ: ptr<u8>,
  scales: ptr<f32>,
  rows: i32,
  cols: i32
): void {
  for (let r: i32 = 0; r < rows; r += 1) {
    let base: i32 = r * cols;
    let amax: f32 = 0.0f32;
    for (let c: i32 = 0; c < cols; c += 1) {
      let av: f32 = absF32Q(src[base + c]);
      if (av > amax) amax = av;
    }
    let scale: f32 = amax / (127.0f32);
    let inv: f32 = ((1.0f32) / scale) if scale != (0.0f32) else 0.0f32;
    scales[r] = scale;
    for (let c: i32 = 0; c < cols; c += 1) {
      let q: i32 = roundToI32(src[base + c] * inv);
      if (q > 127) q = 127;
      if (q < -128) q = -128;
      dstQ[base + c] = (q & 0xff) as u8;
    }
  }
}

export function matmulInt8F32(
  a: ptr<f32>,
  wQ: ptr<u8>,
  wScales: ptr<f32>,
  out: ptr<f32>,
  m: i32,
  n: i32,
  k: i32
): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      let wRow: i32 = j * k;
      let dot: f32 = 0.0f32;
      for (let t: i32 = 0; t < k; t += 1) {
        dot = dot + a[aRow + t] * (signExtI8(wQ[wRow + t]) as f32);
      }
      out[i * n + j] = dot * wScales[j];
    }
  }
}

export function quantizeFp8E4m3(src: ptr<f32>, dst: ptr<u8>, count: i32): void {
  for (let i: i32 = 0; i < count; i += 1) {
    dst[i] = f32ToF8e4m3(src[i]);
  }
}

export function matmulFp8E4m3F32(
  a: ptr<f32>,
  wFp8: ptr<u8>,
  out: ptr<f32>,
  m: i32,
  n: i32,
  k: i32
): void {
  for (let i: i32 = 0; i < m; i += 1) {
    let aRow: i32 = i * k;
    for (let j: i32 = 0; j < n; j += 1) {
      let wRow: i32 = j * k;
      let acc: f32 = 0.0f32;
      for (let t: i32 = 0; t < k; t += 1) {
        acc = acc + a[aRow + t] * f8e4m3ToF32(wFp8[wRow + t]);
      }
      out[i * n + j] = acc;
    }
  }
}
