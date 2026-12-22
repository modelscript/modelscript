// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Sparse Shift-Invert Implicitly Restarted Arnoldi Modal Solver:
// Computes dominant electromechanical eigenvalues of large-scale DAE systems
//   dx/dt = f(x, y),  0 = g(x, y)
// without forming the dense Schur complement A_red = f_x - f_y * g_y^-1 * g_x.
// Instead applies w = (A_red - sigma * I)^-1 * v via a sparse block LU solve:
//   [ f_x - sigma * I   f_y ] [ w ]   [ v ]
//   [      g_x          g_y ] [ u ] = [ 0 ]
// Wired onto `core/math`, `mem/arena`, `math/sparse`, and `math/sparse-lu`.

import { TAU, abs, isFinite, max, sin, sqrt } from "../../core/math";
import { alloc, arenaInit, arenaMark, arenaReset, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { CsrMatrix } from "../../math/sparse";
import { SparseLuFactor, SparseLuSymbolic, sparseLuFactorCsr, sparseLuSolve, sparseLuSolveCsr, sparseLuSymbolic } from "../../math/sparse-lu";
import { modalComputeEigenvalues } from "./power-modal";

export class SparseModalResult {
  nStates: i32;
  nConverged: i32;
  re: f64*;
  im: f64*;
  freqHz: f64*;
  dampingRatio: f64*;
  minDampingRatio: f64;
}

// Packs a dense row-major (rows x cols) matrix into an arena-backed `CsrMatrix`.
export function modalDenseToCsr(
  rows: i32,
  cols: i32,
  dense: f64*,
  eps: f64
): CsrMatrix {
  if (rows <= 0 || cols <= 0 || (dense as usize) == 0) {
    return 0 as CsrMatrix;
  }
  let nnz: isize = 0;
  let total: i32 = rows * cols;
  unsafe {
    for (let i: i32 = 0; i < total; i += 1) {
      if (abs(dense[i]) > eps) nnz += 1;
    }
    let rU: usize = rows as usize;
    let nzU: usize = (nnz if nnz > 0 else 1) as usize;
    let rowPtr = alloc((rU + 1usize) * sizeof(isize)) as isize*;
    let colIdx = alloc(nzU * sizeof(isize)) as isize*;
    let vals = alloc(nzU * 8usize) as f64*;

    let k: isize = 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      rowPtr[r as isize] = k;
      let rOff: i32 = r * cols;
      for (let c: i32 = 0; c < cols; c += 1) {
        let v: f64 = dense[rOff + c];
        if (abs(v) > eps) {
          colIdx[k] = c as isize;
          vals[k as i32] = v;
          k += 1;
        }
      }
    }
    rowPtr[rows as isize] = k;
    return CsrMatrix.fromRaw(rows as isize, cols as isize, k, rowPtr, colIdx, vals);
  }
}

