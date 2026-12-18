// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Sparse Shift-Invert Implicitly Restarted Arnoldi Modal Solver:
// Computes dominant electromechanical eigenvalues of large-scale DAE systems
//   dx/dt = f(x, y),  0 = g(x, y)
// without forming the dense Schur complement A_red = f_x - f_y * g_y^-1 * g_x.
// Instead applies w = (A_red - sigma * I)^-1 * v via a single sparse block LU solve:
//   [ f_x - sigma * I   f_y ] [ w ]   [ v ]
//   [      g_x          g_y ] [ u ] = [ 0 ]

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../alloc/arena";
import { ScratchPool, ScratchScope } from "../../alloc/scratch-pool";
import { csrSolveLuF64 } from "../../linalg/sparse_lu";
import { fabs, fmax, isFiniteF64, MATH_TWO_PI, sinF64, sqrtF64 } from "../../math/elementary";
import { CsrMatrix } from "../../math/sparse-matrix";
import { modalComputeEigenvalues } from "./power-modal";

export struct SparseModalResult {
  nStates: i32;
  nConverged: i32;
  re: ptr<f64>;
  im: ptr<f64>;
  freqHz: ptr<f64>;
  dampingRatio: ptr<f64>;
  minDampingRatio: f64;
}

struct SparseLuFactors {
  n: i32;
  perm: ptr<i32>;
  invPerm: ptr<i32>;
  pivRows: ptr<i32>;
  lColStart: ptr<i32>;
  lRowIdx: ptr<i32>;
  lVal: ptr<f64>;
  uColStart: ptr<i32>;
  uRowIdx: ptr<i32>;
  uVal: ptr<f64>;
  uDiag: ptr<f64>;
  rhs: ptr<f64>;
  x: ptr<f64>;
}

/**
 * Packs a dense row-major (rows x cols) matrix into a CSR matrix allocated in `pool`.
 */
export function modalDenseToCsr(
  pool: ptr<ScratchPool>,
  rows: i32,
  cols: i32,
  dense: ptr<f64>,
  eps: f64
): ptr<CsrMatrix> {
  if ((pool as usize) == 0 || rows <= 0 || cols <= 0 || (dense as usize) == 0) {
    return 0 as ptr<CsrMatrix>;
  }
  let nnz: i32 = 0;
  let total: i32 = rows * cols;
  for (let i: i32 = 0; i < total; i += 1) {
    if (fabs(dense[i]) > eps) nnz += 1;
  }

  let mp: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let m: CsrMatrix = (mp as CsrMatrix);
  m.rows = rows;
  m.cols = cols;
  m.nnz = nnz;
  let rowPtr: ptr<i32> = pool.allocI32(rows + 1);
  let colIdx: ptr<i32> = pool.allocI32(nnz if nnz > 0 else 1);
  let vals: ptr<f64> = pool.allocF64(nnz if nnz > 0 else 1);
  m.rowPtr = rowPtr as usize;
  m.colIdx = colIdx as usize;
  m.valsPtr = vals as usize;

  let k: i32 = 0;
  for (let r: i32 = 0; r < rows; r += 1) {
    rowPtr[r] = k;
    let rOff: i32 = r * cols;
    for (let c: i32 = 0; c < cols; c += 1) {
      let v: f64 = dense[rOff + c];
      if (fabs(v) > eps) {
        colIdx[k] = c;
        vals[k] = v;
        k += 1;
      }
    }
  }
  rowPtr[rows] = k;
  return mp as ptr<CsrMatrix>;
}

/**
 * Assembles the shifted block sparse DAE matrix in CSR format:
 *   J(sigma) = [ f_x - sigmaRe * I , f_y ]
 *              [        g_x        , g_y ]
 */
