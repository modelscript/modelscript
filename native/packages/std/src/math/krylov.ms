// SPDX-License-Identifier: AGPL-3.0-or-later
// Preconditioned Krylov Subspace Solvers over CSR sparse matrices:
// - CSR MatVec & transpose MatVec
// - Jacobi (diagonal) and ILU(0) preconditioners
// - Preconditioned Conjugate Gradient (PCG)
// - Preconditioned BiCGSTAB (PBiCGSTAB)
// - Restarted GMRES(m) with Modified Gram-Schmidt re-orthogonalization & Givens rotations
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { abs, sqrt } from "../core/math";
import { CsrMatrix, IterativeSolveResult, spmv } from "./sparse";
import { dotF64 } from "./stats";

export const PRECOND_NONE: i32 = 0;
export const PRECOND_JACOBI: i32 = 1;
export const PRECOND_ILU0: i32 = 2;

const KRYLOV_EPS: f64 = 1e-300;

export function csrMatVec(a: CsrMatrix, x: f64*, y: f64*): void {
  spmv(a, x, y);
}

export function csrMatVecTranspose(a: CsrMatrix, x: f64*, y: f64*): void {
  let rows: isize = a.rows;
  let cols: isize = a.cols;
  if (rows <= 0 || cols <= 0) return;
  unsafe {
    for (let c: isize = 0; c < cols; c += 1) y[c] = 0.0;
    for (let r: isize = 0; r < rows; r += 1) {
      let xr: f64 = x[r];
      if (xr == 0.0) continue;
      let start: isize = a.rowPtr[r];
      let end: isize = a.rowPtr[r + 1];
      for (let k: isize = start; k < end; k += 1) {
        let c: isize = a.colIdx[k];
        y[c] += a.values[k] * xr;
      }
    }
  }
}

// Jacobi (diagonal) preconditioner: M = diag(A), z = M^-1 * r.
export class JacobiPrecond {
  n: isize;
  invDiag: f64*;
}

export function buildJacobiPrecond(a: CsrMatrix): JacobiPrecond {
  let n: isize = a.rows;
  let p = new JacobiPrecond();
  p.n = n;
  unsafe {
    p.invDiag = alloc((n as usize) * 8) as f64*;
    for (let i: isize = 0; i < n; i += 1) {
      let d: f64 = a.get(i, i);
      p.invDiag[i] = (1.0 / d) if abs(d) > KRYLOV_EPS else 1.0;
    }
  }
  return p;
}

export function applyJacobiPrecond(p: JacobiPrecond, r: f64*, z: f64*): void {
  let n: isize = p.n;
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      z[i] = p.invDiag[i] * r[i];
    }
  }
}

// Incomplete LU factorization with zero fill-in (ILU(0)) over sorted CSR sparsity pattern.
export class Ilu0Precond {
  n: isize;
  rowPtr: isize*;
  colIdx: isize*;
  luVals: f64*;
  diagIdx: isize*;
  valid: bool;
}