// Assembles the shifted block sparse DAE matrix in CSR format:
//   J(sigma) = [ f_x - sigmaRe * I , f_y ]
//              [        g_x        , g_y ]
export function modalBuildSparseSchurMat(
  nX: i32,
  nY: i32,
  fxCsr: CsrMatrix,
  fyCsr: CsrMatrix,
  gxCsr: CsrMatrix,
  gyCsr: CsrMatrix,
  sigmaRe: f64
): CsrMatrix {
  if (nX <= 0 || nY < 0 || (fxCsr as usize) == 0) {
    return 0 as CsrMatrix;
  }
  if (nY > 0 && ((fyCsr as usize) == 0 || (gxCsr as usize) == 0 || (gyCsr as usize) == 0)) {
    return 0 as CsrMatrix;
  }

  unsafe {
    let maxNnz: isize = fxCsr.rowPtr[nX as isize] + (nX as isize);
    if (nY > 0) {
      maxNnz = maxNnz + fyCsr.rowPtr[nX as isize] + gxCsr.rowPtr[nY as isize] + gyCsr.rowPtr[nY as isize];
    }
    if (maxNnz < 1) maxNnz = 1;

    let dim: i32 = nX + nY;
    let dU: usize = dim as usize;
    let nzU: usize = maxNnz as usize;
    let rowPtr = alloc((dU + 1usize) * sizeof(isize)) as isize*;
    let colIdx = alloc(nzU * sizeof(isize)) as isize*;
    let vals = alloc(nzU * 8usize) as f64*;

    let nnz: isize = 0;

    // Top rows: [ f_x - sigmaRe * I , f_y ]
    for (let r: i32 = 0; r < nX; r += 1) {
      rowPtr[r as isize] = nnz;
      let s: isize = fxCsr.rowPtr[r as isize];
      let e: isize = fxCsr.rowPtr[(r + 1) as isize];
      let hasDiag: bool = false;
      for (let k: isize = s; k < e; k += 1) {
        if ((fxCsr.colIdx[k] as i32) == r) {
          hasDiag = true;
          break;
        }
      }

      let diagInserted: bool = false;
      for (let k: isize = s; k < e; k += 1) {
        let c: i32 = fxCsr.colIdx[k] as i32;
        if (!hasDiag && !diagInserted && c > r && sigmaRe != 0.0) {
          colIdx[nnz] = r as isize;
          vals[nnz as i32] = -sigmaRe;
          nnz += 1;
          diagInserted = true;
        }
        let v: f64 = fxCsr.values[k as i32];
        if (c == r) v -= sigmaRe;
        colIdx[nnz] = c as isize;
        vals[nnz as i32] = v;
        nnz += 1;
      }
      if (!hasDiag && !diagInserted && sigmaRe != 0.0) {
        colIdx[nnz] = r as isize;
        vals[nnz as i32] = -sigmaRe;
        nnz += 1;
      }

      if (nY > 0) {
        let ys: isize = fyCsr.rowPtr[r as isize];
        let ye: isize = fyCsr.rowPtr[(r + 1) as isize];
        for (let k: isize = ys; k < ye; k += 1) {
          colIdx[nnz] = ((nX + (fyCsr.colIdx[k] as i32)) as isize);
          vals[nnz as i32] = fyCsr.values[k as i32];
          nnz += 1;
        }
      }
    }

    // Bottom rows: [ g_x , g_y ]
    if (nY > 0) {
      for (let r: i32 = 0; r < nY; r += 1) {
        rowPtr[(nX + r) as isize] = nnz;
        let xs: isize = gxCsr.rowPtr[r as isize];
        let xe: isize = gxCsr.rowPtr[(r + 1) as isize];
        for (let k: isize = xs; k < xe; k += 1) {
          colIdx[nnz] = gxCsr.colIdx[k];
          vals[nnz as i32] = gxCsr.values[k as i32];
          nnz += 1;
        }
        let ys: isize = gyCsr.rowPtr[r as isize];
        let ye: isize = gyCsr.rowPtr[(r + 1) as isize];
        for (let k: isize = ys; k < ye; k += 1) {
          colIdx[nnz] = ((nX + (gyCsr.colIdx[k] as i32)) as isize);
          vals[nnz as i32] = gyCsr.values[k as i32];
          nnz += 1;
        }
      }
    }

    rowPtr[dim as isize] = nnz;
    return CsrMatrix.fromRaw(dim as isize, dim as isize, nnz, rowPtr, colIdx, vals);
  }
}

// ============================================================================
// Small Hessenberg Eigenvector & Implicit Restart Helpers
// ============================================================================

