// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Sparse Linear Solvers over CSR/CSC Matrices:
// - CSR <-> CSC conversion
// - Symbolic ordering via Reverse Cuthill-McKee (RCM) on |A| + |A^T|
// - Gilbert-Peierls left-looking sparse LU factorization with partial pivoting & refactorization
// - Forward/backward triangular solve & symmetric LDL^T direct solver
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { abs } from "../core/math";
import { CsrMatrix } from "./sparse";

const DEFAULT_PIVOT_TOL: f64 = 1e-14;

// Compressed Sparse Column (CSC) matrix descriptor.
export class CscMatrix {
  rows: isize;
  cols: isize;
  nnz: isize;
  colPtr: isize*;
  rowIdx: isize*;
  values: f64*;
}

@alloc(ManualScratch)
export function csrToCsc(a: CsrMatrix): CscMatrix {
  let rows: isize = a.rows;
  let cols: isize = a.cols;
  let nnz: isize = a.nnz;
  let out = new CscMatrix();
  out.rows = rows;
  out.cols = cols;
  out.nnz = nnz;
  if (rows <= 0 || cols <= 0) {
    unsafe {
      out.colPtr = 0 as isize*;
      out.rowIdx = 0 as isize*;
      out.values = 0 as f64*;
    }
    return out;
  }

  unsafe {
    let colPtr = alloc(((cols + 1) as usize) * sizeof(isize)) as isize*;
    let rowIdx = alloc(((nnz if nnz > 0 else 1) as usize) * sizeof(isize)) as isize*;
    let values = alloc(((nnz if nnz > 0 else 1) as usize) * 8) as f64*;
    for (let c: isize = 0; c <= cols; c += 1) colPtr[c] = 0;

    for (let r: isize = 0; r < rows; r += 1) {
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let c: isize = a.colIdx[k];
        if (c >= 0 && c < cols) colPtr[c + 1] += 1;
      }
    }
    for (let c: isize = 0; c < cols; c += 1) {
      colPtr[c + 1] += colPtr[c];
    }

    let savedPos: usize = scratchMark();
    let cursor = scratchAlloc((cols as usize) * sizeof(isize)) as isize*;
    for (let c: isize = 0; c < cols; c += 1) cursor[c] = colPtr[c];
    for (let r: isize = 0; r < rows; r += 1) {
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let c: isize = a.colIdx[k];
        if (c >= 0 && c < cols) {
          let dst: isize = cursor[c];
          rowIdx[dst] = r;
          values[dst] = a.values[k];
          cursor[c] = dst + 1;
        }
      }
    }
    scratchReset(savedPos);

    out.colPtr = colPtr;
    out.rowIdx = rowIdx;
    out.values = values;
  }
  return out;
}

@alloc(ManualScratch)
export function cscToCsr(a: CscMatrix): CsrMatrix {
  let rows: isize = a.rows;
  let cols: isize = a.cols;
  let nnz: isize = a.nnz;
  if (rows <= 0 || cols <= 0) {
    unsafe {
      return CsrMatrix.fromRaw(rows, cols, 0, 0 as isize*, 0 as isize*, 0 as f64*);
    }
  }
  unsafe {
    let rowPtr = alloc(((rows + 1) as usize) * sizeof(isize)) as isize*;
    let colIdx = alloc(((nnz if nnz > 0 else 1) as usize) * sizeof(isize)) as isize*;
    let values = alloc(((nnz if nnz > 0 else 1) as usize) * 8) as f64*;
    for (let r: isize = 0; r <= rows; r += 1) rowPtr[r] = 0;

    for (let c: isize = 0; c < cols; c += 1) {
      let s: isize = a.colPtr[c];
      let e: isize = a.colPtr[c + 1];
      for (let k: isize = s; k < e; k += 1) {
        let r: isize = a.rowIdx[k];
        if (r >= 0 && r < rows) rowPtr[r + 1] += 1;
      }
    }
    for (let r: isize = 0; r < rows; r += 1) {
      rowPtr[r + 1] += rowPtr[r];
    }

    let savedPos: usize = scratchMark();
    let cursor = scratchAlloc((rows as usize) * sizeof(isize)) as isize*;
    for (let r: isize = 0; r < rows; r += 1) cursor[r] = rowPtr[r];
    for (let c: isize = 0; c < cols; c += 1) {
      let s: isize = a.colPtr[c];
      let e: isize = a.colPtr[c + 1];
      for (let k: isize = s; k < e; k += 1) {
        let r: isize = a.rowIdx[k];
        if (r >= 0 && r < rows) {
          let dst: isize = cursor[r];
          colIdx[dst] = c;
          values[dst] = a.values[k];
          cursor[r] = dst + 1;
        }
      }
    }
    scratchReset(savedPos);

    return CsrMatrix.fromRaw(rows, cols, nnz, rowPtr, colIdx, values);
  }
}

