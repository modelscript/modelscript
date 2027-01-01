// SPDX-License-Identifier: AGPL-3.0-or-later
// Einstein summation helpers & reference runtime contractions (`@modelscript/std/tensor/einsum`).
// Pairs with the compiler's built-in `@einsum("ij,jk->ik", A, B)` tiled loop macro expansion.
import { alloc } from "../mem/arena";
import { String } from "../text/string";
import {
  Tensor,
  tensorIsValid,
  tensorNull,
  tensorScalar,
  tensorZeros,
} from "./tensor";

export const EINSUM_TILE_SIZE: i32 = 32;

function einShapeAt(t: Tensor, axis: i32): i32 {
  if (axis == 0) return t.s0;
  if (axis == 1) return t.s1;
  if (axis == 2) return t.s2;
  return t.s3;
}

function einStrideAt(t: Tensor, axis: i32): i32 {
  if (axis == 0) return t.st0;
  if (axis == 1) return t.st1;
  if (axis == 2) return t.st2;
  return t.st3;
}

function einIsLetter(b: i32): bool {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
}

function einIsSpace(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

// Tiled cache-friendly matrix multiplication: `ij,jk->ik` (C = A * B).
export function einsumMatmul(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank != 2 || b.rank != 2 || a.s1 != b.s0) return tensorNull();
  let m: i32 = a.s0;
  let kDim: i32 = a.s1;
  let n: i32 = b.s1;
  let c = tensorZeros(2, m, n, 1, 1);
  let tile: i32 = EINSUM_TILE_SIZE;
  unsafe {
    let ap = a.data;
    let bp = b.data;
    let cp = c.data;
    for (let ii: i32 = 0; ii < m; ii += tile) {
      let iEnd: i32 = (ii + tile) if (ii + tile < m) else m;
      for (let kk: i32 = 0; kk < kDim; kk += tile) {
        let kEnd: i32 = (kk + tile) if (kk + tile < kDim) else kDim;
        for (let jj: i32 = 0; jj < n; jj += tile) {
          let jEnd: i32 = (jj + tile) if (jj + tile < n) else n;
          for (let i: i32 = ii; i < iEnd; i += 1) {
            let aRowOff: i32 = i * a.st0;
            let cRowOff: i32 = i * c.st0;
            for (let k: i32 = kk; k < kEnd; k += 1) {
              let av: f64 = ap[aRowOff + k * a.st1];
              let bRowOff: i32 = k * b.st0;
              for (let j: i32 = jj; j < jEnd; j += 1) {
                let cIdx: i32 = cRowOff + j * c.st1;
                cp[cIdx] = cp[cIdx] + av * bp[bRowOff + j * b.st1];
              }
            }
          }
        }
      }
    }
  }
  return c;
}

// Tiled cache-friendly transpose-B matrix multiplication: `ij,kj->ik` (C = A * B^T).
export function einsumMatmulTransB(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank != 2 || b.rank != 2 || a.s1 != b.s1) return tensorNull();
  let m: i32 = a.s0;
  let kDim: i32 = a.s1;
  let n: i32 = b.s0;
  let c = tensorZeros(2, m, n, 1, 1);
  let tile: i32 = EINSUM_TILE_SIZE;
  unsafe {
    let ap = a.data;
    let bp = b.data;
    let cp = c.data;
    for (let ii: i32 = 0; ii < m; ii += tile) {
      let iEnd: i32 = (ii + tile) if (ii + tile < m) else m;
      for (let jj: i32 = 0; jj < n; jj += tile) {
        let jEnd: i32 = (jj + tile) if (jj + tile < n) else n;
        for (let kk: i32 = 0; kk < kDim; kk += tile) {
          let kEnd: i32 = (kk + tile) if (kk + tile < kDim) else kDim;
          for (let i: i32 = ii; i < iEnd; i += 1) {
            let aRowOff: i32 = i * a.st0;
            let cRowOff: i32 = i * c.st0;
            for (let j: i32 = jj; j < jEnd; j += 1) {
              let bRowOff: i32 = j * b.st0;
              let acc: f64 = 0.0;
              for (let k: i32 = kk; k < kEnd; k += 1) {
                acc = acc + ap[aRowOff + k * a.st1] * bp[bRowOff + k * b.st1];
              }
              let cIdx: i32 = cRowOff + j * c.st1;
              cp[cIdx] = cp[cIdx] + acc;
            }
          }
        }
      }
    }
  }
  return c;
}