@alloc(ManualScratch)
function computeHessenbergEigenvectorLastMag(
  hMat: f64*,
  m: i32,
  eigRe: f64,
  eigIm: f64
): f64 {
  if (m <= 0) return 0.0;
  if (m == 1) return 1.0;

  let savedPos: usize = scratchMark();
  let resVal: f64 = 0.0;
  unsafe {
    let mU: usize = m as usize;
    let luRe = scratchAlloc(mU * mU * 8usize) as f64*;
    let luIm = scratchAlloc(mU * mU * 8usize) as f64*;
    let piv = scratchAlloc(mU * 4usize) as i32*;
    let vRe = scratchAlloc(mU * 8usize) as f64*;
    let vIm = scratchAlloc(mU * 8usize) as f64*;
    let yRe = scratchAlloc(mU * 8usize) as f64*;
    let yIm = scratchAlloc(mU * 8usize) as f64*;

    let magEig: f64 = sqrt(eigRe * eigRe + eigIm * eigIm);
    let shiftRe: f64 = eigRe + 1.0e-8 * max(1.0, magEig);
    let shiftIm: f64 = eigIm;

    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < m; j += 1) {
        luRe[i * m + j] = hMat[i * m + j];
        luIm[i * m + j] = 0.0;
      }
      luRe[i * m + i] -= shiftRe;
      luIm[i * m + i] = -shiftIm;
      piv[i] = i;
    }

    for (let k: i32 = 0; k < m; k += 1) {
      let pRow: i32 = k;
      let d0Re: f64 = luRe[k * m + k];
      let d0Im: f64 = luIm[k * m + k];
      let pMag2: f64 = d0Re * d0Re + d0Im * d0Im;
      for (let i: i32 = k + 1; i < m; i += 1) {
        let cRe: f64 = luRe[i * m + k];
        let cIm: f64 = luIm[i * m + k];
        let m2Val: f64 = cRe * cRe + cIm * cIm;
        if (m2Val > pMag2) {
          pMag2 = m2Val;
          pRow = i;
        }
      }
      if (pRow != k) {
        for (let j: i32 = 0; j < m; j += 1) {
          let tRe: f64 = luRe[k * m + j];
          let tIm: f64 = luIm[k * m + j];
          luRe[k * m + j] = luRe[pRow * m + j];
          luIm[k * m + j] = luIm[pRow * m + j];
          luRe[pRow * m + j] = tRe;
          luIm[pRow * m + j] = tIm;
        }
        let tp: i32 = piv[k];
        piv[k] = piv[pRow];
        piv[pRow] = tp;
      }

      let diagRe: f64 = luRe[k * m + k];
      let diagIm: f64 = luIm[k * m + k];
      let diagMag2: f64 = diagRe * diagRe + diagIm * diagIm;
      if (diagMag2 < 1.0e-26) {
        diagRe += 1.0e-12;
        luRe[k * m + k] = diagRe;
        diagMag2 = diagRe * diagRe + diagIm * diagIm;
      }

      for (let i: i32 = k + 1; i < m; i += 1) {
        let aRe: f64 = luRe[i * m + k];
        let aIm: f64 = luIm[i * m + k];
        let fRe: f64 = (aRe * diagRe + aIm * diagIm) / diagMag2;
        let fIm: f64 = (aIm * diagRe - aRe * diagIm) / diagMag2;
        luRe[i * m + k] = fRe;
        luIm[i * m + k] = fIm;
        for (let j: i32 = k + 1; j < m; j += 1) {
          let uRe: f64 = luRe[k * m + j];
          let uIm: f64 = luIm[k * m + j];
          luRe[i * m + j] -= fRe * uRe - fIm * uIm;
          luIm[i * m + j] -= fRe * uIm + fIm * uRe;
        }
      }
    }

    let isReal: bool = abs(eigIm) <= 1.0e-10;
    let normSq0: f64 = 0.0;
    for (let i: i32 = 0; i < m; i += 1) {
      let vr: f64 = sin(((i + 1) as f64) * 1.618033988749895);
      let vi: f64 = 0.0 if isReal else (0.25 * sin(((i + 2) as f64) * 0.618033988749895));
      vRe[i] = vr;
      vIm[i] = vi;
      normSq0 += vr * vr + vi * vi;
    }
    let n0: f64 = sqrt(normSq0);
    if (n0 <= 1.0e-15) n0 = 1.0;
    for (let i: i32 = 0; i < m; i += 1) {
      vRe[i] /= n0;
      vIm[i] /= n0;
    }

    for (let iter: i32 = 0; iter < 4; iter += 1) {
      for (let i: i32 = 0; i < m; i += 1) {
        let pi: i32 = piv[i];
        yRe[i] = vRe[pi];
        yIm[i] = vIm[pi];
      }
      for (let i: i32 = 0; i < m; i += 1) {
        let sRe: f64 = yRe[i];
        let sIm: f64 = yIm[i];
        for (let j: i32 = 0; j < i; j += 1) {
          let lRe: f64 = luRe[i * m + j];
          let lIm: f64 = luIm[i * m + j];
          sRe -= lRe * yRe[j] - lIm * yIm[j];
          sIm -= lRe * yIm[j] + lIm * yRe[j];
        }
        yRe[i] = sRe;
        yIm[i] = sIm;
      }
      let i: i32 = m - 1;
      while (i >= 0) {
        let sRe: f64 = yRe[i];
        let sIm: f64 = yIm[i];
        for (let j: i32 = i + 1; j < m; j += 1) {
          let uRe: f64 = luRe[i * m + j];
          let uIm: f64 = luIm[i * m + j];
          sRe -= uRe * yRe[j] - uIm * yIm[j];
          sIm -= uRe * yIm[j] + uIm * yRe[j];
        }
        let dRe: f64 = luRe[i * m + i];
        let dIm: f64 = luIm[i * m + i];
        let dMag2: f64 = dRe * dRe + dIm * dIm;
        if (dMag2 < 1.0e-30) dMag2 = 1.0e-30;
        yRe[i] = (sRe * dRe + sIm * dIm) / dMag2;
        yIm[i] = (sIm * dRe - sRe * dIm) / dMag2;
        i -= 1;
      }
      let nSq: f64 = 0.0;
      for (let k: i32 = 0; k < m; k += 1) {
        nSq += yRe[k] * yRe[k] + yIm[k] * yIm[k];
      }
      let norm: f64 = sqrt(nSq);
      if (!isFinite(norm) || norm <= 1.0e-15) break;
      for (let k: i32 = 0; k < m; k += 1) {
        vRe[k] = yRe[k] / norm;
        vIm[k] = yIm[k] / norm;
      }
    }

    let lastRe: f64 = vRe[m - 1];
    let lastIm: f64 = vIm[m - 1];
    resVal = sqrt(lastRe * lastRe + lastIm * lastIm);
  }
  scratchReset(savedPos);
  return resVal;
}