export function buildIlu0Precond(a: CsrMatrix): Ilu0Precond {
  let n: isize = a.rows;
  let nnz: isize = a.nnz;
  let p = new Ilu0Precond();
  p.n = n;
  p.valid = false;
  if (n <= 0 || a.cols != n || nnz <= 0) {
    unsafe {
      p.rowPtr = 0 as isize*;
      p.colIdx = 0 as isize*;
      p.luVals = 0 as f64*;
      p.diagIdx = 0 as isize*;
    }
    return p;
  }

  unsafe {
    let rp = alloc(((n + 1) as usize) * sizeof(isize)) as isize*;
    let ci = alloc((nnz as usize) * sizeof(isize)) as isize*;
    let lv = alloc((nnz as usize) * 8) as f64*;
    let dIdx = alloc((n as usize) * sizeof(isize)) as isize*;

    for (let i: isize = 0; i <= n; i += 1) rp[i] = a.rowPtr[i];
    for (let k: isize = 0; k < nnz; k += 1) {
      ci[k] = a.colIdx[k];
      lv[k] = a.values[k];
    }

    for (let i: isize = 0; i < n; i += 1) {
      let s: isize = rp[i];
      let e: isize = rp[i + 1];
      let found: isize = -1;
      for (let k: isize = s; k < e; k += 1) {
        if (ci[k] == i) {
          found = k;
          break;
        }
      }
      if (found < 0) {
        p.rowPtr = rp;
        p.colIdx = ci;
        p.luVals = lv;
        p.diagIdx = dIdx;
        return p;
      }
      dIdx[i] = found;
    }

    // In-place ILU(0) elimination assuming sorted column indices per row.
    for (let i: isize = 0; i < n; i += 1) {
      let rowStart: isize = rp[i];
      let rowEnd: isize = rp[i + 1];
      for (let k: isize = rowStart; k < rowEnd; k += 1) {
        let j: isize = ci[k];
        if (j >= i) break;
        let dj: isize = dIdx[j];
        let ujj: f64 = lv[dj];
        if (abs(ujj) <= KRYLOV_EPS) {
          ujj = 1e-15 if ujj >= 0.0 else -1e-15;
        }
        let lij: f64 = lv[k] / ujj;
        lv[k] = lij;
        // Merge-walk row i (after k) and row j (after diagIdx[j]).
        let pRow: isize = k + 1;
        let qRow: isize = dj + 1;
        let qEnd: isize = rp[j + 1];
        while (pRow < rowEnd && qRow < qEnd) {
          let cp: isize = ci[pRow];
          let cq: isize = ci[qRow];
          if (cp == cq) {
            lv[pRow] -= lij * lv[qRow];
            pRow += 1;
            qRow += 1;
          } else if (cp < cq) {
            pRow += 1;
          } else {
            qRow += 1;
          }
        }
      }
      let dii: isize = dIdx[i];
      if (abs(lv[dii]) <= KRYLOV_EPS) {
        lv[dii] = 1e-15 if lv[dii] >= 0.0 else -1e-15;
      }
    }

    p.rowPtr = rp;
    p.colIdx = ci;
    p.luVals = lv;
    p.diagIdx = dIdx;
    p.valid = true;
  }
  return p;
}

// Triangular solve (L * U) * z = r. Safe when `z` aliases `r`.
export function applyIlu0Precond(p: Ilu0Precond, r: f64*, z: f64*): void {
  let n: isize = p.n;
  unsafe {
    if (!p.valid) {
      for (let i: isize = 0; i < n; i += 1) z[i] = r[i];
      return;
    }
    // Forward solve: L * y = r (unit lower diagonal)
    for (let i: isize = 0; i < n; i += 1) {
      let sum: f64 = r[i];
      let s: isize = p.rowPtr[i];
      let d: isize = p.diagIdx[i];
      for (let k: isize = s; k < d; k += 1) {
        sum -= p.luVals[k] * z[p.colIdx[k]];
      }
      z[i] = sum;
    }
    // Backward solve: U * z = y
    let i: isize = n - 1;
    while (i >= 0) {
      let sum: f64 = z[i];
      let d: isize = p.diagIdx[i];
      let e: isize = p.rowPtr[i + 1];
      for (let k: isize = d + 1; k < e; k += 1) {
        sum -= p.luVals[k] * z[p.colIdx[k]];
      }
      z[i] = sum / p.luVals[d];
      i -= 1;
    }
  }
}

function applyPrecondDispatch(
  precondKind: i32,
  jac: JacobiPrecond,
  ilu: Ilu0Precond,
  n: isize,
  r: f64*,
  z: f64*
): void {
  if (precondKind == PRECOND_JACOBI) {
    applyJacobiPrecond(jac, r, z);
  } else if (precondKind == PRECOND_ILU0) {
    applyIlu0Precond(ilu, r, z);
  } else {
    unsafe {
      for (let i: isize = 0; i < n; i += 1) z[i] = r[i];
    }
  }
}