// Symbolic fill-reducing permutation computed via Reverse Cuthill-McKee (RCM).
export class SparseLuSymbolic {
  n: isize;
  nnz: isize;
  perm: isize*;
  invPerm: isize*;
}

export function sparseLuSymbolicIdentity(n: isize, nnz: isize): SparseLuSymbolic {
  let sym = new SparseLuSymbolic();
  sym.n = n;
  sym.nnz = nnz;
  unsafe {
    let allocN: usize = (n if n > 0 else 1) as usize;
    let perm = alloc(allocN * sizeof(isize)) as isize*;
    let invPerm = alloc(allocN * sizeof(isize)) as isize*;
    for (let i: isize = 0; i < n; i += 1) {
      perm[i] = i;
      invPerm[i] = i;
    }
    sym.perm = perm;
    sym.invPerm = invPerm;
  }
  return sym;
}

@alloc(ManualScratch)
export function sparseLuSymbolic(a: CsrMatrix): SparseLuSymbolic {
  let n: isize = a.rows;
  let nnz: isize = a.nnz;
  if (n <= 1 || a.cols != n || nnz <= 0) {
    return sparseLuSymbolicIdentity(n, nnz);
  }

  let sym = new SparseLuSymbolic();
  sym.n = n;
  sym.nnz = nnz;

  unsafe {
    let nUsize: usize = n as usize;
    let perm = alloc(nUsize * sizeof(isize)) as isize*;
    let invPerm = alloc(nUsize * sizeof(isize)) as isize*;

    let savedPos: usize = scratchMark();
    let deg = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    for (let r: isize = 0; r < n; r += 1) {
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let c: isize = a.colIdx[k];
        if (c != r && c >= 0 && c < n) {
          deg[r] += 1;
          deg[c] += 1;
        }
      }
    }

    let symRowPtr = scratchAlloc((nUsize + 1) * sizeof(isize)) as isize*;
    let curPos = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let acc: isize = 0;
    for (let i: isize = 0; i < n; i += 1) {
      symRowPtr[i] = acc;
      curPos[i] = acc;
      acc += deg[i];
    }
    symRowPtr[n] = acc;

    let symColIdx = scratchAlloc(((acc if acc > 0 else 1) as usize) * sizeof(isize)) as isize*;
    for (let r: isize = 0; r < n; r += 1) {
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let c: isize = a.colIdx[k];
        if (c != r && c >= 0 && c < n) {
          let p1: isize = curPos[r];
          symColIdx[p1] = c;
          curPos[r] = p1 + 1;
          let p2: isize = curPos[c];
          symColIdx[p2] = r;
          curPos[c] = p2 + 1;
        }
      }
    }

    let visited = scratchAlloc(nUsize * 4) as i32*;
    let bfs = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let nbrs = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let bfsCount: isize = 0;
    let scanHint: isize = 0;

    while (bfsCount < n) {
      let seed: isize = -1;
      if (bfsCount == 0) {
        let bestDeg: isize = 0x7fffffff;
        for (let i: isize = 0; i < n; i += 1) {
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
      let qHead: isize = bfsCount;
      bfs[bfsCount] = seed;
      bfsCount += 1;
      while (qHead < bfsCount) {
        let u: isize = bfs[qHead];
        qHead += 1;
        let ns: isize = symRowPtr[u];
        let ne: isize = symRowPtr[u + 1];
        let nCnt: isize = 0;
        for (let p: isize = ns; p < ne; p += 1) {
          let v: isize = symColIdx[p];
          if (visited[v] == 0) {
            visited[v] = 1;
            nbrs[nCnt] = v;
            nCnt += 1;
          }
        }
        if (nCnt > 1 && nCnt <= 256) {
          for (let aIdx: isize = 1; aIdx < nCnt; aIdx += 1) {
            let keyV: isize = nbrs[aIdx];
            let keyD: isize = deg[keyV];
            let bIdx: isize = aIdx - 1;
            while (bIdx >= 0 && deg[nbrs[bIdx]] > keyD) {
              nbrs[bIdx + 1] = nbrs[bIdx];
              bIdx -= 1;
            }
            nbrs[bIdx + 1] = keyV;
          }
        }
        for (let aIdx: isize = 0; aIdx < nCnt; aIdx += 1) {
          bfs[bfsCount] = nbrs[aIdx];
          bfsCount += 1;
        }
      }
    }

    for (let i: isize = 0; i < n; i += 1) {
      let orig: isize = bfs[n - 1 - i];
      perm[i] = orig;
      invPerm[orig] = i;
    }

    scratchReset(savedPos);
    sym.perm = perm;
    sym.invPerm = invPerm;
  }
  return sym;
}