// Tiled cache-friendly transpose-A matrix multiplication: `ji,jk->ik` (C = A^T * B).
export function einsumMatmulTransA(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank != 2 || b.rank != 2 || a.s0 != b.s0) return tensorNull();
  let m: i32 = a.s1;
  let kDim: i32 = a.s0;
  let n: i32 = b.s1;
  let c = tensorZeros(2, m, n, 1, 1);
  let tile: i32 = EINSUM_TILE_SIZE;
  unsafe {
    let ap = a.data;
    let bp = b.data;
    let cp = c.data;
    for (let ii: i32 = 0; ii < m; ii += tile) {
      let iEnd: i32 = (ii + tile) if (ii + tile < m) else m;
      for (let kk: i32 = 0; kk < kDim; kk += tile) {
        let kEnd: i32 = (kk + tile) if (kk + tile < kDim) else kDim;
        for (let jj: i32 = 0; jj < n; jj += tile) {
          let jEnd: i32 = (jj + tile) if (jj + tile < n) else n;
          for (let i: i32 = ii; i < iEnd; i += 1) {
            let cRowOff: i32 = i * c.st0;
            for (let k: i32 = kk; k < kEnd; k += 1) {
              let av: f64 = ap[k * a.st0 + i * a.st1];
              let bRowOff: i32 = k * b.st0;
              for (let j: i32 = jj; j < jEnd; j += 1) {
                let cIdx: i32 = cRowOff + j * c.st1;
                cp[cIdx] = cp[cIdx] + av * bp[bRowOff + j * b.st1];
              }
            }
          }
        }
      }
    }
  }
  return c;
}

// Outer product: `i,j->ij`.
export function einsumOuter(a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  if (a.rank != 1 || b.rank != 1) return tensorNull();
  let m: i32 = a.s0;
  let n: i32 = b.s0;
  let c = tensorZeros(2, m, n, 1, 1);
  unsafe {
    let ap = a.data;
    let bp = b.data;
    let cp = c.data;
    for (let i: i32 = 0; i < m; i += 1) {
      let av: f64 = ap[i * a.st0];
      let cRowOff: i32 = i * c.st0;
      for (let j: i32 = 0; j < n; j += 1) {
        cp[cRowOff + j * c.st1] = av * bp[j * b.st0];
      }
    }
  }
  return c;
}

// Inner (dot) product: `i,i->`.
export function einsumDot(a: Tensor, b: Tensor): f64 {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return 0.0;
  if (a.rank != 1 || b.rank != 1 || a.s0 != b.s0) return 0.0;
  let n: i32 = a.s0;
  let acc: f64 = 0.0;
  unsafe {
    let ap = a.data;
    let bp = b.data;
    for (let i: i32 = 0; i < n; i += 1) {
      acc = acc + ap[i * a.st0] * bp[i * b.st0];
    }
  }
  return acc;
}

// Matrix trace: `ii->`.
export function einsumTrace(a: Tensor): f64 {
  if (!tensorIsValid(a) || a.rank != 2 || a.s0 != a.s1) return 0.0;
  let n: i32 = a.s0;
  let acc: f64 = 0.0;
  unsafe {
    let ap = a.data;
    let step: i32 = a.st0 + a.st1;
    for (let i: i32 = 0; i < n; i += 1) {
      acc = acc + ap[i * step];
    }
  }
  return acc;
}

