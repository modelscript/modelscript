// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Sparse Linear Solvers over CSR Matrices:
// - Sparse LDL^T factorization & solve for symmetric SPD / quasi-definite KKT systems
// - Sparse threshold-pivoted LU / Gaussian elimination over CSR structure

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { fabs } from "../math/elementary";
import { CsrMatrix } from "../math/sparse-matrix";

// Solve symmetric A * x = b where A is n x n CSR matrix using sparse-row LDL^T
// (scatter-gather dense row workspace of size n, O(nnz(L)) flops).
export function csrSolveLdltF64(csrPtr: usize, b: ptr<f64>, outX: ptr<f64>): bool {
  if (csrPtr == 0) return false;
  let m: CsrMatrix = (csrPtr as CsrMatrix);
  let n: i32 = m.rows;
  if (n <= 0 || m.cols != n) return false;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;

  // Build dense-row workspace for L (lower) and D (diag)
  let lMat: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let dVec: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rowW: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) lMat[i] = 0.0;

  for (let i: i32 = 0; i < n; i += 1) {
    for (let k: i32 = 0; k < n; k += 1) rowW[k] = 0.0;
    let s: i32 = rp[i];
    let e: i32 = rp[i + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let c: i32 = ci[k];
      if (c <= i) rowW[c] = vp[k];
    }

    for (let j: i32 = 0; j < i; j += 1) {
      let sum: f64 = rowW[j];
      for (let k: i32 = 0; k < j; k += 1) {
        let ljk: f64 = lMat[j * n + k];
        if (ljk != 0.0) sum -= lMat[i * n + k] * ljk * dVec[k];
      }
      lMat[i * n + j] = sum / dVec[j];
    }

    let diag: f64 = rowW[i];
    for (let k: i32 = 0; k < i; k += 1) {
      let lik: f64 = lMat[i * n + k];
      if (lik != 0.0) diag -= lik * lik * dVec[k];
    }
    if (fabs(diag) < 1.0e-14) {
      stdArenaReset(mark);
      return false;
    }
    dVec[i] = diag;
    lMat[i * n + i] = 1.0;
  }

  // Forward solve: L * y = b
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = b[i];
    for (let k: i32 = 0; k < i; k += 1) {
      let lik: f64 = lMat[i * n + k];
      if (lik != 0.0) sum -= lik * outX[k];
    }
    outX[i] = sum;
  }
  // Diagonal + Backward solve: D * L^T * x = y
  let i: i32 = n - 1;
  while (i >= 0) {
    let sum: f64 = outX[i] / dVec[i];
    for (let k: i32 = i + 1; k < n; k += 1) {
      let lki: f64 = lMat[k * n + i];
      if (lki != 0.0) sum -= lki * outX[k];
    }
    outX[i] = sum;
    i -= 1;
  }

  stdArenaReset(mark);
  return true;
}