// Preconditioned Conjugate Gradient (PCG) for SPD systems A * x = b.
// Uses scratch arena for workspace (zero persistent allocation beyond preconditioner setup).
@alloc(ManualScratch)
export function solvePcg(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  precondKind: i32,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  let n: isize = a.rows;
  if (n <= 0 || a.cols != n || maxIters < 0) {
    return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: false };
  }

  let savedPos: usize = scratchMark();
  let jac: JacobiPrecond = 0 as JacobiPrecond;
  let ilu: Ilu0Precond = 0 as Ilu0Precond;
  unsafe {
    jac = 0 as JacobiPrecond;
    ilu = 0 as Ilu0Precond;
  }
  if (precondKind == PRECOND_JACOBI) {
    jac = buildJacobiPrecond(a);
  } else if (precondKind == PRECOND_ILU0) {
    ilu = buildIlu0Precond(a);
  }

  let r: f64* = 0 as f64*;
  let z: f64* = 0 as f64*;
  let p: f64* = 0 as f64*;
  let ap: f64* = 0 as f64*;
  unsafe {
    let nUsize: usize = n as usize;
    r = scratchAlloc(nUsize * 8) as f64*;
    z = scratchAlloc(nUsize * 8) as f64*;
    p = scratchAlloc(nUsize * 8) as f64*;
    ap = scratchAlloc(nUsize * 8) as f64*;

    let bNorm: f64 = sqrt(dotF64(b, b, n));
    let targetTol: f64 = tol * bNorm if bNorm > 0.0 else tol;

    spmv(a, x, ap);
    for (let i: isize = 0; i < n; i += 1) {
      r[i] = b[i] - ap[i];
    }
    let resNorm: f64 = sqrt(dotF64(r, r, n));
    if (resNorm <= targetTol) {
      scratchReset(savedPos);
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: true };
    }

    applyPrecondDispatch(precondKind, jac, ilu, n, r, z);
    for (let i: isize = 0; i < n; i += 1) p[i] = z[i];
    let rzOld: f64 = dotF64(r, z, n);

    for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
      spmv(a, p, ap);
      let pAp: f64 = dotF64(p, ap, n);
      if (abs(pAp) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      let alpha: f64 = rzOld / pAp;
      for (let i: isize = 0; i < n; i += 1) {
        x[i] += alpha * p[i];
        r[i] -= alpha * ap[i];
      }
      resNorm = sqrt(dotF64(r, r, n));
      if (resNorm <= targetTol) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: true };
      }
      applyPrecondDispatch(precondKind, jac, ilu, n, r, z);
      let rzNew: f64 = dotF64(r, z, n);
      if (abs(rzOld) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      let beta: f64 = rzNew / rzOld;
      for (let i: isize = 0; i < n; i += 1) {
        p[i] = z[i] + beta * p[i];
      }
      rzOld = rzNew;
    }

    scratchReset(savedPos);
    return IterativeSolveResult { iters: maxIters, residualNorm: resNorm, converged: false };
  }
}