// Matrix transpose: `ij->ji`.
export function einsumTranspose(a: Tensor): Tensor {
  if (!tensorIsValid(a) || a.rank != 2) return tensorNull();
  let m: i32 = a.s0;
  let n: i32 = a.s1;
  let c = tensorZeros(2, n, m, 1, 1);
  unsafe {
    let ap = a.data;
    let cp = c.data;
    for (let i: i32 = 0; i < m; i += 1) {
      let aRowOff: i32 = i * a.st0;
      for (let j: i32 = 0; j < n; j += 1) {
        cp[j * c.st0 + i * c.st1] = ap[aRowOff + j * a.st1];
      }
    }
  }
  return c;
}

function einParseSpec(
  spec: String,
  maxInputs: i32,
  inChars: i32*,
  inRank: i32*,
  outChars: i32*,
  outRankPtr: i32*,
  numInputsPtr: i32*
): bool {
  let len: i32 = spec.len as i32;
  let arrowPos: i32 = -1;
  unsafe {
    let sp = spec.data;
    let i: i32 = 0;
    while (i < len - 1) {
      if ((sp[i] as i32) == 45 && (sp[i + 1] as i32) == 62) {
        if (arrowPos >= 0) return false;
        arrowPos = i;
        i += 2;
        continue;
      }
      i += 1;
    }
    let lhsEnd: i32 = arrowPos if arrowPos >= 0 else len;
    let k: i32 = 0;
    while (k < maxInputs) {
      inRank[k] = 0;
      k += 1;
    }
    let curT: i32 = 0;
    let nIn: i32 = 1;
    i = 0;
    while (i < lhsEnd) {
      let b: i32 = sp[i] as i32;
      if (einIsSpace(b)) { i += 1; continue; }
      if (b == 44) {
        curT += 1;
        nIn += 1;
        if (nIn > maxInputs) return false;
        i += 1;
        continue;
      }
      if (!einIsLetter(b)) return false;
      let r: i32 = inRank[curT];
      if (r >= 4) return false;
      inChars[curT * 4 + r] = b;
      inRank[curT] = r + 1;
      i += 1;
    }
    numInputsPtr[0] = nIn;

    let oRank: i32 = 0;
    if (arrowPos >= 0) {
      i = arrowPos + 2;
      while (i < len) {
        let b: i32 = sp[i] as i32;
        if (einIsSpace(b)) { i += 1; continue; }
        if (!einIsLetter(b)) return false;
        // Reject duplicate output index.
        let d: i32 = 0;
        while (d < oRank) {
          if (outChars[d] == b) return false;
          d += 1;
        }
        // Reject output index not present in any input.
        let found: bool = false;
        let t: i32 = 0;
        while (t < nIn) {
          let ax: i32 = 0;
          while (ax < inRank[t]) {
            if (inChars[t * 4 + ax] == b) { found = true; break; }
            ax += 1;
          }
          if (found) break;
          t += 1;
        }
        if (!found || oRank >= 4) return false;
        outChars[oRank] = b;
        oRank += 1;
        i += 1;
      }
    } else {
      // Implicit mode: unique indices appearing exactly once, sorted alphabetically.
      let seen = alloc(32) as i32*;
      let counts = alloc(32) as i32*;
      let nSeen: i32 = 0;
      let t: i32 = 0;
      while (t < nIn) {
        let ax: i32 = 0;
        while (ax < inRank[t]) {
          let ch: i32 = inChars[t * 4 + ax];
          let pos: i32 = -1;
          let u: i32 = 0;
          while (u < nSeen) {
            if (seen[u] == ch) { pos = u; break; }
            u += 1;
          }
          if (pos >= 0) {
            counts[pos] = counts[pos] + 1;
          } else {
            if (nSeen >= 8) return false;
            seen[nSeen] = ch;
            counts[nSeen] = 1;
            nSeen += 1;
          }
          ax += 1;
        }
        t += 1;
      }
      let u: i32 = 0;
      while (u < nSeen) {
        if (counts[u] == 1) {
          if (oRank >= 4) return false;
          outChars[oRank] = seen[u];
          oRank += 1;
        }
        u += 1;
      }
      let s: i32 = 1;
      while (s < oRank) {
        let key: i32 = outChars[s];
        let j: i32 = s - 1;
        while (j >= 0 && outChars[j] > key) {
          outChars[j + 1] = outChars[j];
          j -= 1;
        }
        outChars[j + 1] = key;
        s += 1;
      }
    }
    outRankPtr[0] = oRank;
  }
  return true;
}