export function modalBuildSparseSchurMat(
  pool: ptr<ScratchPool>,
  nX: i32,
  nY: i32,
  fxCsr: ptr<CsrMatrix>,
  fyCsr: ptr<CsrMatrix>,
  gxCsr: ptr<CsrMatrix>,
  gyCsr: ptr<CsrMatrix>,
  sigmaRe: f64
): ptr<CsrMatrix> {
  if ((pool as usize) == 0 || nX <= 0 || nY < 0 || (fxCsr as usize) == 0) {
    return 0 as ptr<CsrMatrix>;
  }
  if (nY > 0 && ((fyCsr as usize) == 0 || (gxCsr as usize) == 0 || (gyCsr as usize) == 0)) {
    return 0 as ptr<CsrMatrix>;
  }

  let fxRp: ptr<i32> = fxCsr.rowPtr as ptr<i32>;
  let fxCi: ptr<i32> = fxCsr.colIdx as ptr<i32>;
  let fxVp: ptr<f64> = fxCsr.valsPtr as ptr<f64>;

  let maxNnz: i32 = fxRp[nX] + nX;
  if (nY > 0) {
    let fyRp: ptr<i32> = fyCsr.rowPtr as ptr<i32>;
    let gxRp: ptr<i32> = gxCsr.rowPtr as ptr<i32>;
    let gyRp: ptr<i32> = gyCsr.rowPtr as ptr<i32>;
    maxNnz += fyRp[nX] + gxRp[nY] + gyRp[nY];
  }
  if (maxNnz < 1) maxNnz = 1;

  let dim: i32 = nX + nY;
  let mp: usize = pool.allocBytes(sizeof(CsrMatrix) as i32);
  let jMat: CsrMatrix = (mp as CsrMatrix);
  jMat.rows = dim;
  jMat.cols = dim;

  let rowPtr: ptr<i32> = pool.allocI32(dim + 1);
  let colIdx: ptr<i32> = pool.allocI32(maxNnz);
  let vals: ptr<f64> = pool.allocF64(maxNnz);
  jMat.rowPtr = rowPtr as usize;
  jMat.colIdx = colIdx as usize;
  jMat.valsPtr = vals as usize;

  let nnz: i32 = 0;

  // Top rows: [ f_x - sigmaRe * I , f_y ]
  for (let r: i32 = 0; r < nX; r += 1) {
    rowPtr[r] = nnz;
    let s: i32 = fxRp[r];
    let e: i32 = fxRp[r + 1];
    let hasDiag: bool = false;
    for (let k: i32 = s; k < e; k += 1) {
      if (fxCi[k] == r) {
        hasDiag = true;
        break;
      }
    }

    let diagInserted: bool = false;
    for (let k: i32 = s; k < e; k += 1) {
      let c: i32 = fxCi[k];
      if (!hasDiag && !diagInserted && c > r && sigmaRe != 0.0) {
        colIdx[nnz] = r;
        vals[nnz] = -sigmaRe;
        nnz += 1;
        diagInserted = true;
      }
      let v: f64 = fxVp[k];
      if (c == r) {
        v -= sigmaRe;
      }
      colIdx[nnz] = c;
      vals[nnz] = v;
      nnz += 1;
    }
    if (!hasDiag && !diagInserted && sigmaRe != 0.0) {
      colIdx[nnz] = r;
      vals[nnz] = -sigmaRe;
      nnz += 1;
    }

    if (nY > 0) {
      let fyRp: ptr<i32> = fyCsr.rowPtr as ptr<i32>;
      let fyCi: ptr<i32> = fyCsr.colIdx as ptr<i32>;
      let fyVp: ptr<f64> = fyCsr.valsPtr as ptr<f64>;
      let ys: i32 = fyRp[r];
      let ye: i32 = fyRp[r + 1];
      for (let k: i32 = ys; k < ye; k += 1) {
        colIdx[nnz] = nX + fyCi[k];
        vals[nnz] = fyVp[k];
        nnz += 1;
      }
    }
  }

  // Bottom rows: [ g_x , g_y ]
  if (nY > 0) {
    let gxRp: ptr<i32> = gxCsr.rowPtr as ptr<i32>;
    let gxCi: ptr<i32> = gxCsr.colIdx as ptr<i32>;
    let gxVp: ptr<f64> = gxCsr.valsPtr as ptr<f64>;
    let gyRp: ptr<i32> = gyCsr.rowPtr as ptr<i32>;
    let gyCi: ptr<i32> = gyCsr.colIdx as ptr<i32>;
    let gyVp: ptr<f64> = gyCsr.valsPtr as ptr<f64>;

    for (let r: i32 = 0; r < nY; r += 1) {
      rowPtr[nX + r] = nnz;
      let xs: i32 = gxRp[r];
      let xe: i32 = gxRp[r + 1];
      for (let k: i32 = xs; k < xe; k += 1) {
        colIdx[nnz] = gxCi[k];
        vals[nnz] = gxVp[k];
        nnz += 1;
      }
      let ys: i32 = gyRp[r];
      let ye: i32 = gyRp[r + 1];
      for (let k: i32 = ys; k < ye; k += 1) {
        colIdx[nnz] = nX + gyCi[k];
        vals[nnz] = gyVp[k];
        nnz += 1;
      }
    }
  }

  rowPtr[dim] = nnz;
  jMat.nnz = nnz;
  return mp as ptr<CsrMatrix>;
}

// ============================================================================
// Reusable RCM + Gilbert-Peierls Sparse LU Factor & Solve (for dim > 64)
// ============================================================================