function applySingleShiftQr(
  m: i32,
  h: f64*,
  bTmp: f64*,
  qMat: f64*,
  mu: f64
): void {
  unsafe {
    for (let i: i32 = 0; i < m; i += 1) {
      for (let j: i32 = 0; j < m; j += 1) {
        bTmp[i * m + j] = h[i * m + j];
      }
      bTmp[i * m + i] -= mu;
    }

    for (let i: i32 = 0; i < m - 1; i += 1) {
      let x: f64 = bTmp[i * m + i];
      let y: f64 = bTmp[(i + 1) * m + i];
      let r: f64 = sqrt(x * x + y * y);
      if (r <= 1.0e-30) continue;
      let c: f64 = x / r;
      let s: f64 = y / r;

      for (let j: i32 = i; j < m; j += 1) {
        let t0: f64 = bTmp[i * m + j];
        let t1: f64 = bTmp[(i + 1) * m + j];
        bTmp[i * m + j] = c * t0 + s * t1;
        bTmp[(i + 1) * m + j] = -s * t0 + c * t1;
      }
      for (let j: i32 = 0; j < m; j += 1) {
        let t0: f64 = h[i * m + j];
        let t1: f64 = h[(i + 1) * m + j];
        h[i * m + j] = c * t0 + s * t1;
        h[(i + 1) * m + j] = -s * t0 + c * t1;
      }
      for (let row: i32 = 0; row < m; row += 1) {
        let h0: f64 = h[row * m + i];
        let h1: f64 = h[row * m + (i + 1)];
        h[row * m + i] = c * h0 + s * h1;
        h[row * m + (i + 1)] = -s * h0 + c * h1;
      }
      for (let row: i32 = 0; row < m; row += 1) {
        let q0: f64 = qMat[row * m + i];
        let q1: f64 = qMat[row * m + (i + 1)];
        qMat[row * m + i] = c * q0 + s * q1;
        qMat[row * m + (i + 1)] = -s * q0 + c * q1;
      }
    }
    for (let i: i32 = 2; i < m; i += 1) {
      for (let j: i32 = 0; j < i - 1; j += 1) {
        h[i * m + j] = 0.0;
      }
    }
  }
}

function applyDoubleShiftQr(
  m: i32,
  h: f64*,
  qMat: f64*,
  sShift: f64,
  tShift: f64
): void {
  if (m < 3) return;
  unsafe {
    let h00: f64 = h[0];
    let h11: f64 = h[m + 1];
    let h10: f64 = h[m];
    let h01: f64 = h[1];
    let h21: f64 = h[2 * m + 1];

    let x: f64 = h00 * (h00 - sShift) + tShift + h01 * h10;
    let y: f64 = h10 * (h00 + h11 - sShift);
    let z: f64 = h10 * h21;

    let mEnd: i32 = m - 1;
    for (let k: i32 = 0; k < mEnd; k += 1) {
      let len3: bool = k < mEnd - 1;
      let scVal: f64 = abs(x) + abs(y) + (abs(z) if len3 else 0.0);
      if (scVal > 0.0) {
        let xs: f64 = x / scVal;
        let ys: f64 = y / scVal;
        let zs: f64 = (z / scVal) if len3 else 0.0;
        let norm: f64 = sqrt(xs * xs + ys * ys + zs * zs);
        if (xs < 0.0) norm = -norm;
        let v0: f64 = xs + norm;
        let u1: f64 = ys / v0;
        let u2: f64 = (zs / v0) if len3 else 0.0;
        let tau: f64 = v0 / norm;

        if (k > 0) {
          h[k * m + (k - 1)] = -scVal * norm;
          h[(k + 1) * m + (k - 1)] = 0.0;
          if (len3) h[(k + 2) * m + (k - 1)] = 0.0;
        }

        for (let j: i32 = k; j < m; j += 1) {
          let r0: f64 = h[k * m + j];
          let r1: f64 = h[(k + 1) * m + j];
          let dot: f64 = (r0 + u1 * r1 + u2 * h[(k + 2) * m + j]) if len3 else (r0 + u1 * r1);
          let td: f64 = tau * dot;
          h[k * m + j] = r0 - td;
          h[(k + 1) * m + j] = r1 - td * u1;
          if (len3) h[(k + 2) * m + j] -= td * u2;
        }

        let rowEnd: i32 = mEnd if mEnd < (k + 3) else (k + 3);
        for (let i: i32 = 0; i <= rowEnd; i += 1) {
          let c0: f64 = h[i * m + k];
          let c1: f64 = h[i * m + (k + 1)];
          let dot: f64 = (c0 + u1 * c1 + u2 * h[i * m + (k + 2)]) if len3 else (c0 + u1 * c1);
          let td: f64 = tau * dot;
          h[i * m + k] = c0 - td;
          h[i * m + (k + 1)] = c1 - td * u1;
          if (len3) h[i * m + (k + 2)] -= td * u2;
        }

        for (let i: i32 = 0; i < m; i += 1) {
          let q0: f64 = qMat[i * m + k];
          let q1: f64 = qMat[i * m + (k + 1)];
          let dot: f64 = (q0 + u1 * q1 + u2 * qMat[i * m + (k + 2)]) if len3 else (q0 + u1 * q1);
          let td: f64 = tau * dot;
          qMat[i * m + k] = q0 - td;
          qMat[i * m + (k + 1)] = q1 - td * u1;
          if (len3) qMat[i * m + (k + 2)] -= td * u2;
        }
      } else if (k > 0) {
        h[k * m + (k - 1)] = 0.0;
        h[(k + 1) * m + (k - 1)] = 0.0;
        if (len3) h[(k + 2) * m + (k - 1)] = 0.0;
      }

      if (k + 1 < mEnd) {
        x = h[(k + 1) * m + k];
        y = h[(k + 2) * m + k];
        z = h[(k + 3) * m + k] if (k + 3 <= mEnd) else 0.0;
      }
    }
  }
}