// Preconditioned BiCGSTAB (right preconditioning) for general non-symmetric systems A * x = b.
@alloc(ManualScratch)
export function solvePBiCgStab(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  precondKind: i32,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  let n: isize = a.rows;
  if (n <= 0 || a.cols != n || maxIters < 0) {
    return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: false };
  }

  let savedPos: usize = scratchMark();
  let jac: JacobiPrecond = 0 as JacobiPrecond;
  let ilu: Ilu0Precond = 0 as Ilu0Precond;
  unsafe {
    jac = 0 as JacobiPrecond;
    ilu = 0 as Ilu0Precond;
  }
  if (precondKind == PRECOND_JACOBI) {
    jac = buildJacobiPrecond(a);
  } else if (precondKind == PRECOND_ILU0) {
    ilu = buildIlu0Precond(a);
  }

  unsafe {
    let nUsize: usize = n as usize;
    let r = scratchAlloc(nUsize * 8) as f64*;
    let rHat = scratchAlloc(nUsize * 8) as f64*;
    let p = scratchAlloc(nUsize * 8) as f64*;
    let pHat = scratchAlloc(nUsize * 8) as f64*;
    let v = scratchAlloc(nUsize * 8) as f64*;
    let s = scratchAlloc(nUsize * 8) as f64*;
    let sHat = scratchAlloc(nUsize * 8) as f64*;
    let t = scratchAlloc(nUsize * 8) as f64*;

    let bNorm: f64 = sqrt(dotF64(b, b, n));
    let targetTol: f64 = tol * bNorm if bNorm > 0.0 else tol;

    spmv(a, x, v);
    for (let i: isize = 0; i < n; i += 1) {
      let ri: f64 = b[i] - v[i];
      r[i] = ri;
      rHat[i] = ri;
      p[i] = 0.0;
      v[i] = 0.0;
    }

    let resNorm: f64 = sqrt(dotF64(r, r, n));
    if (resNorm <= targetTol) {
      scratchReset(savedPos);
      return IterativeSolveResult { iters: 0, residualNorm: resNorm, converged: true };
    }

    let rhoPrev: f64 = 1.0;
    let alpha: f64 = 1.0;
    let omega: f64 = 1.0;

    for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
      let rho: f64 = dotF64(rHat, r, n);
      if (abs(rho) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      if (iter == 1) {
        for (let i: isize = 0; i < n; i += 1) p[i] = r[i];
      } else {
        if (abs(rhoPrev) <= KRYLOV_EPS || abs(omega) <= KRYLOV_EPS) {
          scratchReset(savedPos);
          return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
        }
        let beta: f64 = (rho / rhoPrev) * (alpha / omega);
        for (let i: isize = 0; i < n; i += 1) {
          p[i] = r[i] + beta * (p[i] - omega * v[i]);
        }
      }

      applyPrecondDispatch(precondKind, jac, ilu, n, p, pHat);
      spmv(a, pHat, v);
      let rHatV: f64 = dotF64(rHat, v, n);
      if (abs(rHatV) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      alpha = rho / rHatV;
      for (let i: isize = 0; i < n; i += 1) s[i] = r[i] - alpha * v[i];
      let sNorm: f64 = sqrt(dotF64(s, s, n));
      if (sNorm <= targetTol) {
        for (let i: isize = 0; i < n; i += 1) x[i] += alpha * pHat[i];
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: true };
      }

      applyPrecondDispatch(precondKind, jac, ilu, n, s, sHat);
      spmv(a, sHat, t);
      let tt: f64 = dotF64(t, t, n);
      if (abs(tt) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: sNorm, converged: false };
      }
      omega = dotF64(t, s, n) / tt;
      for (let i: isize = 0; i < n; i += 1) {
        x[i] += alpha * pHat[i] + omega * sHat[i];
        r[i] = s[i] - omega * t[i];
      }
      resNorm = sqrt(dotF64(r, r, n));
      if (resNorm <= targetTol) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: true };
      }
      if (abs(omega) <= KRYLOV_EPS) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: iter, residualNorm: resNorm, converged: false };
      }
      rhoPrev = rho;
    }

    scratchReset(savedPos);
    return IterativeSolveResult { iters: maxIters, residualNorm: resNorm, converged: false };
  }
}