@unsafe
function factorSparseLu(pool: ptr<ScratchPool>, csrPtr: usize): ptr<SparseLuFactors> {
  if (csrPtr == 0) return 0 as ptr<SparseLuFactors>;
  let m: CsrMatrix = (csrPtr as CsrMatrix);
  let n: i32 = m.rows;
  if (n <= 0 || m.cols != n) return 0 as ptr<SparseLuFactors>;

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;
  let nnz: i32 = rp[n];
  if (nnz <= 0) return 0 as ptr<SparseLuFactors>;

  let sc: ScratchScope = pool.scope();

  // 1. Compute Reverse Cuthill-McKee (RCM) ordering on |A| + |A^T|
  let deg: ptr<i32> = sc.allocI32(n);
  for (let i: i32 = 0; i < n; i += 1) deg[i] = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let c: i32 = ci[k];
      if (c != r && c >= 0 && c < n) {
        deg[r] += 1;
        deg[c] += 1;
      }
    }
  }

  let symRowPtr: ptr<i32> = sc.allocI32(n + 1);
  let curPos: ptr<i32> = sc.allocI32(n);
  let acc: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    symRowPtr[i] = acc;
    curPos[i] = acc;
    acc += deg[i];
  }
  symRowPtr[n] = acc;
  let symColIdx: ptr<i32> = sc.allocI32(acc if acc > 0 else 1);
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let c: i32 = ci[k];
      if (c != r && c >= 0 && c < n) {
        let p1: i32 = curPos[r];
        symColIdx[p1] = c;
        curPos[r] = p1 + 1;
        let p2: i32 = curPos[c];
        symColIdx[p2] = r;
        curPos[c] = p2 + 1;
      }
    }
  }

  let visited: ptr<i32> = sc.allocI32(n);
  let bfs: ptr<i32> = sc.allocI32(n);
  let nbrs: ptr<i32> = sc.allocI32(n);
  for (let i: i32 = 0; i < n; i += 1) visited[i] = 0;

  let bfsCount: i32 = 0;
  let scanHint: i32 = 0;
  while (bfsCount < n) {
    let seed: i32 = -1;
    if (bfsCount == 0) {
      let bestDeg: i32 = 2147483647;
      for (let i: i32 = 0; i < n; i += 1) {
        if (visited[i] == 0 && deg[i] < bestDeg) {
          bestDeg = deg[i];
          seed = i;
        }
      }
    } else {
      while (scanHint < n && visited[scanHint] != 0) scanHint += 1;
      if (scanHint < n) seed = scanHint;
    }
    if (seed < 0) break;
    visited[seed] = 1;
    let qHead: i32 = bfsCount;
    bfs[bfsCount] = seed;
    bfsCount += 1;
    while (qHead < bfsCount) {
      let u: i32 = bfs[qHead];
      qHead += 1;
      let ns: i32 = symRowPtr[u];
      let ne: i32 = symRowPtr[u + 1];
      let nCnt: i32 = 0;
      for (let p: i32 = ns; p < ne; p += 1) {
        let v: i32 = symColIdx[p];
        if (visited[v] == 0) {
          visited[v] = 1;
          nbrs[nCnt] = v;
          nCnt += 1;
        }
      }
      if (nCnt > 1 && nCnt <= 256) {
        for (let aIdx: i32 = 1; aIdx < nCnt; aIdx += 1) {
          let keyV: i32 = nbrs[aIdx];
          let keyD: i32 = deg[keyV];
          let bIdx: i32 = aIdx - 1;
          while (bIdx >= 0 && deg[nbrs[bIdx]] > keyD) {
            nbrs[bIdx + 1] = nbrs[bIdx];
            bIdx -= 1;
          }
          nbrs[bIdx + 1] = keyV;
        }
      }
      for (let aIdx: i32 = 0; aIdx < nCnt; aIdx += 1) {
        bfs[bfsCount] = nbrs[aIdx];
        bfsCount += 1;
      }
    }
  }

  let perm: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let invPerm: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) {
    let orig: i32 = bfs[n - 1 - i];
    perm[i] = orig;
    invPerm[orig] = i;
  }

  // 2. Build CSC of permuted matrix A_perm = P0 * A * P0^T
  let colCounts: ptr<i32> = curPos;
  for (let i: i32 = 0; i < n; i += 1) colCounts[i] = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let pc: i32 = invPerm[ci[k]];
      colCounts[pc] += 1;
    }
  }
  let aColPtr: ptr<i32> = sc.allocI32(n + 1);
  let colWrite: ptr<i32> = sc.allocI32(n);
  let cAcc: i32 = 0;
  for (let j: i32 = 0; j < n; j += 1) {
    aColPtr[j] = cAcc;
    colWrite[j] = cAcc;
    cAcc += colCounts[j];
  }
  aColPtr[n] = cAcc;
  let aRowIdx: ptr<i32> = sc.allocI32(cAcc if cAcc > 0 else 1);
  let aVals: ptr<f64> = sc.allocF64(cAcc if cAcc > 0 else 1);
  for (let r: i32 = 0; r < n; r += 1) {
    let pr: i32 = invPerm[r];
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let pc: i32 = invPerm[ci[k]];
      let wp: i32 = colWrite[pc];
      aRowIdx[wp] = pr;
      aVals[wp] = vp[k];
      colWrite[pc] = wp + 1;
    }
  }

  // 3. Gilbert-Peierls Left-Looking Sparse LU with Partial Pivoting
  let lCap: i32 = nnz * 4 + 1024;
  if (lCap < 4096) lCap = 4096;
  let uCap: i32 = lCap;
  let lRowIdx: ptr<i32> = stdAlloc(lCap * 4) as ptr<i32>;
  let lVal: ptr<f64> = stdAlloc(lCap * 8) as ptr<f64>;
  let lLen: i32 = 0;
  let uRowIdx: ptr<i32> = stdAlloc(uCap * 4) as ptr<i32>;
  let uVal: ptr<f64> = stdAlloc(uCap * 8) as ptr<f64>;
  let uLen: i32 = 0;

  let lColStart: ptr<i32> = stdAlloc((n + 1) * 4) as ptr<i32>;
  let uColStart: ptr<i32> = stdAlloc((n + 1) * 4) as ptr<i32>;
  let uDiag: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let pivRows: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let rhsBuf: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let x: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  let pinv: ptr<i32> = sc.allocI32(n);
  let mark: ptr<i32> = sc.allocI32(n);
  let xi: ptr<i32> = sc.allocI32(n);
  let dfsStk: ptr<i32> = sc.allocI32(n);
  let dfsP: ptr<i32> = sc.allocI32(n);
  for (let i: i32 = 0; i < n; i += 1) {
    pinv[i] = -1;
    mark[i] = 0;
    x[i] = 0.0;
  }

  for (let j: i32 = 0; j < n; j += 1) {
    let stamp: i32 = j + 1;
    let top: i32 = n;
    let cStart: i32 = aColPtr[j];
    let cEnd: i32 = aColPtr[j + 1];

    for (let ap: i32 = cStart; ap < cEnd; ap += 1) {
      let row: i32 = aRowIdx[ap];
      x[row] += aVals[ap];
      if (mark[row] != stamp) {
        let head: i32 = 0;
        dfsStk[0] = row;
        mark[row] = stamp;
        let k0: i32 = pinv[row];
        dfsP[0] = lColStart[k0] if k0 >= 0 else 0;
        while (head >= 0) {
          let cur: i32 = dfsStk[head];
          let kStep: i32 = pinv[cur];
          let advanced: bool = false;
          if (kStep >= 0) {
            let pEnd: i32 = lColStart[kStep + 1];
            let p: i32 = dfsP[head];
            while (p < pEnd) {
              let r2: i32 = lRowIdx[p];
              p += 1;
              if (mark[r2] != stamp) {
                mark[r2] = stamp;
                dfsP[head] = p;
                head += 1;
                dfsStk[head] = r2;
                let k2: i32 = pinv[r2];
                dfsP[head] = lColStart[k2] if k2 >= 0 else 0;
                advanced = true;
                break;
              }
            }
            if (!advanced) dfsP[head] = p;
          }
          if (!advanced) {
            head -= 1;
            top -= 1;
            xi[top] = cur;
          }
        }
      }
    }

    for (let p: i32 = top; p < n; p += 1) {
      let r: i32 = xi[p];
      let kStep: i32 = pinv[r];
      if (kStep < 0) continue;
      let xr: f64 = x[r];
      if (xr == 0.0) continue;
      let ls: i32 = lColStart[kStep];
      let le: i32 = lColStart[kStep + 1];
      for (let q: i32 = ls; q < le; q += 1) {
        x[lRowIdx[q]] -= lVal[q] * xr;
      }
    }

    let pivRow: i32 = -1;
    let best: f64 = 0.0;
    uColStart[j] = uLen;
    for (let p: i32 = top; p < n; p += 1) {
      let r: i32 = xi[p];
      let kStep: i32 = pinv[r];
      if (kStep >= 0) {
        let v: f64 = x[r];
        if (v != 0.0) {
          if (uLen >= uCap) {
            let newCap: i32 = uCap * 2;
            let nr: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
            let nv: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
            for (let z: i32 = 0; z < uLen; z += 1) { nr[z] = uRowIdx[z]; nv[z] = uVal[z]; }
            uRowIdx = nr;
            uVal = nv;
            uCap = newCap;
          }
          uRowIdx[uLen] = kStep;
          uVal[uLen] = v;
          uLen += 1;
        }
      } else {
        let av: f64 = fabs(x[r]);
        if (av > best) {
          best = av;
          pivRow = r;
        }
      }
    }
    if (pivRow < 0 || best < 1.0e-14) {
      sc.exit();
      return 0 as ptr<SparseLuFactors>;
    }

    let pivVal: f64 = x[pivRow];
    pinv[pivRow] = j;
    pivRows[j] = pivRow;
    uDiag[j] = pivVal;
    let invPiv: f64 = 1.0 / pivVal;

    lColStart[j] = lLen;
    for (let p: i32 = top; p < n; p += 1) {
      let r: i32 = xi[p];
      if (pinv[r] < 0) {
        let v: f64 = x[r] * invPiv;
        if (v != 0.0) {
          if (lLen >= lCap) {
            let newCap: i32 = lCap * 2;
            let nr: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
            let nv: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
            for (let z: i32 = 0; z < lLen; z += 1) { nr[z] = lRowIdx[z]; nv[z] = lVal[z]; }
            lRowIdx = nr;
            lVal = nv;
            lCap = newCap;
          }
          lRowIdx[lLen] = r;
          lVal[lLen] = v;
          lLen += 1;
        }
      }
    }

    for (let p: i32 = top; p < n; p += 1) {
      x[xi[p]] = 0.0;
    }
    lColStart[j + 1] = lLen;
    uColStart[j + 1] = uLen;
  }

  sc.exit();

  let lu: ptr<SparseLuFactors> = stdAlloc(sizeof(SparseLuFactors) as i32) as ptr<SparseLuFactors>;
  lu.n = n;
  lu.perm = perm;
  lu.invPerm = invPerm;
  lu.pivRows = pivRows;
  lu.lColStart = lColStart;
  lu.lRowIdx = lRowIdx;
  lu.lVal = lVal;
  lu.uColStart = uColStart;
  lu.uRowIdx = uRowIdx;
  lu.uVal = uVal;
  lu.uDiag = uDiag;
  lu.rhs = rhsBuf;
  lu.x = x;
  return lu;
}