// ============================================================================
// Sparse Shift-Invert Implicitly Restarted Arnoldi Driver
// ============================================================================

@alloc(ManualScratch)
export function modalSparseShiftInvert(
  nX: i32,
  nY: i32,
  fxCsr: CsrMatrix,
  fyCsr: CsrMatrix,
  gxCsr: CsrMatrix,
  gyCsr: CsrMatrix,
  sigmaRe: f64,
  kModes: i32,
  maxKrylov: i32
): SparseModalResult {
  if (nX <= 0 || nY < 0 || (fxCsr as usize) == 0) {
    return 0 as SparseModalResult;
  }
  if (nY > 0 && ((fyCsr as usize) == 0 || (gxCsr as usize) == 0 || (gyCsr as usize) == 0)) {
    return 0 as SparseModalResult;
  }

  let kReq: i32 = kModes if kModes > 0 else 10;
  if (kReq > nX) kReq = nX;
  let m: i32 = maxKrylov if maxKrylov > 0 else (2 * kReq + 6);
  if (m < kReq + 2) m = kReq + 2;
  if (m > nX) m = nX;

  let res: SparseModalResult = 0 as SparseModalResult;
  unsafe {
    let kU: usize = kReq as usize;
    res = alloc(sizeof(SparseModalResult)) as SparseModalResult;
    let outRe = alloc(kU * 8usize) as f64*;
    let outIm = alloc(kU * 8usize) as f64*;
    let outFreq = alloc(kU * 8usize) as f64*;
    let outDamp = alloc(kU * 8usize) as f64*;

    let savedScratch: usize = scratchMark();

    let jAug: CsrMatrix = modalBuildSparseSchurMat(nX, nY, fxCsr, fyCsr, gxCsr, gyCsr, sigmaRe);
    if ((jAug as usize) == 0) {
      scratchReset(savedScratch);
      return 0 as SparseModalResult;
    }

    let dim: i32 = nX + nY;
    let useCachedLu: bool = dim > 64;
    let savedArenaPos: usize = 0;
    let luFactor: SparseLuFactor = 0 as SparseLuFactor;
    if (useCachedLu) {
      arenaInit(32);
      savedArenaPos = arenaMark();
      let sym: SparseLuSymbolic = sparseLuSymbolic(jAug);
      luFactor = sparseLuFactorCsr(jAug, sym);
      if ((luFactor as usize) == 0 || !luFactor.valid) {
        arenaReset(savedArenaPos);
        scratchReset(savedScratch);
        return 0 as SparseModalResult;
      }
    }

    let dU: usize = dim as usize;
    let nxU: usize = nX as usize;
    let mU: usize = m as usize;
    let rhsFull = scratchAlloc(dU * 8usize) as f64*;
    let solFull = scratchAlloc(dU * 8usize) as f64*;
    let vMat = scratchAlloc(nxU * (mU + 1usize) * 8usize) as f64*;
    let vTmp = scratchAlloc(nxU * (mU + 1usize) * 8usize) as f64*;
    let hMat = scratchAlloc(mU * mU * 8usize) as f64*;
    let hWork = scratchAlloc(mU * mU * 8usize) as f64*;
    let bTmp = scratchAlloc(mU * mU * 8usize) as f64*;
    let qMat = scratchAlloc(mU * mU * 8usize) as f64*;
    let wVec = scratchAlloc(nxU * 8usize) as f64*;
    let fNew = scratchAlloc(nxU * 8usize) as f64*;
    let rRe = scratchAlloc(mU * 8usize) as f64*;
    let rIm = scratchAlloc(mU * 8usize) as f64*;
    let rMag2 = scratchAlloc(mU * 8usize) as f64*;
    let rLastY = scratchAlloc(mU * 8usize) as f64*;
    let visited = scratchAlloc(mU * 4usize) as i32*;

    for (let i: i32 = 0; i < m * m; i += 1) hMat[i] = 0.0;
    for (let i: i32 = 0; i < dim; i += 1) rhsFull[i] = 0.0;

    let v0NormSq: f64 = 0.0;
    for (let i: i32 = 0; i < nX; i += 1) {
      let val: f64 = sin(((i + 1) as f64) * 1.618033988749895);
      vMat[i] = val;
      v0NormSq += val * val;
    }
    let v0Norm: f64 = sqrt(v0NormSq);
    if (v0Norm <= 1.0e-15) {
      vMat[0] = 1.0;
    } else {
      let inv0: f64 = 1.0 / v0Norm;
      for (let i: i32 = 0; i < nX; i += 1) vMat[i] *= inv0;
    }

    let startJ: i32 = 0;
    let actualSteps: i32 = m;
    let hSubLast: f64 = 0.0;
    let breakdown: bool = false;
    let maxRestarts: i32 = 6 if m < nX else 0;
    let eigCount: i32 = 0;

    for (let restart: i32 = 0; restart <= maxRestarts; restart += 1) {
      actualSteps = m;
      hSubLast = 0.0;
      breakdown = false;

      for (let j: i32 = startJ; j < m; j += 1) {
        let vjOff: i32 = j * nX;
        for (let i: i32 = 0; i < nX; i += 1) rhsFull[i] = vMat[vjOff + i];
        for (let i: i32 = nX; i < dim; i += 1) rhsFull[i] = 0.0;

        if (useCachedLu) {
          if (!sparseLuSolve(luFactor, rhsFull, solFull)) {
            arenaReset(savedArenaPos);
            scratchReset(savedScratch);
            return 0 as SparseModalResult;
          }
        } else {
          if (!sparseLuSolveCsr(jAug, rhsFull, solFull)) {
            scratchReset(savedScratch);
            return 0 as SparseModalResult;
          }
        }

        let initNormSq: f64 = 0.0;
        for (let i: i32 = 0; i < nX; i += 1) {
          let wi: f64 = solFull[i];
          wVec[i] = wi;
          initNormSq += wi * wi;
        }
        let initNorm: f64 = sqrt(initNormSq);

        for (let i: i32 = 0; i <= j; i += 1) {
          let viOff: i32 = i * nX;
          let dot: f64 = 0.0;
          for (let r: i32 = 0; r < nX; r += 1) {
            dot += vMat[viOff + r] * wVec[r];
          }
          hMat[i * m + j] = dot;
          for (let r: i32 = 0; r < nX; r += 1) {
            wVec[r] -= dot * vMat[viOff + r];
          }
        }

        let normSq: f64 = 0.0;
        for (let r: i32 = 0; r < nX; r += 1) normSq += wVec[r] * wVec[r];
        let normW: f64 = sqrt(normSq);

        if (normW < 0.70710678 * initNorm && initNorm > 1.0e-12) {
          for (let i: i32 = 0; i <= j; i += 1) {
            let viOff: i32 = i * nX;
            let dot: f64 = 0.0;
            for (let r: i32 = 0; r < nX; r += 1) {
              dot += vMat[viOff + r] * wVec[r];
            }
            hMat[i * m + j] += dot;
            for (let r: i32 = 0; r < nX; r += 1) {
              wVec[r] -= dot * vMat[viOff + r];
            }
          }
          normSq = 0.0;
          for (let r: i32 = 0; r < nX; r += 1) normSq += wVec[r] * wVec[r];
          normW = sqrt(normSq);
        }

        if (j + 1 < m) {
          hMat[(j + 1) * m + j] = normW;
        } else {
          hSubLast = normW;
        }

        let breakTol: f64 = 1.0e-13 * max(1.0, initNorm);
        if (normW <= breakTol) {
          actualSteps = j + 1;
          hSubLast = 0.0;
          breakdown = true;
          break;
        }

        let nextOff: i32 = (j + 1) * nX;
        let invW: f64 = 1.0 / normW;
        for (let r: i32 = 0; r < nX; r += 1) {
          vMat[nextOff + r] = wVec[r] * invW;
        }
      }

      for (let i: i32 = 0; i < actualSteps; i += 1) {
        for (let j: i32 = 0; j < actualSteps; j += 1) {
          hWork[i * actualSteps + j] = hMat[i * m + j];
        }
      }
      eigCount = modalComputeEigenvalues(hWork, actualSteps, rRe, rIm);

      for (let i: i32 = 0; i < eigCount; i += 1) {
        rMag2[i] = rRe[i] * rRe[i] + rIm[i] * rIm[i];
      }
      for (let i: i32 = 0; i < eigCount - 1; i += 1) {
        let best: i32 = i;
        for (let j: i32 = i + 1; j < eigCount; j += 1) {
          if (rMag2[j] > rMag2[best] + 1.0e-14) {
            best = j;
          } else if (abs(rMag2[j] - rMag2[best]) <= 1.0e-14 && rIm[j] > rIm[best]) {
            best = j;
          }
        }
        if (best != i) {
          let tr: f64 = rRe[i]; rRe[i] = rRe[best]; rRe[best] = tr;
          let ti: f64 = rIm[i]; rIm[i] = rIm[best]; rIm[best] = ti;
          let tm: f64 = rMag2[i]; rMag2[i] = rMag2[best]; rMag2[best] = tm;
        }
      }

      let convEigs: i32 = 0;
      let targetEigs: i32 = eigCount if eigCount < (2 * kReq) else (2 * kReq);
      for (let i: i32 = 0; i < eigCount; i += 1) {
        let yLast: f64 = computeHessenbergEigenvectorLastMag(hWork, actualSteps, rRe[i], rIm[i]);
        rLastY[i] = yLast;
        let tMag: f64 = sqrt(rMag2[i]);
        let relRes: f64 = 0.0 if (breakdown || actualSteps < m || tMag <= 1.0e-15) else ((hSubLast * yLast) / tMag);
        if (i < targetEigs && tMag > 1.0e-12 && relRes <= 1.0e-7) {
          convEigs += 1;
        }
      }

      if (breakdown || actualSteps < m || restart >= maxRestarts || convEigs >= targetEigs || m <= 2) {
        break;
      }

      let kKeep: i32 = 2 * kReq;
      if (kKeep < m / 2) kKeep = m / 2;
      if (kKeep > m - 2) kKeep = m - 2;
      if (kKeep < 1) kKeep = 1;
      if (kKeep < eigCount && abs(rIm[kKeep - 1]) > 1.0e-10) {
        if (abs(rRe[kKeep] - rRe[kKeep - 1]) <= 1.0e-6 * (1.0 + abs(rRe[kKeep - 1])) &&
            abs(rIm[kKeep] + rIm[kKeep - 1]) <= 1.0e-6 * (1.0 + abs(rIm[kKeep - 1]))) {
          if (kKeep + 1 < m) kKeep += 1;
          else if (kKeep > 1) kKeep -= 1;
        }
      }

      for (let i: i32 = 0; i < m * m; i += 1) qMat[i] = 0.0;
      for (let i: i32 = 0; i < m; i += 1) qMat[i * m + i] = 1.0;

      let si: i32 = kKeep;
      while (si < eigCount) {
        let sr: f64 = rRe[si];
        let sim: f64 = rIm[si];
        if (abs(sim) <= 1.0e-10) {
          applySingleShiftQr(m, hMat, bTmp, qMat, sr);
          si += 1;
        } else if (si + 1 < eigCount &&
                   abs(rRe[si + 1] - sr) <= 1.0e-6 * (1.0 + abs(sr)) &&
                   abs(rIm[si + 1] + sim) <= 1.0e-6 * (1.0 + abs(sim))) {
          applyDoubleShiftQr(m, hMat, qMat, 2.0 * sr, sr * sr + sim * sim);
          si += 2;
        } else {
          applySingleShiftQr(m, hMat, bTmp, qMat, sr);
          si += 1;
        }
      }

      for (let col: i32 = 0; col <= kKeep; col += 1) {
        let dstOff: i32 = col * nX;
        for (let r: i32 = 0; r < nX; r += 1) vTmp[dstOff + r] = 0.0;
        for (let j: i32 = 0; j < m; j += 1) {
          let qjc: f64 = qMat[j * m + col];
          if (abs(qjc) > 1.0e-16) {
            let srcOff: i32 = j * nX;
            for (let r: i32 = 0; r < nX; r += 1) {
              vTmp[dstOff + r] += qjc * vMat[srcOff + r];
            }
          }
        }
      }

      let betaH: f64 = hMat[kKeep * m + (kKeep - 1)];
      let qLast: f64 = qMat[(m - 1) * m + (kKeep - 1)];
      let kKeepOff: i32 = kKeep * nX;
      let mOff: i32 = m * nX;
      for (let r: i32 = 0; r < nX; r += 1) {
        fNew[r] = betaH * vTmp[kKeepOff + r] + qLast * hSubLast * vMat[mOff + r];
      }

      for (let col: i32 = 0; col < kKeep; col += 1) {
        let off: i32 = col * nX;
        for (let r: i32 = 0; r < nX; r += 1) vMat[off + r] = vTmp[off + r];
      }

      for (let col: i32 = 0; col < kKeep; col += 1) {
        let off: i32 = col * nX;
        let dot: f64 = 0.0;
        for (let r: i32 = 0; r < nX; r += 1) dot += vMat[off + r] * fNew[r];
        for (let r: i32 = 0; r < nX; r += 1) fNew[r] -= dot * vMat[off + r];
      }

      let bSq: f64 = 0.0;
      for (let r: i32 = 0; r < nX; r += 1) bSq += fNew[r] * fNew[r];
      let betaNew: f64 = sqrt(bSq);
      if (betaNew <= 1.0e-13) {
        actualSteps = kKeep;
        hSubLast = 0.0;
        breakdown = true;
        for (let i: i32 = 0; i < actualSteps; i += 1) {
          for (let j: i32 = 0; j < actualSteps; j += 1) {
            hWork[i * actualSteps + j] = hMat[i * m + j];
          }
        }
        eigCount = modalComputeEigenvalues(hWork, actualSteps, rRe, rIm);
        for (let i: i32 = 0; i < eigCount; i += 1) {
          rMag2[i] = rRe[i] * rRe[i] + rIm[i] * rIm[i];
          rLastY[i] = 0.0;
        }
        break;
      }

      hMat[kKeep * m + (kKeep - 1)] = betaNew;
      let invB: f64 = 1.0 / betaNew;
      for (let r: i32 = 0; r < nX; r += 1) {
        vMat[kKeepOff + r] = fNew[r] * invB;
      }
      startJ = kKeep;
    }

    for (let i: i32 = 0; i < eigCount; i += 1) visited[i] = 0;

    let nConv: i32 = 0;
    let minDamp: f64 = 1.0;
    let sawNonZero: bool = false;

    for (let i: i32 = 0; i < eigCount; i += 1) {
      if (visited[i] != 0) continue;
      visited[i] = 1;

      let tr: f64 = rRe[i];
      let ti: f64 = rIm[i];
      let denom: f64 = tr * tr + ti * ti;
      if (denom <= 1.0e-24 || !isFinite(denom)) continue;

      let tMag: f64 = sqrt(denom);
      let maxRes: f64 = 0.0 if (breakdown || actualSteps < m) else ((hSubLast * rLastY[i]) / tMag);

      let isOsc: bool = abs(ti) > 1.0e-10;
      if (isOsc) {
        let tolR: f64 = 1.0e-5 * (1.0 + abs(tr));
        let tolI: f64 = 1.0e-5 * (1.0 + abs(ti));
        for (let j: i32 = i + 1; j < eigCount; j += 1) {
          if (visited[j] == 0 && abs(rRe[j] - tr) <= tolR && abs(rIm[j] + ti) <= tolI) {
            visited[j] = 1;
            let jMag: f64 = sqrt(rMag2[j]);
            let jRes: f64 = 0.0 if (breakdown || actualSteps < m || jMag <= 1.0e-15) else ((hSubLast * rLastY[j]) / jMag);
            if (jRes > maxRes) maxRes = jRes;
            break;
          }
        }
      }

      if (maxRes > 1.0e-4) continue;

      let lamRe: f64 = sigmaRe + tr / denom;
      let lamIm: f64 = abs(-ti / denom);
      if (lamIm <= 1.0e-8) lamIm = 0.0;

      let wn: f64 = sqrt(lamRe * lamRe + lamIm * lamIm);
      let freqHz: f64 = lamIm / TAU;
      let zeta: f64 = (-lamRe / wn) if wn > 1.0e-5 else 1.0;

      if (wn >= 1.0e-5 && (!sawNonZero || zeta < minDamp)) {
        minDamp = zeta;
        sawNonZero = true;
      }

      if (nConv < kReq) {
        outRe[nConv] = lamRe;
        outIm[nConv] = lamIm;
        outFreq[nConv] = freqHz;
        outDamp[nConv] = zeta;
        nConv += 1;
      }
    }

    res.nStates = nX;
    res.nConverged = nConv;
    res.re = outRe;
    res.im = outIm;
    res.freqHz = outFreq;
    res.dampingRatio = outDamp;
    res.minDampingRatio = minDamp;

    if (useCachedLu) {
      arenaReset(savedArenaPos);
    }
    scratchReset(savedScratch);
  }
  return res;
}