// Numeric LU factor storing P_piv * (P0 * A * P0^T) = L * U in CSC format.
export class SparseLuFactor {
  n: isize;
  sym: SparseLuSymbolic;
  lColStart: isize*;
  lRowIdx: isize*;
  lVal: f64*;
  lNnz: isize;
  uColStart: isize*;
  uRowIdx: isize*;
  uVal: f64*;
  uNnz: isize;
  uDiag: f64*;
  pivRows: isize*;
  pinv: isize*;
  valid: bool;
  pivTol: f64;
}

@alloc(ManualScratch)
function buildPermutedCsc(a: CsrMatrix, invPerm: isize*): CscMatrix {
  let n: isize = a.rows;
  let out = new CscMatrix();
  out.rows = n;
  out.cols = n;
  out.nnz = a.nnz;
  unsafe {
    let nUsize: usize = n as usize;
    let colPtr = alloc((nUsize + 1) * sizeof(isize)) as isize*;
    for (let i: isize = 0; i <= n; i += 1) colPtr[i] = 0;
    for (let r: isize = 0; r < n; r += 1) {
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let pc: isize = invPerm[a.colIdx[k]];
        colPtr[pc + 1] += 1;
      }
    }
    for (let j: isize = 0; j < n; j += 1) {
      colPtr[j + 1] += colPtr[j];
    }
    let total: isize = colPtr[n];
    let allocNnz: usize = (total if total > 0 else 1) as usize;
    let rowIdx = alloc(allocNnz * sizeof(isize)) as isize*;
    let values = alloc(allocNnz * 8) as f64*;

    let savedPos: usize = scratchMark();
    let colWrite = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    for (let j: isize = 0; j < n; j += 1) colWrite[j] = colPtr[j];
    for (let r: isize = 0; r < n; r += 1) {
      let pr: isize = invPerm[r];
      let s: isize = a.rowPtr[r];
      let e: isize = a.rowPtr[r + 1];
      for (let k: isize = s; k < e; k += 1) {
        let pc: isize = invPerm[a.colIdx[k]];
        let wp: isize = colWrite[pc];
        rowIdx[wp] = pr;
        values[wp] = a.values[k];
        colWrite[pc] = wp + 1;
      }
    }
    scratchReset(savedPos);

    out.colPtr = colPtr;
    out.rowIdx = rowIdx;
    out.values = values;
    out.nnz = total;
  }
  return out;
}