@no_gc
function solveSparseLuFactors(lu: ptr<SparseLuFactors>, b: ptr<f64>, outX: ptr<f64>): void {
  let n: i32 = lu.n;
  let invPerm: ptr<i32> = lu.invPerm;
  let perm: ptr<i32> = lu.perm;
  let pivRows: ptr<i32> = lu.pivRows;
  let lColStart: ptr<i32> = lu.lColStart;
  let lRowIdx: ptr<i32> = lu.lRowIdx;
  let lVal: ptr<f64> = lu.lVal;
  let uColStart: ptr<i32> = lu.uColStart;
  let uRowIdx: ptr<i32> = lu.uRowIdx;
  let uVal: ptr<f64> = lu.uVal;
  let uDiag: ptr<f64> = lu.uDiag;
  let rhs: ptr<f64> = lu.rhs;
  let x: ptr<f64> = lu.x;

  for (let r: i32 = 0; r < n; r += 1) {
    rhs[invPerm[r]] = b[r];
  }

  for (let j: i32 = 0; j < n; j += 1) {
    let yj: f64 = rhs[pivRows[j]];
    x[j] = yj;
    if (yj != 0.0) {
      let ls: i32 = lColStart[j];
      let le: i32 = lColStart[j + 1];
      for (let q: i32 = ls; q < le; q += 1) {
        rhs[lRowIdx[q]] -= lVal[q] * yj;
      }
    }
  }

  let j: i32 = n - 1;
  while (j >= 0) {
    let zj: f64 = x[j] / uDiag[j];
    x[j] = zj;
    if (zj != 0.0) {
      let us: i32 = uColStart[j];
      let ue: i32 = uColStart[j + 1];
      for (let q: i32 = us; q < ue; q += 1) {
        x[uRowIdx[q]] -= uVal[q] * zj;
      }
    }
    j -= 1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    outX[perm[i]] = x[i];
  }
}