// Validates a 2-operand Einstein subscript specification against tensor ranks and shared axis sizes.
export function einsumValidateSpec2(spec: String, a: Tensor, b: Tensor): bool {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return false;
  let inChars: i32* = 0 as i32*;
  let inRank: i32* = 0 as i32*;
  let outChars: i32* = 0 as i32*;
  let outRankBuf: i32* = 0 as i32*;
  let numInBuf: i32* = 0 as i32*;
  unsafe {
    inChars = alloc(32) as i32*;
    inRank = alloc(8) as i32*;
    outChars = alloc(16) as i32*;
    outRankBuf = alloc(4) as i32*;
    numInBuf = alloc(4) as i32*;
  }
  if (!einParseSpec(spec, 2, inChars, inRank, outChars, outRankBuf, numInBuf)) return false;
  unsafe {
    if (numInBuf[0] != 2) return false;
    if (inRank[0] != a.rank || inRank[1] != b.rank) return false;
    let i0: i32 = 0;
    while (i0 < inRank[0]) {
      let c0: i32 = inChars[i0];
      let d0: i32 = einShapeAt(a, i0);
      let j0: i32 = i0 + 1;
      while (j0 < inRank[0]) {
        if (inChars[j0] == c0 && einShapeAt(a, j0) != d0) return false;
        j0 += 1;
      }
      let j1: i32 = 0;
      while (j1 < inRank[1]) {
        if (inChars[4 + j1] == c0 && einShapeAt(b, j1) != d0) return false;
        j1 += 1;
      }
      i0 += 1;
    }
    let i1: i32 = 0;
    while (i1 < inRank[1]) {
      let c1: i32 = inChars[4 + i1];
      let d1: i32 = einShapeAt(b, i1);
      let j1: i32 = i1 + 1;
      while (j1 < inRank[1]) {
        if (inChars[4 + j1] == c1 && einShapeAt(b, j1) != d1) return false;
        j1 += 1;
      }
      i1 += 1;
    }
  }
  return true;
}