// Gilbert-Peierls left-looking sparse LU factorization with partial pivoting on an already-permuted CSC matrix.
@alloc(ManualScratch)
function runGilbertPeierls(
  aCsc: CscMatrix,
  sym: SparseLuSymbolic,
  pivTol: f64,
  factor: SparseLuFactor
): bool {
  let n: isize = aCsc.rows;
  factor.n = n;
  factor.sym = sym;
  factor.pivTol = pivTol;
  factor.valid = false;
  if (n <= 0 || aCsc.cols != n) return false;

  unsafe {
    let nUsize: usize = n as usize;
    let nnz: isize = aCsc.nnz;
    let lCap: isize = nnz * 4 + 256;
    if (lCap < 512) lCap = 512;
    let uCap: isize = lCap;

    let lRowIdx = alloc((lCap as usize) * sizeof(isize)) as isize*;
    let lVal = alloc((lCap as usize) * 8) as f64*;
    let lLen: isize = 0;

    let uRowIdx = alloc((uCap as usize) * sizeof(isize)) as isize*;
    let uVal = alloc((uCap as usize) * 8) as f64*;
    let uLen: isize = 0;

    let lColStart = alloc((nUsize + 1) * sizeof(isize)) as isize*;
    let uColStart = alloc((nUsize + 1) * sizeof(isize)) as isize*;
    let uDiag = alloc(nUsize * 8) as f64*;
    let pivRows = alloc(nUsize * sizeof(isize)) as isize*;
    let pinv = alloc(nUsize * sizeof(isize)) as isize*;
    for (let i: isize = 0; i < n; i += 1) pinv[i] = -1;

    let savedPos: usize = scratchMark();
    let visitedTag = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let x = scratchAlloc(nUsize * 8) as f64*;
    let xi = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let dfsStk = scratchAlloc(nUsize * sizeof(isize)) as isize*;
    let dfsP = scratchAlloc(nUsize * sizeof(isize)) as isize*;

    for (let j: isize = 0; j < n; j += 1) {
      let stamp: isize = j + 1;
      let top: isize = n;
      let cStart: isize = aCsc.colPtr[j];
      let cEnd: isize = aCsc.colPtr[j + 1];

      // Symbolic reachability DFS in postorder.
      for (let ap: isize = cStart; ap < cEnd; ap += 1) {
        let row: isize = aCsc.rowIdx[ap];
        x[row] += aCsc.values[ap];
        if (visitedTag[row] != stamp) {
          let head: isize = 0;
          dfsStk[0] = row;
          visitedTag[row] = stamp;
          let k0: isize = pinv[row];
          dfsP[0] = lColStart[k0] if k0 >= 0 else 0;
          while (head >= 0) {
            let cur: isize = dfsStk[head];
            let kStep: isize = pinv[cur];
            let advanced: bool = false;
            if (kStep >= 0) {
              let pEnd: isize = lColStart[kStep + 1];
              let p: isize = dfsP[head];
              while (p < pEnd) {
                let r2: isize = lRowIdx[p];
                p += 1;
                if (visitedTag[r2] != stamp) {
                  visitedTag[r2] = stamp;
                  dfsP[head] = p;
                  head += 1;
                  dfsStk[head] = r2;
                  let k2: isize = pinv[r2];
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

      // Sparse triangular solve L * x_head = a_head in topological order.
      for (let p: isize = top; p < n; p += 1) {
        let r: isize = xi[p];
        let kStep: isize = pinv[r];
        if (kStep < 0) continue;
        let xr: f64 = x[r];
        if (xr == 0.0) continue;
        let ls: isize = lColStart[kStep];
        let le: isize = lColStart[kStep + 1];
        for (let q: isize = ls; q < le; q += 1) {
          x[lRowIdx[q]] -= lVal[q] * xr;
        }
      }

      // Partial pivoting over unpivoted rows + store U[:, j].
      let pivRow: isize = -1;
      let best: f64 = 0.0;
      uColStart[j] = uLen;
      for (let p: isize = top; p < n; p += 1) {
        let r: isize = xi[p];
        let kStep: isize = pinv[r];
        if (kStep >= 0) {
          let v: f64 = x[r];
          if (v != 0.0) {
            if (uLen >= uCap) {
              let newCap: isize = uCap * 2;
              let nr = alloc((newCap as usize) * sizeof(isize)) as isize*;
              let nv = alloc((newCap as usize) * 8) as f64*;
              for (let z: isize = 0; z < uLen; z += 1) {
                nr[z] = uRowIdx[z];
                nv[z] = uVal[z];
              }
              uRowIdx = nr;
              uVal = nv;
              uCap = newCap;
            }
            uRowIdx[uLen] = kStep;
            uVal[uLen] = v;
            uLen += 1;
          }
        } else {
          let av: f64 = abs(x[r]);
          if (av > best) {
            best = av;
            pivRow = r;
          }
        }
      }

      if (pivRow < 0 || best < pivTol) {
        scratchReset(savedPos);
        return false;
      }

      let pivVal: f64 = x[pivRow];
      pinv[pivRow] = j;
      pivRows[j] = pivRow;
      uDiag[j] = pivVal;
      let invPiv: f64 = 1.0 / pivVal;

      // Store L[:, j].
      lColStart[j] = lLen;
      for (let p: isize = top; p < n; p += 1) {
        let r: isize = xi[p];
        if (pinv[r] < 0) {
          let v: f64 = x[r] * invPiv;
          if (v != 0.0) {
            if (lLen >= lCap) {
              let newCap: isize = lCap * 2;
              let nr = alloc((newCap as usize) * sizeof(isize)) as isize*;
              let nv = alloc((newCap as usize) * 8) as f64*;
              for (let z: isize = 0; z < lLen; z += 1) {
                nr[z] = lRowIdx[z];
                nv[z] = lVal[z];
              }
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

      // Clear touched workspace entries.
      for (let p: isize = top; p < n; p += 1) {
        x[xi[p]] = 0.0;
      }
      lColStart[j + 1] = lLen;
      uColStart[j + 1] = uLen;
    }

    scratchReset(savedPos);
    factor.lColStart = lColStart;
    factor.lRowIdx = lRowIdx;
    factor.lVal = lVal;
    factor.lNnz = lLen;
    factor.uColStart = uColStart;
    factor.uRowIdx = uRowIdx;
    factor.uVal = uVal;
    factor.uNnz = uLen;
    factor.uDiag = uDiag;
    factor.pivRows = pivRows;
    factor.pinv = pinv;
    factor.valid = true;
  }
  return true;
}

export function sparseLuFactorCsr(a: CsrMatrix, sym: SparseLuSymbolic): SparseLuFactor {
  let factor = new SparseLuFactor();
  let aPermCsc = buildPermutedCsc(a, sym.invPerm);
  runGilbertPeierls(aPermCsc, sym, DEFAULT_PIVOT_TOL, factor);
  return factor;
}

export function sparseLuFactorCsc(aCsc: CscMatrix, pivTol: f64): SparseLuFactor {
  let factor = new SparseLuFactor();
  let sym = sparseLuSymbolicIdentity(aCsc.rows, aCsc.nnz);
  runGilbertPeierls(aCsc, sym, pivTol, factor);
  return factor;
}

// Reuse existing symbolic RCM ordering to refactorize updated numerical values.
export function sparseLuRefactorCsr(a: CsrMatrix, factor: SparseLuFactor): bool {
  if (a.rows != factor.n || a.cols != factor.n) return false;
  let aPermCsc = buildPermutedCsc(a, factor.sym.invPerm);
  return runGilbertPeierls(aPermCsc, factor.sym, factor.pivTol, factor);
}

// Triangular forward/backward solve using a previously computed `SparseLuFactor`.
@alloc(ManualScratch)
export function sparseLuSolve(factor: SparseLuFactor, b: f64*, outX: f64*): bool {
  if (!factor.valid || factor.n <= 0) return false;
  let n: isize = factor.n;
  let savedPos: usize = scratchMark();
  unsafe {
    let nUsize: usize = n as usize;
    let rhs = scratchAlloc(nUsize * 8) as f64*;
    let z = scratchAlloc(nUsize * 8) as f64*;

    for (let r: isize = 0; r < n; r += 1) {
      rhs[factor.sym.invPerm[r]] = b[r];
    }

    // Forward solve: L * y = P_piv * (P0 * b)
    for (let j: isize = 0; j < n; j += 1) {
      let yj: f64 = rhs[factor.pivRows[j]];
      z[j] = yj;
      if (yj != 0.0) {
        let ls: isize = factor.lColStart[j];
        let le: isize = factor.lColStart[j + 1];
        for (let q: isize = ls; q < le; q += 1) {
          rhs[factor.lRowIdx[q]] -= factor.lVal[q] * yj;
        }
      }
    }

    // Backward solve: U * x_perm = y
    let j: isize = n - 1;
    while (j >= 0) {
      let zj: f64 = z[j] / factor.uDiag[j];
      z[j] = zj;
      if (zj != 0.0) {
        let us: isize = factor.uColStart[j];
        let ue: isize = factor.uColStart[j + 1];
        for (let q: isize = us; q < ue; q += 1) {
          z[factor.uRowIdx[q]] -= factor.uVal[q] * zj;
        }
      }
      j -= 1;
    }

    // Unpermute: outX = P0^T * x_perm
    for (let i: isize = 0; i < n; i += 1) {
      outX[factor.sym.perm[i]] = z[i];
    }
  }
  scratchReset(savedPos);
  return true;
}

// One-shot symbolic + numeric sparse LU direct solve for CSR matrix A * x = b.
export function sparseLuSolveCsr(a: CsrMatrix, b: f64*, outX: f64*): bool {
  if (a.rows <= 0 || a.cols != a.rows || a.nnz <= 0) return false;
  let sym = sparseLuSymbolic(a);
  let factor = sparseLuFactorCsr(a, sym);
  if (!factor.valid) return false;
  return sparseLuSolve(factor, b, outX);
}

// One-shot sparse LU direct solve for CSC matrix A * x = b.
export function sparseLuSolveCsc(aCsc: CscMatrix, b: f64*, outX: f64*): bool {
  if (aCsc.rows <= 0 || aCsc.cols != aCsc.rows || aCsc.nnz <= 0) return false;
  let factor = sparseLuFactorCsc(aCsc, DEFAULT_PIVOT_TOL);
  if (!factor.valid) return false;
  return sparseLuSolve(factor, b, outX);
}

// Direct symmetric LDL^T solver for symmetric CSR matrix A * x = b.
@alloc(ManualScratch)
export function sparseLuSolveLdltCsr(a: CsrMatrix, b: f64*, outX: f64*): bool {
  let n: isize = a.rows;
  if (n <= 0 || a.cols != n) return false;
  let savedPos: usize = scratchMark();
  unsafe {
    let nUsize: usize = n as usize;
    let lMat = scratchAlloc(nUsize * nUsize * 8) as f64*;
    let dVec = scratchAlloc(nUsize * 8) as f64*;
    let rowW = scratchAlloc(nUsize * 8) as f64*;
    for (let i: isize = 0; i < n * n; i += 1) lMat[i] = 0.0;

    for (let i: isize = 0; i < n; i += 1) {
      for (let k: isize = 0; k < n; k += 1) rowW[k] = 0.0;
      let s: isize = a.rowPtr[i];
      let e: isize = a.rowPtr[i + 1];
      for (let k: isize = s; k < e; k += 1) {
        let c: isize = a.colIdx[k];
        if (c <= i) rowW[c] = a.values[k];
      }
      for (let j: isize = 0; j < i; j += 1) {
        let sum: f64 = rowW[j];
        for (let k: isize = 0; k < j; k += 1) {
          let ljk: f64 = lMat[j * n + k];
          if (ljk != 0.0) sum -= lMat[i * n + k] * ljk * dVec[k];
        }
        lMat[i * n + j] = sum / dVec[j];
      }
      let diag: f64 = rowW[i];
      for (let k: isize = 0; k < i; k += 1) {
        let lik: f64 = lMat[i * n + k];
        if (lik != 0.0) diag -= lik * lik * dVec[k];
      }
      if (abs(diag) < DEFAULT_PIVOT_TOL) {
        scratchReset(savedPos);
        return false;
      }
      dVec[i] = diag;
      lMat[i * n + i] = 1.0;
    }

    for (let i: isize = 0; i < n; i += 1) {
      let sum: f64 = b[i];
      for (let k: isize = 0; k < i; k += 1) {
        let lik: f64 = lMat[i * n + k];
        if (lik != 0.0) sum -= lik * outX[k];
      }
      outX[i] = sum;
    }
    let i: isize = n - 1;
    while (i >= 0) {
      let sum: f64 = outX[i] / dVec[i];
      for (let k: isize = i + 1; k < n; k += 1) {
        let lki: f64 = lMat[k * n + i];
        if (lki != 0.0) sum -= lki * outX[k];
      }
      outX[i] = sum;
      i -= 1;
    }
  }
  scratchReset(savedPos);
  return true;
}