// ============================================================================
// Small Hessenberg Eigenvector & Implicit Restart Helpers
// ============================================================================

function computeHessenbergEigenvectorLastMag(
  pool: ptr<ScratchPool>,
  hMat: ptr<f64>,
  m: i32,
  eigRe: f64,
  eigIm: f64
): f64 {
  if (m <= 0) return 0.0;
  if (m == 1) return 1.0;

  let sc: ScratchScope = pool.scope();
  let m2: i32 = m * m;
  let luRe: ptr<f64> = sc.allocF64(m2);
  let luIm: ptr<f64> = sc.allocF64(m2);
  let piv: ptr<i32> = sc.allocI32(m);
  let vRe: ptr<f64> = sc.allocF64(m);
  let vIm: ptr<f64> = sc.allocF64(m);
  let yRe: ptr<f64> = sc.allocF64(m);
  let yIm: ptr<f64> = sc.allocF64(m);

  let magEig: f64 = sqrtF64(eigRe * eigRe + eigIm * eigIm);
  let shiftRe: f64 = eigRe + 1.0e-8 * fmax(1.0, magEig);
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

  let isReal: bool = fabs(eigIm) <= 1.0e-10;
  let normSq0: f64 = 0.0;
  for (let i: i32 = 0; i < m; i += 1) {
    let vr: f64 = sinF64(((i + 1) as f64) * 1.618033988749895);
    let vi: f64 = 0.0 if isReal else (0.25 * sinF64(((i + 2) as f64) * 0.618033988749895));
    vRe[i] = vr;
    vIm[i] = vi;
    normSq0 += vr * vr + vi * vi;
  }
  let n0: f64 = sqrtF64(normSq0);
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
    let norm: f64 = sqrtF64(nSq);
    if (!isFiniteF64(norm) || norm <= 1.0e-15) break;
    for (let k: i32 = 0; k < m; k += 1) {
      vRe[k] = yRe[k] / norm;
      vIm[k] = yIm[k] / norm;
    }
  }

  let lastRe: f64 = vRe[m - 1];
  let lastIm: f64 = vIm[m - 1];
  let res: f64 = sqrtF64(lastRe * lastRe + lastIm * lastIm);
  sc.exit();
  return res;
}