// General runtime 1-operand contraction (trace, diagonal, transpose, sum, axis sums).
export function einsumContract1(spec: String, a: Tensor): Tensor {
  if (!tensorIsValid(a)) return tensorNull();
  let inChars: i32* = 0 as i32*;
  let inRank: i32* = 0 as i32*;
  let outChars: i32* = 0 as i32*;
  let outRankBuf: i32* = 0 as i32*;
  let numInBuf: i32* = 0 as i32*;
  unsafe {
    inChars = alloc(16) as i32*;
    inRank = alloc(4) as i32*;
    outChars = alloc(16) as i32*;
    outRankBuf = alloc(4) as i32*;
    numInBuf = alloc(4) as i32*;
  }
  if (!einParseSpec(spec, 1, inChars, inRank, outChars, outRankBuf, numInBuf)) return tensorNull();
  unsafe {
    if (numInBuf[0] != 1 || inRank[0] != a.rank) return tensorNull();
    let rA: i32 = inRank[0];
    let oRank: i32 = outRankBuf[0];

    let allChars = alloc(32) as i32*;
    let allDims = alloc(32) as i32*;
    let numAll: i32 = 0;
    for (let ax: i32 = 0; ax < rA; ax += 1) {
      let ch: i32 = inChars[ax];
      let d: i32 = einShapeAt(a, ax);
      let found: i32 = -1;
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == ch) { found = u; break; }
      }
      if (found >= 0) {
        if (allDims[found] != d) return tensorNull();
      } else {
        allChars[numAll] = ch;
        allDims[numAll] = d;
        numAll += 1;
      }
    }

    let outDims = alloc(16) as i32*;
    let outSlots = alloc(16) as i32*;
    for (let o: i32 = 0; o < oRank; o += 1) {
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == outChars[o]) {
          outSlots[o] = u;
          outDims[o] = allDims[u];
          break;
        }
      }
    }
    let out: Tensor = tensorZeros(
      oRank,
      outDims[0] if oRank > 0 else 1,
      outDims[1] if oRank > 1 else 1,
      outDims[2] if oRank > 2 else 1,
      outDims[3] if oRank > 3 else 1
    );

    let aSlot = alloc(16) as i32*;
    for (let ax: i32 = 0; ax < rA; ax += 1) {
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == inChars[ax]) { aSlot[ax] = u; break; }
      }
    }

    let total: i32 = 1;
    for (let u: i32 = 0; u < numAll; u += 1) total = total * allDims[u];
    let idx = alloc(32) as i32*;
    let scalarAcc: f64 = 0.0;
    for (let lin: i32 = 0; lin < total; lin += 1) {
      let rem: i32 = lin;
      for (let u: i32 = numAll - 1; u >= 0; u -= 1) {
        let d: i32 = allDims[u];
        idx[u] = rem % d;
        rem = rem / d;
      }
      let aOff: i32 = 0;
      for (let ax: i32 = 0; ax < rA; ax += 1) aOff = aOff + idx[aSlot[ax]] * einStrideAt(a, ax);
      let av: f64 = a.data[aOff];
      if (oRank == 0) {
        scalarAcc = scalarAcc + av;
      } else {
        let oOff: i32 = 0;
        for (let o: i32 = 0; o < oRank; o += 1) oOff = oOff + idx[outSlots[o]] * einStrideAt(out, o);
        out.data[oOff] = out.data[oOff] + av;
      }
    }
    if (oRank == 0) return tensorScalar(scalarAcc);
    return out;
  }
}

