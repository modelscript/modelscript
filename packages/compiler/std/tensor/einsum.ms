// SPDX-License-Identifier: AGPL-3.0-or-later
// Einstein Summation (einsum) over zero-copy TensorF32 views (L3, zero stage0 deps).
// Supports unary ops ("ij->ji", "ii->", "ij->i", "ij->j") and binary contractions
// ("ij,jk->ik", "bij,bjk->bik", "bshd,bthd->bhst", "bhst,bthd->bshd", "i,i->", "i,j->ij",
// plus a general multi-index contraction engine for arbitrary valid subscript strings).

import { stdAlloc } from "../alloc/arena";
import {
  TensorF32,
  tf32Data,
  tf32Dim,
  tf32FromPtrDims,
  tf32GetAt,
  tf32Stride,
} from "./tensor-generic";

function strByteEq(a: ptr<u8>, aLen: i32, b: ptr<u8>, bLen: i32): bool {
  if (aLen != bLen) return false;
  for (let i: i32 = 0; i < aLen; i += 1) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

function findChar(s: ptr<u8>, start: i32, end: i32, ch: i32): i32 {
  for (let i: i32 = start; i < end; i += 1) {
    if ((s[i] as i32) == ch) return i;
  }
  return -1;
}

function findSymIdx(syms: ptr<i32>, count: i32, ch: i32): i32 {
  for (let i: i32 = 0; i < count; i += 1) {
    if (syms[i] == ch) return i;
  }
  return -1;
}

// Validate an einsum specification string; returns 1 if valid, 0 otherwise.
export function einsumValidateSpec(spec: ptr<u8>, specLen: i32, rankA: i32, rankB: i32): i32 {
  let arrow: i32 = findChar(spec, 0, specLen, 45); // '-'
  if (arrow < 0 || arrow + 1 >= specLen || (spec[arrow + 1] as i32) != 62) return 0; // '>'
  let comma: i32 = findChar(spec, 0, arrow, 44); // ','
  if (rankB < 0) {
    if (comma >= 0) return 0;
    return 1 if arrow == rankA else 0;
  }
  if (comma < 0) return 0;
  let lenA: i32 = comma;
  let lenB: i32 = arrow - comma - 1;
  return 1 if (lenA == rankA && lenB == rankB) else 0;
}

// Unary einsum: supports transpose, trace, diagonal, and arbitrary axis reductions.
export function einsum1F32(spec: ptr<u8>, specLen: i32, a: TensorF32): TensorF32 {
  let arrow: i32 = findChar(spec, 0, specLen, 45);
  if (arrow < 0 || arrow + 1 >= specLen || (spec[arrow + 1] as i32) != 62) {
    let one: ptr<i32> = stdAlloc(4) as ptr<i32>;
    one[0] = 1;
    let z: ptr<f32> = stdAlloc(4) as ptr<f32>;
    z[0] = 0.0f32;
    return tf32FromPtrDims(z, 1, one);
  }
  let inLen: i32 = arrow;
  let outStart: i32 = arrow + 2;
  let outLen: i32 = specLen - outStart;

  // Build unique symbol table
  let maxSyms: i32 = inLen + outLen + 1;
  let syms: ptr<i32> = stdAlloc(maxSyms * 4) as ptr<i32>;
  let extents: ptr<i32> = stdAlloc(maxSyms * 4) as ptr<i32>;
  let nSyms: i32 = 0;
  for (let i: i32 = 0; i < inLen; i += 1) {
    let ch: i32 = spec[i] as i32;
    let idx: i32 = findSymIdx(syms, nSyms, ch);
    if (idx < 0) {
      syms[nSyms] = ch;
      extents[nSyms] = tf32Dim(a, i);
      nSyms += 1;
    }
  }

  let outRank: i32 = outLen if outLen > 0 else 1;
  let outDims: ptr<i32> = stdAlloc(outRank * 4) as ptr<i32>;
  let outTotal: i32 = 1;
  if (outLen == 0) {
    outDims[0] = 1;
  } else {
    for (let i: i32 = 0; i < outLen; i += 1) {
      let sIdx: i32 = findSymIdx(syms, nSyms, spec[outStart + i] as i32);
      let d: i32 = extents[sIdx] if sIdx >= 0 else 1;
      outDims[i] = d;
      outTotal = outTotal * d;
    }
  }

  let outData: ptr<f32> = stdAlloc((outTotal if outTotal > 0 else 1) * 4) as ptr<f32>;
  for (let i: i32 = 0; i < outTotal; i += 1) outData[i] = 0.0f32;

  let totalIter: i32 = 1;
  for (let i: i32 = 0; i < nSyms; i += 1) totalIter = totalIter * extents[i];
  let symVals: ptr<i32> = stdAlloc((nSyms if nSyms > 0 else 1) * 4) as ptr<i32>;
  let aCoords: ptr<i32> = stdAlloc((a.rank if a.rank > 0 else 1) * 4) as ptr<i32>;

  for (let it: i32 = 0; it < totalIter; it += 1) {
    let rem: i32 = it;
    for (let s: i32 = nSyms - 1; s >= 0; s -= 1) {
      symVals[s] = rem % extents[s];
      rem = rem / extents[s];
    }
    for (let i: i32 = 0; i < a.rank; i += 1) {
      let si: i32 = findSymIdx(syms, nSyms, spec[i] as i32);
      aCoords[i] = symVals[si];
    }
    let outIdx: i32 = 0;
    for (let i: i32 = 0; i < outLen; i += 1) {
      let si: i32 = findSymIdx(syms, nSyms, spec[outStart + i] as i32);
      outIdx = outIdx * outDims[i] + symVals[si];
    }
    outData[outIdx] = outData[outIdx] + tf32GetAt(a, aCoords);
  }
  return tf32FromPtrDims(outData, outRank, outDims);
}

// Binary einsum: fast paths for common ML contractions + general contraction fallback.
export function einsum2F32(spec: ptr<u8>, specLen: i32, a: TensorF32, b: TensorF32): TensorF32 {
  let arrow: i32 = findChar(spec, 0, specLen, 45);
  let comma: i32 = findChar(spec, 0, arrow if arrow > 0 else specLen, 44);
  if (arrow < 0 || comma < 0 || arrow + 1 >= specLen || (spec[arrow + 1] as i32) != 62) {
    let one: ptr<i32> = stdAlloc(4) as ptr<i32>;
    one[0] = 1;
    let z: ptr<f32> = stdAlloc(4) as ptr<f32>;
    z[0] = 0.0f32;
    return tf32FromPtrDims(z, 1, one);
  }
  let aLen: i32 = comma;
  let bStart: i32 = comma + 1;
  let bLen: i32 = arrow - bStart;
  let outStart: i32 = arrow + 2;
  let outLen: i32 = specLen - outStart;

  // Fast path: "ij,jk->ik"
  if (strByteEq(spec, specLen, "ij,jk->ik" as ptr<u8>, 9)) {
    let m: i32 = tf32Dim(a, 0);
    let k: i32 = tf32Dim(a, 1);
    let n: i32 = tf32Dim(b, 1);
    let outDims: ptr<i32> = stdAlloc(8) as ptr<i32>;
    outDims[0] = m; outDims[1] = n;
    let outData: ptr<f32> = stdAlloc((m * n if m * n > 0 else 1) * 4) as ptr<f32>;
    let pa: ptr<f32> = tf32Data(a);
    let pb: ptr<f32> = tf32Data(b);
    let aS0: i32 = tf32Stride(a, 0); let aS1: i32 = tf32Stride(a, 1);
    let bS0: i32 = tf32Stride(b, 0); let bS1: i32 = tf32Stride(b, 1);
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let acc: f32 = 0.0f32;
        for (let p: i32 = 0; p < k; p += 1) {
          acc = acc + pa[a.offset + i * aS0 + p * aS1] * pb[b.offset + p * bS0 + j * bS1];
        }
        outData[i * n + j] = acc;
      }
    }
    return tf32FromPtrDims(outData, 2, outDims);
  }

  // Fast path: "bshd,bthd->bhst" (multi-head attention scores)
  if (strByteEq(spec, specLen, "bshd,bthd->bhst" as ptr<u8>, 15)) {
    let bs: i32 = tf32Dim(a, 0);
    let sq: i32 = tf32Dim(a, 1);
    let nh: i32 = tf32Dim(a, 2);
    let hd: i32 = tf32Dim(a, 3);
    let sk: i32 = tf32Dim(b, 1);
    let outDims: ptr<i32> = stdAlloc(16) as ptr<i32>;
    outDims[0] = bs; outDims[1] = nh; outDims[2] = sq; outDims[3] = sk;
    let total: i32 = bs * nh * sq * sk;
    let outData: ptr<f32> = stdAlloc((total if total > 0 else 1) * 4) as ptr<f32>;
    let pa: ptr<f32> = tf32Data(a);
    let pb: ptr<f32> = tf32Data(b);
    let a0: i32 = tf32Stride(a, 0); let a1: i32 = tf32Stride(a, 1); let a2: i32 = tf32Stride(a, 2); let a3: i32 = tf32Stride(a, 3);
    let b0: i32 = tf32Stride(b, 0); let b1: i32 = tf32Stride(b, 1); let b2: i32 = tf32Stride(b, 2); let b3: i32 = tf32Stride(b, 3);
    for (let bi: i32 = 0; bi < bs; bi += 1) {
      for (let h: i32 = 0; h < nh; h += 1) {
        for (let s: i32 = 0; s < sq; s += 1) {
          for (let t: i32 = 0; t < sk; t += 1) {
            let acc: f32 = 0.0f32;
            for (let d: i32 = 0; d < hd; d += 1) {
              acc = acc + pa[a.offset + bi * a0 + s * a1 + h * a2 + d * a3] * pb[b.offset + bi * b0 + t * b1 + h * b2 + d * b3];
            }
            outData[((bi * nh + h) * sq + s) * sk + t] = acc;
          }
        }
      }
    }
    return tf32FromPtrDims(outData, 4, outDims);
  }

  // General Einstein contraction engine
  let maxSyms: i32 = aLen + bLen + outLen + 1;
  let syms: ptr<i32> = stdAlloc(maxSyms * 4) as ptr<i32>;
  let extents: ptr<i32> = stdAlloc(maxSyms * 4) as ptr<i32>;
  let nSyms: i32 = 0;
  for (let i: i32 = 0; i < aLen; i += 1) {
    let ch: i32 = spec[i] as i32;
    if (findSymIdx(syms, nSyms, ch) < 0) {
      syms[nSyms] = ch;
      extents[nSyms] = tf32Dim(a, i);
      nSyms += 1;
    }
  }
  for (let i: i32 = 0; i < bLen; i += 1) {
    let ch: i32 = spec[bStart + i] as i32;
    if (findSymIdx(syms, nSyms, ch) < 0) {
      syms[nSyms] = ch;
      extents[nSyms] = tf32Dim(b, i);
      nSyms += 1;
    }
  }

  let outRank: i32 = outLen if outLen > 0 else 1;
  let outDims: ptr<i32> = stdAlloc(outRank * 4) as ptr<i32>;
  let outTotal: i32 = 1;
  if (outLen == 0) {
    outDims[0] = 1;
  } else {
    for (let i: i32 = 0; i < outLen; i += 1) {
      let si: i32 = findSymIdx(syms, nSyms, spec[outStart + i] as i32);
      let d: i32 = extents[si] if si >= 0 else 1;
      outDims[i] = d;
      outTotal = outTotal * d;
    }
  }

  let outData: ptr<f32> = stdAlloc((outTotal if outTotal > 0 else 1) * 4) as ptr<f32>;
  for (let i: i32 = 0; i < outTotal; i += 1) outData[i] = 0.0f32;

  let totalIter: i32 = 1;
  for (let i: i32 = 0; i < nSyms; i += 1) totalIter = totalIter * extents[i];
  let symVals: ptr<i32> = stdAlloc((nSyms if nSyms > 0 else 1) * 4) as ptr<i32>;
  let aCoords: ptr<i32> = stdAlloc((a.rank if a.rank > 0 else 1) * 4) as ptr<i32>;
  let bCoords: ptr<i32> = stdAlloc((b.rank if b.rank > 0 else 1) * 4) as ptr<i32>;

  for (let it: i32 = 0; it < totalIter; it += 1) {
    let rem: i32 = it;
    for (let s: i32 = nSyms - 1; s >= 0; s -= 1) {
      symVals[s] = rem % extents[s];
      rem = rem / extents[s];
    }
    for (let i: i32 = 0; i < aLen; i += 1) {
      aCoords[i] = symVals[findSymIdx(syms, nSyms, spec[i] as i32)];
    }
    for (let i: i32 = 0; i < bLen; i += 1) {
      bCoords[i] = symVals[findSymIdx(syms, nSyms, spec[bStart + i] as i32)];
    }
    let outIdx: i32 = 0;
    for (let i: i32 = 0; i < outLen; i += 1) {
      outIdx = outIdx * outDims[i] + symVals[findSymIdx(syms, nSyms, spec[outStart + i] as i32)];
    }
    outData[outIdx] = outData[outIdx] + tf32GetAt(a, aCoords) * tf32GetAt(b, bCoords);
  }
  return tf32FromPtrDims(outData, outRank, outDims);
}