@no_gc
function applySingleShiftQr(
  m: i32,
  h: ptr<f64>,
  bTmp: ptr<f64>,
  qMat: ptr<f64>,
  mu: f64
): void {
  for (let i: i32 = 0; i < m; i += 1) {
    for (let j: i32 = 0; j < m; j += 1) {
      bTmp[i * m + j] = h[i * m + j];
    }
    bTmp[i * m + i] -= mu;
  }

  for (let i: i32 = 0; i < m - 1; i += 1) {
    let x: f64 = bTmp[i * m + i];
    let y: f64 = bTmp[(i + 1) * m + i];
    let r: f64 = sqrtF64(x * x + y * y);
    if (r <= 1.0e-30) continue;
    let c: f64 = x / r;
    let s: f64 = y / r;

    // Left Givens G_i^T on B (cols i .. m-1)
    for (let j: i32 = i; j < m; j += 1) {
      let t0: f64 = bTmp[i * m + j];
      let t1: f64 = bTmp[(i + 1) * m + j];
      bTmp[i * m + j] = c * t0 + s * t1;
      bTmp[(i + 1) * m + j] = -s * t0 + c * t1;
    }
    // Left Givens G_i^T on H (cols 0 .. m-1)
    for (let j: i32 = 0; j < m; j += 1) {
      let t0: f64 = h[i * m + j];
      let t1: f64 = h[(i + 1) * m + j];
      h[i * m + j] = c * t0 + s * t1;
      h[(i + 1) * m + j] = -s * t0 + c * t1;
    }
    // Right Givens G_i on H (rows 0 .. m-1)
    for (let row: i32 = 0; row < m; row += 1) {
      let h0: f64 = h[row * m + i];
      let h1: f64 = h[row * m + (i + 1)];
      h[row * m + i] = c * h0 + s * h1;
      h[row * m + (i + 1)] = -s * h0 + c * h1;
    }
    // Accumulate Q <- Q * G_i
    for (let row: i32 = 0; row < m; row += 1) {
      let q0: f64 = qMat[row * m + i];
      let q1: f64 = qMat[row * m + (i + 1)];
      qMat[row * m + i] = c * q0 + s * q1;
      qMat[row * m + (i + 1)] = -s * q0 + c * q1;
    }
  }
  // Zero strict lower sub-subdiagonal entries
  for (let i: i32 = 2; i < m; i += 1) {
    for (let j: i32 = 0; j < i - 1; j += 1) {
      h[i * m + j] = 0.0;
    }
  }
}