// General runtime 2-operand Einstein contraction (supports rank 0..4, explicit or implicit mode).
export function einsumContract(spec: String, a: Tensor, b: Tensor): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b)) return tensorNull();
  let inChars: i32* = 0 as i32*;
  let inRank: i32* = 0 as i32*;
  let outChars: i32* = 0 as i32*;
  let outRankBuf: i32* = 0 as i32*;
  let numInBuf: i32* = 0 as i32*;
  unsafe {
    inChars = alloc(32) as i32*;
    inRank = alloc(8) as i32*;
    outChars = alloc(16) as i32*;
    outRankBuf = alloc(4) as i32*;
    numInBuf = alloc(4) as i32*;
  }
  if (!einParseSpec(spec, 2, inChars, inRank, outChars, outRankBuf, numInBuf)) return tensorNull();
  unsafe {
    if (numInBuf[0] != 2 || inRank[0] != a.rank || inRank[1] != b.rank) return tensorNull();
    let rA: i32 = inRank[0];
    let rB: i32 = inRank[1];
    let oRank: i32 = outRankBuf[0];

    let allChars = alloc(64) as i32*;
    let allDims = alloc(64) as i32*;
    let numAll: i32 = 0;
    for (let ax: i32 = 0; ax < rA; ax += 1) {
      let ch: i32 = inChars[ax];
      let d: i32 = einShapeAt(a, ax);
      let found: i32 = -1;
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == ch) { found = u; break; }
      }
      if (found >= 0) {
        if (allDims[found] != d) return tensorNull();
      } else {
        allChars[numAll] = ch;
        allDims[numAll] = d;
        numAll += 1;
      }
    }
    for (let bx: i32 = 0; bx < rB; bx += 1) {
      let ch: i32 = inChars[4 + bx];
      let d: i32 = einShapeAt(b, bx);
      let found: i32 = -1;
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == ch) { found = u; break; }
      }
      if (found >= 0) {
        if (allDims[found] != d) return tensorNull();
      } else {
        allChars[numAll] = ch;
        allDims[numAll] = d;
        numAll += 1;
      }
    }

    // Fast paths for common 2D/1D contractions.
    if (spec.equals("ij,jk->ik")) return einsumMatmul(a, b);
    if (spec.equals("ij,kj->ik")) return einsumMatmulTransB(a, b);
    if (spec.equals("ji,jk->ik")) return einsumMatmulTransA(a, b);
    if (spec.equals("i,j->ij")) return einsumOuter(a, b);
    if (spec.equals("i,i->")) return tensorScalar(einsumDot(a, b));

    let outDims = alloc(16) as i32*;
    let outSlots = alloc(16) as i32*;
    for (let o: i32 = 0; o < oRank; o += 1) {
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == outChars[o]) {
          outSlots[o] = u;
          outDims[o] = allDims[u];
          break;
        }
      }
    }
    let out: Tensor = tensorZeros(
      oRank,
      outDims[0] if oRank > 0 else 1,
      outDims[1] if oRank > 1 else 1,
      outDims[2] if oRank > 2 else 1,
      outDims[3] if oRank > 3 else 1
    );

    let aSlot = alloc(16) as i32*;
    let bSlot = alloc(16) as i32*;
    for (let ax: i32 = 0; ax < rA; ax += 1) {
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == inChars[ax]) { aSlot[ax] = u; break; }
      }
    }
    for (let bx: i32 = 0; bx < rB; bx += 1) {
      for (let u: i32 = 0; u < numAll; u += 1) {
        if (allChars[u] == inChars[4 + bx]) { bSlot[bx] = u; break; }
      }
    }

    let total: i32 = 1;
    for (let u: i32 = 0; u < numAll; u += 1) total = total * allDims[u];
    let idx = alloc(64) as i32*;
    let scalarAcc: f64 = 0.0;
    for (let lin: i32 = 0; lin < total; lin += 1) {
      let rem: i32 = lin;
      for (let u: i32 = numAll - 1; u >= 0; u -= 1) {
        let d: i32 = allDims[u];
        idx[u] = rem % d;
        rem = rem / d;
      }
      let aVal: f64 = a.scalarVal if rA == 0 else a.data[(
        (idx[aSlot[0]] * a.st0 if rA > 0 else 0) +
        (idx[aSlot[1]] * a.st1 if rA > 1 else 0) +
        (idx[aSlot[2]] * a.st2 if rA > 2 else 0) +
        (idx[aSlot[3]] * a.st3 if rA > 3 else 0)
      )];
      let bVal: f64 = b.scalarVal if rB == 0 else b.data[(
        (idx[bSlot[0]] * b.st0 if rB > 0 else 0) +
        (idx[bSlot[1]] * b.st1 if rB > 1 else 0) +
        (idx[bSlot[2]] * b.st2 if rB > 2 else 0) +
        (idx[bSlot[3]] * b.st3 if rB > 3 else 0)
      )];
      let prod: f64 = aVal * bVal;
      if (oRank == 0) {
        scalarAcc = scalarAcc + prod;
      } else {
        let oOff: i32 = 0;
        for (let o: i32 = 0; o < oRank; o += 1) oOff = oOff + idx[outSlots[o]] * einStrideAt(out, o);
        out.data[oOff] = out.data[oOff] + prod;
      }
    }
    if (oRank == 0) return tensorScalar(scalarAcc);
    return out;
  }
}

// Convenience 2D / 2-operand Einstein contraction alias.
export function einsum2d(spec: String, a: Tensor, b: Tensor): Tensor {
  return einsumContract(spec, a, b);
}