// Restarted right-preconditioned GMRES(m) with twice-orthogonalized Modified Gram-Schmidt
// and Givens rotations. Returns true residual norm `‖b - A*x‖_2`.
@alloc(ManualScratch)
export function solveGmres(
  a: CsrMatrix,
  b: f64*,
  x: f64*,
  restart: i32,
  precondKind: i32,
  tol: f64,
  maxIters: i32
): IterativeSolveResult {
  let nIsize: isize = a.rows;
  let n: i32 = nIsize as i32;
  if (n <= 0 || a.cols != nIsize || maxIters < 0) {
    return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: false };
  }

  let m: i32 = restart if restart > 0 else 20;
  if (m > n) m = n;

  let savedPos: usize = scratchMark();
  let jac: JacobiPrecond = 0 as JacobiPrecond;
  let ilu: Ilu0Precond = 0 as Ilu0Precond;
  unsafe {
    jac = 0 as JacobiPrecond;
    ilu = 0 as Ilu0Precond;
  }
  if (precondKind == PRECOND_JACOBI) {
    jac = buildJacobiPrecond(a);
  } else if (precondKind == PRECOND_ILU0) {
    ilu = buildIlu0Precond(a);
  }

  unsafe {
    let nUsize: usize = n as usize;
    let mUsize: usize = m as usize;
    let vMat = scratchAlloc((mUsize + 1) * nUsize * 8) as f64*;
    let hMat = scratchAlloc((mUsize + 1) * mUsize * 8) as f64*;
    let cs = scratchAlloc(mUsize * 8) as f64*;
    let sn = scratchAlloc(mUsize * 8) as f64*;
    let g = scratchAlloc((mUsize + 1) * 8) as f64*;
    let y = scratchAlloc(mUsize * 8) as f64*;
    let w = scratchAlloc(nUsize * 8) as f64*;
    let r0 = scratchAlloc(nUsize * 8) as f64*;
    let z = scratchAlloc(nUsize * 8) as f64*;

    let bNorm: f64 = sqrt(dotF64(b, b, nIsize));
    if (bNorm == 0.0) {
      for (let i: i32 = 0; i < n; i += 1) x[i] = 0.0;
      scratchReset(savedPos);
      return IterativeSolveResult { iters: 0, residualNorm: 0.0, converged: true };
    }
    let targetTol: f64 = tol * bNorm;

    let totalIters: i32 = 0;
    let lastResNorm: f64 = bNorm;

    while (totalIters < maxIters) {
      spmv(a, x, w);
      for (let i: i32 = 0; i < n; i += 1) r0[i] = b[i] - w[i];
      let beta: f64 = sqrt(dotF64(r0, r0, nIsize));
      lastResNorm = beta;
      if (beta <= targetTol) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: totalIters, residualNorm: beta, converged: true };
      }

      for (let i: i32 = 0; i < n; i += 1) vMat[i] = r0[i] / beta;
      for (let i: i32 = 0; i <= m; i += 1) g[i] = 0.0;
      g[0] = beta;

      let kFinal: i32 = m;
      for (let j: i32 = 0; j < m; j += 1) {
        let vjOff: i32 = j * n;
        let vjNextOff: i32 = (j + 1) * n;
        for (let i: i32 = 0; i < n; i += 1) r0[i] = vMat[vjOff + i];
        applyPrecondDispatch(precondKind, jac, ilu, nIsize, r0, z);
        spmv(a, z, w);

        // Initialize column j of Hessenberg matrix.
        for (let i: i32 = 0; i <= j; i += 1) hMat[i * m + j] = 0.0;

        // Modified Gram-Schmidt with 2nd re-orthogonalization pass for machine precision.
        for (let pass: i32 = 0; pass < 2; pass += 1) {
          for (let i: i32 = 0; i <= j; i += 1) {
            let viOff: i32 = i * n;
            let dot: f64 = 0.0;
            for (let l: i32 = 0; l < n; l += 1) dot += w[l] * vMat[viOff + l];
            hMat[i * m + j] += dot;
            for (let l: i32 = 0; l < n; l += 1) w[l] -= dot * vMat[viOff + l];
          }
        }

        let hNext: f64 = sqrt(dotF64(w, w, nIsize));
        hMat[(j + 1) * m + j] = hNext;
        if (hNext > 1e-15) {
          for (let l: i32 = 0; l < n; l += 1) vMat[vjNextOff + l] = w[l] / hNext;
        }

        // Apply previous Givens rotations to column j.
        for (let i: i32 = 0; i < j; i += 1) {
          let tmp: f64 = cs[i] * hMat[i * m + j] + sn[i] * hMat[(i + 1) * m + j];
          hMat[(i + 1) * m + j] = -sn[i] * hMat[i * m + j] + cs[i] * hMat[(i + 1) * m + j];
          hMat[i * m + j] = tmp;
        }

        // Compute new Givens rotation to eliminate H[j+1, j].
        let hjj: f64 = hMat[j * m + j];
        let hj1j: f64 = hMat[(j + 1) * m + j];
        let denom: f64 = sqrt(hjj * hjj + hj1j * hj1j);
        if (denom > 0.0) {
          cs[j] = hjj / denom;
          sn[j] = hj1j / denom;
        } else {
          cs[j] = 1.0;
          sn[j] = 0.0;
        }
        hMat[j * m + j] = cs[j] * hjj + sn[j] * hj1j;
        hMat[(j + 1) * m + j] = 0.0;

        g[j + 1] = -sn[j] * g[j];
        g[j] = cs[j] * g[j];
        totalIters += 1;

        if (abs(g[j + 1]) <= targetTol || hNext <= 1e-15 || totalIters >= maxIters) {
          kFinal = j + 1;
          break;
        }
      }

      // Upper triangular back-substitution H * y = g.
      let iBack: i32 = kFinal - 1;
      while (iBack >= 0) {
        let sum: f64 = g[iBack];
        for (let j: i32 = iBack + 1; j < kFinal; j += 1) {
          sum -= hMat[iBack * m + j] * y[j];
        }
        let diag: f64 = hMat[iBack * m + iBack];
        y[iBack] = (sum / diag) if abs(diag) > KRYLOV_EPS else 0.0;
        iBack -= 1;
      }

      // Update x += M^-1 * (V * y).
      for (let i: i32 = 0; i < n; i += 1) r0[i] = 0.0;
      for (let j: i32 = 0; j < kFinal; j += 1) {
        let yj: f64 = y[j];
        let vjOff: i32 = j * n;
        for (let i: i32 = 0; i < n; i += 1) r0[i] += yj * vMat[vjOff + i];
      }
      applyPrecondDispatch(precondKind, jac, ilu, nIsize, r0, z);
      for (let i: i32 = 0; i < n; i += 1) x[i] += z[i];

      // Check true residual norm after update.
      spmv(a, x, w);
      for (let i: i32 = 0; i < n; i += 1) r0[i] = b[i] - w[i];
      lastResNorm = sqrt(dotF64(r0, r0, nIsize));
      if (lastResNorm <= targetTol) {
        scratchReset(savedPos);
        return IterativeSolveResult { iters: totalIters, residualNorm: lastResNorm, converged: true };
      }
    }

    scratchReset(savedPos);
    return IterativeSolveResult { iters: maxIters, residualNorm: lastResNorm, converged: false };
  }
}

// Convenience wrapper matching raw CSR signature. Returns iterations (>=0) or -1 if not converged.
export function gmresSolveCsr(
  n: i32,
  rowPtr: isize*,
  colIdx: isize*,
  vals: f64*,
  b: f64*,
  x: f64*,
  restart: i32,
  maxIters: i32,
  tol: f64
): i32 {
  if (n <= 0) return 0;
  let nnz: isize = 0;
  unsafe {
    nnz = rowPtr[n as isize];
  }
  let a = CsrMatrix.fromRaw(n as isize, n as isize, nnz, rowPtr, colIdx, vals);
  let res = solveGmres(a, b, x, restart, PRECOND_NONE, tol, maxIters);
  return res.iters if res.converged else -1;
}