@no_gc
function applyDoubleShiftQr(
  m: i32,
  h: ptr<f64>,
  qMat: ptr<f64>,
  sShift: f64,
  tShift: f64
): void {
  if (m < 3) return;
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
    let scVal: f64 = fabs(x) + fabs(y) + (fabs(z) if len3 else 0.0);
    if (scVal > 0.0) {
      let xs: f64 = x / scVal;
      let ys: f64 = y / scVal;
      let zs: f64 = (z / scVal) if len3 else 0.0;
      let norm: f64 = sqrtF64(xs * xs + ys * ys + zs * zs);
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

      // Left reflection on columns k .. m-1
      for (let j: i32 = k; j < m; j += 1) {
        let r0: f64 = h[k * m + j];
        let r1: f64 = h[(k + 1) * m + j];
        let dot: f64 = (r0 + u1 * r1 + u2 * h[(k + 2) * m + j]) if len3 else (r0 + u1 * r1);
        let td: f64 = tau * dot;
        h[k * m + j] = r0 - td;
        h[(k + 1) * m + j] = r1 - td * u1;
        if (len3) h[(k + 2) * m + j] -= td * u2;
      }

      // Right reflection on rows 0 .. min(mEnd, k + 3)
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

      // Accumulate Q <- Q * (I - tau * u * u^T)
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

// ============================================================================
// Sparse Shift-Invert Implicitly Restarted Arnoldi Driver
// ============================================================================

export function modalSparseShiftInvert(
  pool: ptr<ScratchPool>,
  nX: i32,
  nY: i32,
  fxCsr: ptr<CsrMatrix>,
  fyCsr: ptr<CsrMatrix>,
  gxCsr: ptr<CsrMatrix>,
  gyCsr: ptr<CsrMatrix>,
  sigmaRe: f64,
  kModes: i32,
  maxKrylov: i32
): ptr<SparseModalResult> {
  if ((pool as usize) == 0 || nX <= 0 || nY < 0 || (fxCsr as usize) == 0) {
    return 0 as ptr<SparseModalResult>;
  }
  if (nY > 0 && ((fyCsr as usize) == 0 || (gxCsr as usize) == 0 || (gyCsr as usize) == 0)) {
    return 0 as ptr<SparseModalResult>;
  }

  let kReq: i32 = kModes if kModes > 0 else 10;
  if (kReq > nX) kReq = nX;
  let m: i32 = maxKrylov if maxKrylov > 0 else (2 * kReq + 6);
  if (m < kReq + 2) m = kReq + 2;
  if (m > nX) m = nX;

  // Allocate persistent outputs on caller's pool before opening scratch scope
  let res: ptr<SparseModalResult> = pool.allocBytes(sizeof(SparseModalResult) as i32) as ptr<SparseModalResult>;
  let outRe: ptr<f64> = pool.allocF64(kReq);
  let outIm: ptr<f64> = pool.allocF64(kReq);
  let outFreq: ptr<f64> = pool.allocF64(kReq);
  let outDamp: ptr<f64> = pool.allocF64(kReq);

  let sc: ScratchScope = pool.scope();

  // Assemble shifted augmented sparse system J(sigma) = [f_x - sigma*I, f_y; g_x, g_y]
  let jAug: ptr<CsrMatrix> = modalBuildSparseSchurMat(pool, nX, nY, fxCsr, fyCsr, gxCsr, gyCsr, sigmaRe);
  if ((jAug as usize) == 0) {
    sc.exit();
    return 0 as ptr<SparseModalResult>;
  }

  let dim: i32 = nX + nY;
  let useCachedLu: bool = dim > 64;
  let arenaMark: usize = 0;
  let luFactors: ptr<SparseLuFactors> = 0 as ptr<SparseLuFactors>;
  if (useCachedLu) {
    stdArenaInit(32);
    arenaMark = stdArenaMark();
    luFactors = factorSparseLu(pool, jAug as usize);
    if ((luFactors as usize) == 0) {
      stdArenaReset(arenaMark);
      sc.exit();
      return 0 as ptr<SparseModalResult>;
    }
  }

  let rhsFull: ptr<f64> = sc.allocF64(dim);
  let solFull: ptr<f64> = sc.allocF64(dim);
  let vMat: ptr<f64> = sc.allocF64(nX * (m + 1));
  let vTmp: ptr<f64> = sc.allocF64(nX * (m + 1));
  let hMat: ptr<f64> = sc.allocF64(m * m);
  let hWork: ptr<f64> = sc.allocF64(m * m);
  let bTmp: ptr<f64> = sc.allocF64(m * m);
  let qMat: ptr<f64> = sc.allocF64(m * m);
  let wVec: ptr<f64> = sc.allocF64(nX);
  let fNew: ptr<f64> = sc.allocF64(nX);
  let rRe: ptr<f64> = sc.allocF64(m);
  let rIm: ptr<f64> = sc.allocF64(m);
  let rMag2: ptr<f64> = sc.allocF64(m);
  let rLastY: ptr<f64> = sc.allocF64(m);
  let visited: ptr<i32> = sc.allocI32(m);

  for (let i: i32 = 0; i < m * m; i += 1) hMat[i] = 0.0;
  for (let i: i32 = 0; i < dim; i += 1) rhsFull[i] = 0.0;

  // Deterministic normalized initial Krylov vector v_0
  let v0NormSq: f64 = 0.0;
  for (let i: i32 = 0; i < nX; i += 1) {
    let val: f64 = sinF64(((i + 1) as f64) * 1.618033988749895);
    vMat[i] = val;
    v0NormSq += val * val;
  }
  let v0Norm: f64 = sqrtF64(v0NormSq);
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
        solveSparseLuFactors(luFactors, rhsFull, solFull);
      } else {
        if (!csrSolveLuF64(jAug as usize, rhsFull, solFull)) {
          sc.exit();
          return 0 as ptr<SparseModalResult>;
        }
      }

      let initNormSq: f64 = 0.0;
      for (let i: i32 = 0; i < nX; i += 1) {
        let wi: f64 = solFull[i];
        wVec[i] = wi;
        initNormSq += wi * wi;
      }
      let initNorm: f64 = sqrtF64(initNormSq);

      // Modified Gram-Schmidt orthogonalization against v_0 .. v_j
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
      let normW: f64 = sqrtF64(normSq);

      // DGKS reorthogonalization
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
        normW = sqrtF64(normSq);
      }

      if (j + 1 < m) {
        hMat[(j + 1) * m + j] = normW;
      } else {
        hSubLast = normW;
      }

      let breakTol: f64 = 1.0e-13 * fmax(1.0, initNorm);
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

    // Extract actualSteps x actualSteps Hessenberg matrix and compute Ritz values
    for (let i: i32 = 0; i < actualSteps; i += 1) {
      for (let j: i32 = 0; j < actualSteps; j += 1) {
        hWork[i * actualSteps + j] = hMat[i * m + j];
      }
    }
    eigCount = modalComputeEigenvalues(pool, hWork, actualSteps, rRe, rIm);

    // Sort Ritz values by descending |theta| (closest to sigmaRe first)
    for (let i: i32 = 0; i < eigCount; i += 1) {
      rMag2[i] = rRe[i] * rRe[i] + rIm[i] * rIm[i];
    }
    for (let i: i32 = 0; i < eigCount - 1; i += 1) {
      let best: i32 = i;
      for (let j: i32 = i + 1; j < eigCount; j += 1) {
        if (rMag2[j] > rMag2[best] + 1.0e-14) {
          best = j;
        } else if (fabs(rMag2[j] - rMag2[best]) <= 1.0e-14 && rIm[j] > rIm[best]) {
          best = j;
        }
      }
      if (best != i) {
        let tr: f64 = rRe[i]; rRe[i] = rRe[best]; rRe[best] = tr;
        let ti: f64 = rIm[i]; rIm[i] = rIm[best]; rIm[best] = ti;
        let tm: f64 = rMag2[i]; rMag2[i] = rMag2[best]; rMag2[best] = tm;
      }
    }

    // Compute residual bounds via last component of Hessenberg eigenvectors
    let convEigs: i32 = 0;
    let targetEigs: i32 = eigCount if eigCount < (2 * kReq) else (2 * kReq);
    for (let i: i32 = 0; i < eigCount; i += 1) {
      let yLast: f64 = computeHessenbergEigenvectorLastMag(pool, hWork, actualSteps, rRe[i], rIm[i]);
      rLastY[i] = yLast;
      let tMag: f64 = sqrtF64(rMag2[i]);
      let relRes: f64 = 0.0 if (breakdown || actualSteps < m || tMag <= 1.0e-15) else ((hSubLast * yLast) / tMag);
      if (i < targetEigs && tMag > 1.0e-12 && relRes <= 1.0e-7) {
        convEigs += 1;
      }
    }

    if (breakdown || actualSteps < m || restart >= maxRestarts || convEigs >= targetEigs || m <= 2) {
      break;
    }

    // Implicitly Restarted Arnoldi (Sorensen polynomial filter on unwanted Ritz values)
    let kKeep: i32 = 2 * kReq;
    if (kKeep < m / 2) kKeep = m / 2;
    if (kKeep > m - 2) kKeep = m - 2;
    if (kKeep < 1) kKeep = 1;
    if (kKeep < eigCount && fabs(rIm[kKeep - 1]) > 1.0e-10) {
      if (fabs(rRe[kKeep] - rRe[kKeep - 1]) <= 1.0e-6 * (1.0 + fabs(rRe[kKeep - 1])) &&
          fabs(rIm[kKeep] + rIm[kKeep - 1]) <= 1.0e-6 * (1.0 + fabs(rIm[kKeep - 1]))) {
        if (kKeep + 1 < m) {
          kKeep += 1;
        } else if (kKeep > 1) {
          kKeep -= 1;
        }
      }
    }

    // Initialize Q = I_m
    for (let i: i32 = 0; i < m * m; i += 1) qMat[i] = 0.0;
    for (let i: i32 = 0; i < m; i += 1) qMat[i * m + i] = 1.0;

    let si: i32 = kKeep;
    while (si < eigCount) {
      let sr: f64 = rRe[si];
      let sim: f64 = rIm[si];
      if (fabs(sim) <= 1.0e-10) {
        applySingleShiftQr(m, hMat, bTmp, qMat, sr);
        si += 1;
      } else if (si + 1 < eigCount &&
                 fabs(rRe[si + 1] - sr) <= 1.0e-6 * (1.0 + fabs(sr)) &&
                 fabs(rIm[si + 1] + sim) <= 1.0e-6 * (1.0 + fabs(sim))) {
        applyDoubleShiftQr(m, hMat, qMat, 2.0 * sr, sr * sr + sim * sim);
        si += 2;
      } else {
        applySingleShiftQr(m, hMat, bTmp, qMat, sr);
        si += 1;
      }
    }

    // Update Krylov basis V(:, 0..kKeep) <- V(:, 0..m-1) * Q(:, 0..kKeep)
    for (let col: i32 = 0; col <= kKeep; col += 1) {
      let dstOff: i32 = col * nX;
      for (let r: i32 = 0; r < nX; r += 1) vTmp[dstOff + r] = 0.0;
      for (let j: i32 = 0; j < m; j += 1) {
        let qjc: f64 = qMat[j * m + col];
        if (fabs(qjc) > 1.0e-16) {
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

    // Reorthogonalize residual fNew against V(:, 0..kKeep-1)
    for (let col: i32 = 0; col < kKeep; col += 1) {
      let off: i32 = col * nX;
      let dot: f64 = 0.0;
      for (let r: i32 = 0; r < nX; r += 1) dot += vMat[off + r] * fNew[r];
      for (let r: i32 = 0; r < nX; r += 1) fNew[r] -= dot * vMat[off + r];
    }

    let bSq: f64 = 0.0;
    for (let r: i32 = 0; r < nX; r += 1) bSq += fNew[r] * fNew[r];
    let betaNew: f64 = sqrtF64(bSq);
    if (betaNew <= 1.0e-13) {
      actualSteps = kKeep;
      hSubLast = 0.0;
      breakdown = true;
      for (let i: i32 = 0; i < actualSteps; i += 1) {
        for (let j: i32 = 0; j < actualSteps; j += 1) {
          hWork[i * actualSteps + j] = hMat[i * m + j];
        }
      }
      eigCount = modalComputeEigenvalues(pool, hWork, actualSteps, rRe, rIm);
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

  // Transform converged Ritz values back: lambda = sigmaRe + 1 / theta, group conjugate pairs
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
    if (denom <= 1.0e-24 || !isFiniteF64(denom)) continue;

    let tMag: f64 = sqrtF64(denom);
    let maxRes: f64 = 0.0 if (breakdown || actualSteps < m) else ((hSubLast * rLastY[i]) / tMag);

    let isOsc: bool = fabs(ti) > 1.0e-10;
    if (isOsc) {
      let tolR: f64 = 1.0e-5 * (1.0 + fabs(tr));
      let tolI: f64 = 1.0e-5 * (1.0 + fabs(ti));
      for (let j: i32 = i + 1; j < eigCount; j += 1) {
        if (visited[j] == 0 && fabs(rRe[j] - tr) <= tolR && fabs(rIm[j] + ti) <= tolI) {
          visited[j] = 1;
          let jMag: f64 = sqrtF64(rMag2[j]);
          let jRes: f64 = 0.0 if (breakdown || actualSteps < m || jMag <= 1.0e-15) else ((hSubLast * rLastY[j]) / jMag);
          if (jRes > maxRes) maxRes = jRes;
          break;
        }
      }
    }

    // Filter out unresolved modes by Arnoldi subdiagonal residual bound
    if (maxRes > 1.0e-4) continue;

    let lamRe: f64 = sigmaRe + tr / denom;
    let lamIm: f64 = fabs(-ti / denom);
    if (lamIm <= 1.0e-8) lamIm = 0.0;

    let wn: f64 = sqrtF64(lamRe * lamRe + lamIm * lamIm);
    let freqHz: f64 = lamIm / MATH_TWO_PI;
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
    stdArenaReset(arenaMark);
  }
  sc.exit();
  return res;
}