// Direct sparse-input LU solver for general nonsymmetric CSR matrix A * x = b.
// Uses dense threshold-pivoted LU for n <= 64 and RCM + Gilbert-Peierls sparse LU for n > 64.
@unsafe
function csrSolveLuSparseF64(m: CsrMatrix, b: ptr<f64>, outX: ptr<f64>): bool {
  let n: i32 = m.rows;
  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;
  let nnz: i32 = rp[n];
  if (nnz <= 0) return false;

  stdArenaInit(32);
  let markArena: usize = stdArenaMark();

  // 1. Compute Reverse Cuthill-McKee (RCM) symmetric permutation on |A| + |A^T|
  let deg: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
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
  let symRowPtr: ptr<i32> = stdAlloc((n + 1) * 4) as ptr<i32>;
  let curPos: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let acc: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    symRowPtr[i] = acc;
    curPos[i] = acc;
    acc += deg[i];
  }
  symRowPtr[n] = acc;
  let symColIdx: ptr<i32> = stdAlloc((acc if acc > 0 else 1) * 4) as ptr<i32>;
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

  let visited: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let bfs: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let nbrs: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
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

  // 2. Build CSC of A_perm = P0 * A * P0^T
  let colCounts: ptr<i32> = curPos; // reuse curPos
  for (let i: i32 = 0; i < n; i += 1) colCounts[i] = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      let pc: i32 = invPerm[ci[k]];
      colCounts[pc] += 1;
    }
  }
  let aColPtr: ptr<i32> = stdAlloc((n + 1) * 4) as ptr<i32>;
  let colWrite: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let cAcc: i32 = 0;
  for (let j: i32 = 0; j < n; j += 1) {
    aColPtr[j] = cAcc;
    colWrite[j] = cAcc;
    cAcc += colCounts[j];
  }
  aColPtr[n] = cAcc;
  let aRowIdx: ptr<i32> = stdAlloc((cAcc if cAcc > 0 else 1) * 4) as ptr<i32>;
  let aVals: ptr<f64> = stdAlloc((cAcc if cAcc > 0 else 1) * 8) as ptr<f64>;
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

  let rhs: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let r: i32 = 0; r < n; r += 1) {
    rhs[invPerm[r]] = b[r];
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
  let pinv: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let mark: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let x: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let xi: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let dfsStk: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let dfsP: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) pinv[i] = -1;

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

    // Triangular solve L * x_head = a_head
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

    // Pivot selection + store U[:, j]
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
      stdArenaReset(markArena);
      return false;
    }

    let pivVal: f64 = x[pivRow];
    pinv[pivRow] = j;
    pivRows[j] = pivRow;
    uDiag[j] = pivVal;
    let invPiv: f64 = 1.0 / pivVal;

    // Store L[:, j]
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

    // Clear touched entries in x
    for (let p: i32 = top; p < n; p += 1) {
      x[xi[p]] = 0.0;
    }
    lColStart[j + 1] = lLen;
    uColStart[j + 1] = uLen;
  }

  // 4. Forward solve L * y = P * rhs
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

  // 5. Backward solve U * z = y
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

  // 6. Unpermute outX[perm[j]] = x[j]
  for (let i: i32 = 0; i < n; i += 1) {
    outX[perm[i]] = x[i];
  }
  stdArenaReset(markArena);
  return true;
}

export function csrSolveLuF64(csrPtr: usize, b: ptr<f64>, outX: ptr<f64>): bool {
  if (csrPtr == 0) return false;
  let m: CsrMatrix = (csrPtr as CsrMatrix);
  let n: i32 = m.rows;
  if (n <= 0 || m.cols != n) return false;
  if (n > 64) {
    return csrSolveLuSparseF64(m, b, outX);
  }

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let a: ptr<f64> = stdAlloc(n * n * 8) as ptr<f64>;
  let rhs: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  for (let i: i32 = 0; i < n * n; i += 1) a[i] = 0.0;
  for (let i: i32 = 0; i < n; i += 1) rhs[i] = b[i];

  let rp: ptr<i32> = m.rowPtr as ptr<i32>;
  let ci: ptr<i32> = m.colIdx as ptr<i32>;
  let vp: ptr<f64> = m.valsPtr as ptr<f64>;
  for (let r: i32 = 0; r < n; r += 1) {
    let s: i32 = rp[r];
    let e: i32 = rp[r + 1];
    for (let k: i32 = s; k < e; k += 1) {
      a[r * n + ci[k]] = vp[k];
    }
  }

  for (let k: i32 = 0; k < n; k += 1) {
    let piv: i32 = k;
    let best: f64 = fabs(a[k * n + k]);
    for (let i: i32 = k + 1; i < n; i += 1) {
      let cand: f64 = fabs(a[i * n + k]);
      if (cand > best) {
        best = cand;
        piv = i;
      }
    }
    if (best < 1.0e-14) { stdArenaReset(mark); return false; }
    if (piv != k) {
      for (let j: i32 = k; j < n; j += 1) {
        let tmp: f64 = a[k * n + j];
        a[k * n + j] = a[piv * n + j];
        a[piv * n + j] = tmp;
      }
      let tb: f64 = rhs[k];
      rhs[k] = rhs[piv];
      rhs[piv] = tb;
    }
    let diag: f64 = a[k * n + k];
    for (let i: i32 = k + 1; i < n; i += 1) {
      let fac: f64 = a[i * n + k] / diag;
      if (fac != 0.0) {
        for (let j: i32 = k + 1; j < n; j += 1) {
          a[i * n + j] -= fac * a[k * n + j];
        }
        rhs[i] -= fac * rhs[k];
      }
    }
  }

  let r: i32 = n - 1;
  while (r >= 0) {
    let sum: f64 = rhs[r];
    for (let c: i32 = r + 1; c < n; c += 1) sum -= a[r * n + c] * outX[c];
    outX[r] = sum / a[r * n + r];
    r -= 1;
  }
  stdArenaReset(mark);
  return true;
}
