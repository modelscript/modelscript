// SPDX-License-Identifier: AGPL-3.0-or-later
// Advanced Control Systems & Trajectory Optimization:
// - Box-Constrained QP Active-Set Solver (box-qp.ts)
// - DAE Descriptor Pencil Linearization & Steady-State Trim (linearize.ts)
// - Real-Time Iteration Nonlinear MPC (nmpc.ts)
// - Hermite-Simpson Direct Collocation (direct-collocation.ts)
// - Iterative Linear Quadratic Regulator (iLQR) Backward Pass (trajectory-opt.ts)
// - DGKF H-Infinity Robust Control Synthesis via Hamiltonian Sign Iteration (hinf-synthesis.ts)

import { ScratchPool, ScratchScope } from "../alloc/scratch-pool";
import { choleskyFactorF64, choleskySolveF64, dotF64, gemmF64, luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, fmax, fmin, isFiniteF64, powF64, sqrtF64 } from "../math/elementary";

export newtype StateDim = i32;
export newtype ControlDim = i32;

export enum ControlMethod {
  RtiNmpc = 0,
  DirectCollocation = 1,
  Ilqr = 2,
  HinfStateFeedback = 3,
  HinfOutputFeedback = 4,
  DaeLinearize = 5
}

export enum LinearizeStatus {
  Converged = 0,
  SingularPencil = 1,
  MaxIterReached = 2
}

// ============================================================================
// 1. Box-Constrained Quadratic Program Solver (min 0.5 x^T H x + g^T x s.t. lb <= x <= ub)
// ============================================================================

@no_gc
fn clampBoxScalar(v: f64, lo: f64, hi: f64, hasLb: bool, hasUb: bool): f64 {
  let r: f64 = v;
  if (hasLb && r < lo) r = lo;
  if (hasUb && r > hi) r = hi;
  return r;
}

@no_gc
fn evalBoxQpObj(n: i32, hMat: ptr<f64>, gVec: ptr<f64>, x: ptr<f64>): f64 {
  let obj: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let hx: f64 = 0.0;
    let rowOff: i32 = i * n;
    for (let j: i32 = 0; j < n; j += 1) hx += hMat[rowOff + j] * x[j];
    obj += x[i] * (0.5 * hx + gVec[i]);
  }
  return obj;
}

@no_gc
fn solveReducedCholeskyKernel(
  n: i32,
  m: i32,
  hMat: ptr<f64>,
  grad: ptr<f64>,
  freeIdx: ptr<i32>,
  lMat: ptr<f64>,
  sol: ptr<f64>,
  outDir: ptr<f64>
): bool {
  if (m <= 0) return false;
  for (let a: i32 = 0; a < m; a += 1) {
    let ia: i32 = freeIdx[a];
    for (let b: i32 = 0; b <= a; b += 1) {
      let ib: i32 = freeIdx[b];
      let sum: f64 = 0.5 * (hMat[ia * n + ib] + hMat[ib * n + ia]);
      for (let k: i32 = 0; k < b; k += 1) sum -= lMat[a * m + k] * lMat[b * m + k];
      if (!isFiniteF64(sum)) return false;
      if (a == b) {
        if (sum > 1.0e-12) {
          lMat[a * m + a] = sqrtF64(sum);
        } else {
          let aii: f64 = fabs(hMat[ia * n + ia]);
          let thresh: f64 = -1.0e-6 * (aii > 1.0 ? aii : 1.0);
          if (sum < thresh) return false;
          lMat[a * m + a] = 1.0e-6;
        }
      } else {
        let lbb: f64 = lMat[b * m + b];
        lMat[a * m + b] = lbb > 1.0e-12 ? sum / lbb : 0.0;
      }
    }
  }
  for (let a: i32 = 0; a < m; a += 1) {
    let sum: f64 = -grad[freeIdx[a]];
    for (let k: i32 = 0; k < a; k += 1) sum -= lMat[a * m + k] * sol[k];
    sol[a] = sum / lMat[a * m + a];
  }
  let a: i32 = m - 1;
  while (a >= 0) {
    let sum: f64 = sol[a];
    for (let k: i32 = a + 1; k < m; k += 1) sum -= lMat[k * m + a] * sol[k];
    sol[a] = sum / lMat[a * m + a];
    a -= 1;
  }
  for (let i: i32 = 0; i < n; i += 1) outDir[i] = 0.0;
  let slope: f64 = 0.0;
  for (let i: i32 = 0; i < m; i += 1) {
    let ia: i32 = freeIdx[i];
    slope += grad[ia] * sol[i];
    outDir[ia] = sol[i];
  }
  return isFiniteF64(slope) && slope < 0.0;
}

export struct BoxQpSolver {
  n: i32;

  fn solve(
    pool: ptr<ScratchPool>,
    n: i32,
    hMat: ptr<f64>,
    gVec: ptr<f64>,
    lb: ptr<f64>,
    ub: ptr<f64>,
    xOut: ptr<f64>,
    maxIter: i32,
    tol: f64
  ): bool {
    if (n <= 0) return false;
    let ok: bool = false;
    with (pool.scope()) {
      let grad: ptr<f64> = pool.allocF64(n);
      let d: ptr<f64> = pool.allocF64(n);
      let xCand: ptr<f64> = pool.allocF64(n);
      let freeIdx: ptr<i32> = pool.allocI32(n);
      let lMat: ptr<f64> = pool.allocF64(n * n);
      let sol: ptr<f64> = pool.allocF64(n);
      ok = boxQpSolveKernel(n, hMat, gVec, lb, ub, xOut, maxIter, tol, grad, d, xCand, freeIdx, lMat, sol);
    }
    return ok;
  }
}

@no_gc
export fn boxQpSolveKernel(
  n: i32,
  hMat: ptr<f64>,
  gVec: ptr<f64>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  x: ptr<f64>,
  maxIter: i32,
  tol: f64,
  grad: ptr<f64>,
  d: ptr<f64>,
  xCand: ptr<f64>,
  freeIdx: ptr<i32>,
  lMat: ptr<f64>,
  sol: ptr<f64>
): bool {
  let hasLb: bool = (lb as usize) != 0;
  let hasUb: bool = (ub as usize) != 0;
  for (let i: i32 = 0; i < n; i += 1) {
    let lo: f64 = hasLb ? lb[i] : 0.0;
    let hi: f64 = hasUb ? ub[i] : 0.0;
    x[i] = clampBoxScalar(x[i], lo, hi, hasLb, hasUb);
  }

  for (let iter: i32 = 0; iter <= maxIter; iter += 1) {
    let fCur: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let hx: f64 = 0.0;
      let rowOff: i32 = i * n;
      for (let j: i32 = 0; j < n; j += 1) hx += hMat[rowOff + j] * x[j];
      grad[i] = hx + gVec[i];
      fCur += x[i] * (0.5 * hx + gVec[i]);
    }

    let pgNorm: f64 = 0.0;
    let mFree: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let xi: f64 = x[i];
      let gi: f64 = grad[i];
      let atLo: bool = hasLb && xi <= lb[i] + 1.0e-12;
      let atHi: bool = hasUb && xi >= ub[i] - 1.0e-12;
      if (hasLb && hasUb && lb[i] >= ub[i]) continue;
      let pg: f64 = gi;
      if (atLo && gi > 0.0) pg = 0.0;
      else if (atHi && gi < 0.0) pg = 0.0;
      let absPg: f64 = fabs(pg);
      if (absPg > pgNorm) pgNorm = absPg;
      if (!(atLo && gi > 0.0) && !(atHi && gi < 0.0)) {
        freeIdx[mFree] = i;
        mFree += 1;
      }
    }

    if (pgNorm <= tol) return true;
    if (iter == maxIter || mFree == 0) return false;

    if (!solveReducedCholeskyKernel(n, mFree, hMat, grad, freeIdx, lMat, sol, d)) {
      for (let i: i32 = 0; i < n; i += 1) d[i] = 0.0;
      for (let k: i32 = 0; k < mFree; k += 1) {
        let ia: i32 = freeIdx[k];
        d[ia] = -grad[ia];
      }
    }

    let accepted: bool = false;
    let alpha: f64 = 1.0;
    for (let ls: i32 = 0; ls < 16; ls += 1) {
      let lin: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let lo: f64 = hasLb ? lb[i] : 0.0;
        let hi: f64 = hasUb ? ub[i] : 0.0;
        let xc: f64 = clampBoxScalar(x[i] + alpha * d[i], lo, hi, hasLb, hasUb);
        xCand[i] = xc;
        lin += grad[i] * (xc - x[i]);
      }
      let fCand: f64 = evalBoxQpObj(n, hMat, gVec, xCand);
      if (fCand <= fCur + 1.0e-4 * lin + 1.0e-15 * (1.0 + fabs(fCur))) {
        for (let i: i32 = 0; i < n; i += 1) x[i] = xCand[i];
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }

    if (!accepted) {
      let gNorm2: f64 = 0.0;
      let gHg: f64 = 0.0;
      for (let a: i32 = 0; a < mFree; a += 1) {
        let ia: i32 = freeIdx[a];
        let ga: f64 = grad[ia];
        gNorm2 += ga * ga;
        let hga: f64 = 0.0;
        for (let b: i32 = 0; b < mFree; b += 1) {
          let ib: i32 = freeIdx[b];
          hga += hMat[ia * n + ib] * grad[ib];
        }
        gHg += ga * hga;
      }
      let aCauchy: f64 = gHg > 1.0e-15 ? gNorm2 / gHg : 1.0;
      for (let ls: i32 = 0; ls < 16; ls += 1) {
        for (let i: i32 = 0; i < n; i += 1) {
          let lo: f64 = hasLb ? lb[i] : 0.0;
          let hi: f64 = hasUb ? ub[i] : 0.0;
          xCand[i] = clampBoxScalar(x[i] - aCauchy * grad[i], lo, hi, hasLb, hasUb);
        }
        let fCand: f64 = evalBoxQpObj(n, hMat, gVec, xCand);
        if (fCand < fCur - 1.0e-16) {
          for (let i: i32 = 0; i < n; i += 1) x[i] = xCand[i];
          accepted = true;
          break;
        }
        aCauchy *= 0.5;
      }
      if (!accepted) return false;
    }
  }
  return false;
}

// ============================================================================
// 2. LinearizedSystem (Index-1 DAE Schur-Complement Reduction & Steady-State Trim)
// ============================================================================

export struct LinearizedSystem {
  nx: i32;
  nu: i32;
  ny: i32;
  nz: i32;
  status: LinearizeStatus;
  a: ptr<f64>;   // nx * nx
  b: ptr<f64>;   // nx * nu
  c: ptr<f64>;   // ny * nx
  d: ptr<f64>;   // ny * nu
  kzx: ptr<f64>; // nz * nx
  kzu: ptr<f64>; // nz * nu

  fn create(pool: ptr<ScratchPool>, nx: i32, nu: i32, ny: i32, nz: i32): ptr<LinearizedSystem> {
    let sys: ptr<LinearizedSystem> = pool.allocBytes(sizeof(LinearizedSystem) as i32) as ptr<LinearizedSystem>;
    sys.nx = nx;
    sys.nu = nu;
    sys.ny = ny;
    sys.nz = nz;
    sys.status = LinearizeStatus.Converged;
    sys.a = pool.allocF64(nx * nx > 0 ? nx * nx : 1);
    sys.b = pool.allocF64(nx * nu > 0 ? nx * nu : 1);
    sys.c = pool.allocF64(ny * nx > 0 ? ny * nx : 1);
    sys.d = pool.allocF64(ny * nu > 0 ? ny * nu : 1);
    sys.kzx = pool.allocF64(nz * nx > 0 ? nz * nx : 1);
    sys.kzu = pool.allocF64(nz * nu > 0 ? nz * nu : 1);
    return sys;
  }

  // Solves [J_dx, J_z] * [A, B; Kzx, Kzu] = [-J_x, -J_u] and reduces outputs C, D.
  fn fromDescriptorPencil(
    self: ptr<LinearizedSystem>,
    pool: ptr<ScratchPool>,
    jDx: ptr<f64>,
    jZ: ptr<f64>,
    jX: ptr<f64>,
    jU: ptr<f64>,
    jYx: ptr<f64>,
    jYu: ptr<f64>,
    jYz: ptr<f64>
  ): bool {
    let nx: i32 = self.nx;
    let nz: i32 = self.nz;
    let nu: i32 = self.nu;
    let ny: i32 = self.ny;
    let nTot: i32 = nx + nz;
    if (nTot <= 0) return true;
    let ok: bool = false;
    with (pool.scope()) {
      let eMat: ptr<f64> = pool.allocF64(nTot * nTot);
      let piv: ptr<i32> = pool.allocI32(nTot);
      let rhsCol: ptr<f64> = pool.allocF64(nTot);
      let solCol: ptr<f64> = pool.allocF64(nTot);
      ok = linearizePencilKernel(self, jDx, jZ, jX, jU, jYx, jYu, jYz, eMat, piv, rhsCol, solCol);
    }
    self.status = ok ? LinearizeStatus.Converged : LinearizeStatus.SingularPencil;
    return ok;
  }

  fn trimNormalStep(
    pool: ptr<ScratchPool>,
    nEq: i32,
    nFree: i32,
    residuals: ptr<f64>,
    jac: ptr<f64>,
    reg: f64,
    outDelta: ptr<f64>
  ): bool {
    if (nFree <= 0 || nEq <= 0) return false;
    let ok: bool = false;
    with (pool.scope()) {
      let jtj: ptr<f64> = pool.allocF64(nFree * nFree);
      let jtr: ptr<f64> = pool.allocF64(nFree);
      let piv: ptr<i32> = pool.allocI32(nFree);
      ok = trimNormalStepKernel(nEq, nFree, residuals, jac, reg, jtj, jtr, piv, outDelta);
    }
    return ok;
  }

  fn stepDiscreteEuler(self: ptr<LinearizedSystem>, dt: f64, x: ptr<f64>, u: ptr<f64>, xNext: ptr<f64>, yOut: ptr<f64>): void {
    linearizedStepKernel(self, dt, x, u, xNext, yOut);
  }
}

@no_gc
export fn linearizePencilKernel(
  sys: ptr<LinearizedSystem>,
  jDx: ptr<f64>,
  jZ: ptr<f64>,
  jX: ptr<f64>,
  jU: ptr<f64>,
  jYx: ptr<f64>,
  jYu: ptr<f64>,
  jYz: ptr<f64>,
  eMat: ptr<f64>,
  piv: ptr<i32>,
  rhsCol: ptr<f64>,
  solCol: ptr<f64>
): bool {
  let nx: i32 = sys.nx;
  let nz: i32 = sys.nz;
  let nu: i32 = sys.nu;
  let ny: i32 = sys.ny;
  let nTot: i32 = nx + nz;

  for (let r: i32 = 0; r < nTot; r += 1) {
    for (let c: i32 = 0; c < nx; c += 1) eMat[r * nTot + c] = jDx[r * nx + c];
    for (let c: i32 = 0; c < nz; c += 1) eMat[r * nTot + (nx + c)] = jZ[r * nz + c];
  }
  if (!luFactorF64(nTot, eMat, piv)) return false;

  // Solve for [A; Kzx] columns
  for (let c: i32 = 0; c < nx; c += 1) {
    for (let r: i32 = 0; r < nTot; r += 1) rhsCol[r] = -jX[r * nx + c];
    luSolveF64(nTot, eMat, piv, rhsCol, solCol);
    for (let r: i32 = 0; r < nx; r += 1) sys.a[r * nx + c] = solCol[r];
    for (let r: i32 = 0; r < nz; r += 1) sys.kzx[r * nx + c] = solCol[nx + r];
  }
  // Solve for [B; Kzu] columns
  for (let c: i32 = 0; c < nu; c += 1) {
    for (let r: i32 = 0; r < nTot; r += 1) rhsCol[r] = -jU[r * nu + c];
    luSolveF64(nTot, eMat, piv, rhsCol, solCol);
    for (let r: i32 = 0; r < nx; r += 1) sys.b[r * nu + c] = solCol[r];
    for (let r: i32 = 0; r < nz; r += 1) sys.kzu[r * nu + c] = solCol[nx + r];
  }

  // C = J_yx + J_yz * K_zx, D = J_yu + J_yz * K_zu
  for (let r: i32 = 0; r < ny; r += 1) {
    for (let c: i32 = 0; c < nx; c += 1) {
      let val: f64 = (jYx as usize) != 0 ? jYx[r * nx + c] : 0.0;
      if ((jYz as usize) != 0) {
        for (let k: i32 = 0; k < nz; k += 1) val += jYz[r * nz + k] * sys.kzx[k * nx + c];
      }
      sys.c[r * nx + c] = val;
    }
    for (let c: i32 = 0; c < nu; c += 1) {
      let val: f64 = (jYu as usize) != 0 ? jYu[r * nu + c] : 0.0;
      if ((jYz as usize) != 0) {
        for (let k: i32 = 0; k < nz; k += 1) val += jYz[r * nz + k] * sys.kzu[k * nu + c];
      }
      sys.d[r * nu + c] = val;
    }
  }
  return true;
}

@no_gc
export fn trimNormalStepKernel(
  nEq: i32,
  nFree: i32,
  residuals: ptr<f64>,
  jac: ptr<f64>,
  reg: f64,
  jtj: ptr<f64>,
  jtr: ptr<f64>,
  piv: ptr<i32>,
  outDelta: ptr<f64>
): bool {
  for (let i: i32 = 0; i < nFree; i += 1) {
    let sumR: f64 = 0.0;
    for (let r: i32 = 0; r < nEq; r += 1) sumR -= jac[r * nFree + i] * residuals[r];
    jtr[i] = sumR;
    for (let j: i32 = i; j < nFree; j += 1) {
      let sumJ: f64 = 0.0;
      for (let r: i32 = 0; r < nEq; r += 1) sumJ += jac[r * nFree + i] * jac[r * nFree + j];
      if (i == j) sumJ += reg;
      jtj[i * nFree + j] = sumJ;
      jtj[j * nFree + i] = sumJ;
    }
  }
  if (!luFactorF64(nFree, jtj, piv)) return false;
  luSolveF64(nFree, jtj, piv, jtr, outDelta);
  return true;
}

@no_gc
export fn linearizedStepKernel(sys: ptr<LinearizedSystem>, dt: f64, x: ptr<f64>, u: ptr<f64>, xNext: ptr<f64>, yOut: ptr<f64>): void {
  let nx: i32 = sys.nx;
  let nu: i32 = sys.nu;
  let ny: i32 = sys.ny;
  for (let i: i32 = 0; i < nx; i += 1) {
    let dx: f64 = 0.0;
    for (let j: i32 = 0; j < nx; j += 1) dx += sys.a[i * nx + j] * x[j];
    for (let j: i32 = 0; j < nu; j += 1) dx += sys.b[i * nu + j] * u[j];
    xNext[i] = x[i] + dt * dx;
  }
  if ((yOut as usize) != 0) {
    for (let i: i32 = 0; i < ny; i += 1) {
      let yv: f64 = 0.0;
      for (let j: i32 = 0; j < nx; j += 1) yv += sys.c[i * nx + j] * x[j];
      for (let j: i32 = 0; j < nu; j += 1) yv += sys.d[i * nu + j] * u[j];
      yOut[i] = yv;
    }
  }
}

// ============================================================================
// 3. Real-Time Iteration Nonlinear MPC Controller (NmpcController)
// ============================================================================

export struct NmpcController {
  nx: i32;
  nu: i32;
  horizon: i32;
  dt: f64;
  qDiag: ptr<f64>;     // nx
  rDiag: ptr<f64>;     // nu
  qfDiag: ptr<f64>;    // nx
  uMin: ptr<f64>;      // nu
  uMax: ptr<f64>;      // nu
  warmU: ptr<f64>;     // horizon * nu
  xTraj: ptr<f64>;     // (horizon + 1) * nx
  lambda: ptr<f64>;    // (horizon + 1) * nx
  gradU: ptr<f64>;     // horizon * nu
  diagHessU: ptr<f64>; // horizon * nu

  fn create(pool: ptr<ScratchPool>, nx: i32, nu: i32, horizon: i32, dt: f64): ptr<NmpcController> {
    let n: i32 = horizon > 1 ? horizon : 1;
    let c: ptr<NmpcController> = pool.allocBytes(sizeof(NmpcController) as i32) as ptr<NmpcController>;
    c.nx = nx;
    c.nu = nu;
    c.horizon = n;
    c.dt = dt;
    c.qDiag = pool.allocF64(nx);
    c.rDiag = pool.allocF64(nu);
    c.qfDiag = pool.allocF64(nx);
    c.uMin = pool.allocF64(nu);
    c.uMax = pool.allocF64(nu);
    c.warmU = pool.allocF64(n * nu);
    c.xTraj = pool.allocF64((n + 1) * nx);
    c.lambda = pool.allocF64((n + 1) * nx);
    c.gradU = pool.allocF64(n * nu);
    c.diagHessU = pool.allocF64(n * nu);
    for (let i: i32 = 0; i < nx; i += 1) {
      c.qDiag[i] = 1.0;
      c.qfDiag[i] = 5.0;
    }
    for (let j: i32 = 0; j < nu; j += 1) {
      c.rDiag[j] = 0.01;
      c.uMin[j] = -10.0;
      c.uMax[j] = 10.0;
    }
    for (let i: i32 = 0; i < n * nu; i += 1) {
      c.warmU[i] = 0.0;
      c.gradU[i] = 0.0;
      c.diagHessU[i] = 0.0;
    }
    for (let i: i32 = 0; i < (n + 1) * nx; i += 1) {
      c.xTraj[i] = 0.0;
      c.lambda[i] = 0.0;
    }
    return c;
  }

  fn shiftWarmStart(self: ptr<NmpcController>): void {
    nmpcShiftKernel(self);
  }

  fn evalCost(self: ptr<NmpcController>, xRef: ptr<f64>): f64 {
    return nmpcEvalCostKernel(self, xRef);
  }

  // Linearized rollout x_{k+1} = A_d x_k + B_d u_k followed by adjoint gradient + BoxQP step.
  fn solveLinearizedRtiStep(
    self: ptr<NmpcController>,
    pool: ptr<ScratchPool>,
    xCurrent: ptr<f64>,
    xRef: ptr<f64>,
    aDisc: ptr<f64>,
    bDisc: ptr<f64>,
    innerIters: i32
  ): f64 {
    let nTot: i32 = self.horizon * self.nu;
    let costOut: f64 = 0.0;
    with (pool.scope()) {
      let hMat: ptr<f64> = pool.allocF64(nTot * nTot);
      let gVec: ptr<f64> = pool.allocF64(nTot);
      let lb: ptr<f64> = pool.allocF64(nTot);
      let ub: ptr<f64> = pool.allocF64(nTot);
      let deltaU: ptr<f64> = pool.allocF64(nTot);
      let grad: ptr<f64> = pool.allocF64(nTot);
      let d: ptr<f64> = pool.allocF64(nTot);
      let xCand: ptr<f64> = pool.allocF64(nTot);
      let freeIdx: ptr<i32> = pool.allocI32(nTot);
      let lMat: ptr<f64> = pool.allocF64(nTot * nTot);
      let sol: ptr<f64> = pool.allocF64(nTot);
      costOut = nmpcRtiLinearKernel(
        self, xCurrent, xRef, aDisc, bDisc, innerIters,
        hMat, gVec, lb, ub, deltaU, grad, d, xCand, freeIdx, lMat, sol
      );
    }
    return costOut;
  }
}

@no_gc
export fn nmpcShiftKernel(c: ptr<NmpcController>): void {
  let n: i32 = c.horizon;
  let nu: i32 = c.nu;
  for (let k: i32 = 0; k < n - 1; k += 1) {
    for (let j: i32 = 0; j < nu; j += 1) c.warmU[k * nu + j] = c.warmU[(k + 1) * nu + j];
  }
}

@no_gc
export fn nmpcEvalCostKernel(c: ptr<NmpcController>, xRef: ptr<f64>): f64 {
  let n: i32 = c.horizon;
  let nx: i32 = c.nx;
  let nu: i32 = c.nu;
  let cost: f64 = 0.0;
  for (let k: i32 = 0; k < n; k += 1) {
    for (let i: i32 = 0; i < nx; i += 1) {
      let d: f64 = c.xTraj[k * nx + i] - xRef[i];
      cost += 0.5 * c.qDiag[i] * d * d;
    }
    for (let j: i32 = 0; j < nu; j += 1) {
      let u: f64 = c.warmU[k * nu + j];
      cost += 0.5 * c.rDiag[j] * u * u;
    }
  }
  for (let i: i32 = 0; i < nx; i += 1) {
    let d: f64 = c.xTraj[n * nx + i] - xRef[i];
    cost += 0.5 * c.qfDiag[i] * d * d;
  }
  return cost;
}

@no_gc
fn nmpcRolloutLinear(c: ptr<NmpcController>, x0: ptr<f64>, aDisc: ptr<f64>, bDisc: ptr<f64>): void {
  let n: i32 = c.horizon;
  let nx: i32 = c.nx;
  let nu: i32 = c.nu;
  for (let i: i32 = 0; i < nx; i += 1) c.xTraj[i] = x0[i];
  for (let k: i32 = 0; k < n; k += 1) {
    let xkOff: i32 = k * nx;
    let xnOff: i32 = (k + 1) * nx;
    let ukOff: i32 = k * nu;
    for (let r: i32 = 0; r < nx; r += 1) {
      let s: f64 = 0.0;
      for (let j: i32 = 0; j < nx; j += 1) s += aDisc[r * nx + j] * c.xTraj[xkOff + j];
      for (let j: i32 = 0; j < nu; j += 1) s += bDisc[r * nu + j] * c.warmU[ukOff + j];
      c.xTraj[xnOff + r] = s;
    }
  }
}

@no_gc
export fn nmpcRtiLinearKernel(
  c: ptr<NmpcController>,
  xCurrent: ptr<f64>,
  xRef: ptr<f64>,
  aDisc: ptr<f64>,
  bDisc: ptr<f64>,
  innerIters: i32,
  hMat: ptr<f64>,
  gVec: ptr<f64>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  deltaU: ptr<f64>,
  grad: ptr<f64>,
  d: ptr<f64>,
  xCand: ptr<f64>,
  freeIdx: ptr<i32>,
  lMat: ptr<f64>,
  sol: ptr<f64>
): f64 {
  let n: i32 = c.horizon;
  let nx: i32 = c.nx;
  let nu: i32 = c.nu;
  let nTot: i32 = n * nu;

  nmpcShiftKernel(c);
  nmpcRolloutLinear(c, xCurrent, aDisc, bDisc);
  let bestCost: f64 = nmpcEvalCostKernel(c, xRef);

  for (let it: i32 = 0; it < innerIters; it += 1) {
    for (let i: i32 = 0; i < nx; i += 1) {
      c.lambda[n * nx + i] = c.qfDiag[i] * (c.xTraj[n * nx + i] - xRef[i]);
    }
    let k: i32 = n - 1;
    while (k >= 0) {
      for (let i: i32 = 0; i < nx; i += 1) {
        let adj: f64 = c.qDiag[i] * (c.xTraj[k * nx + i] - xRef[i]);
        for (let r: i32 = 0; r < nx; r += 1) adj += aDisc[r * nx + i] * c.lambda[(k + 1) * nx + r];
        c.lambda[k * nx + i] = adj;
      }
      for (let j: i32 = 0; j < nu; j += 1) {
        let g: f64 = c.rDiag[j] * c.warmU[k * nu + j];
        let hDiag: f64 = c.rDiag[j];
        for (let r: i32 = 0; r < nx; r += 1) {
          let brj: f64 = bDisc[r * nu + j];
          g += brj * c.lambda[(k + 1) * nx + r];
          hDiag += brj * brj * (k == n - 1 ? c.qfDiag[r] : c.qDiag[r]);
        }
        c.gradU[k * nu + j] = g;
        c.diagHessU[k * nu + j] = hDiag > 1.0e-6 ? hDiag : 1.0e-6;
      }
      k -= 1;
    }

    for (let i: i32 = 0; i < nTot * nTot; i += 1) hMat[i] = 0.0;
    for (let kk: i32 = 0; kk < n; kk += 1) {
      for (let j: i32 = 0; j < nu; j += 1) {
        let idx: i32 = kk * nu + j;
        hMat[idx * nTot + idx] = c.diagHessU[idx];
        gVec[idx] = c.gradU[idx];
        lb[idx] = c.uMin[j] - c.warmU[idx];
        ub[idx] = c.uMax[j] - c.warmU[idx];
        deltaU[idx] = 0.0;
      }
    }
    let qpOk: bool = boxQpSolveKernel(nTot, hMat, gVec, lb, ub, deltaU, 40, 1.0e-8, grad, d, xCand, freeIdx, lMat, sol);
    let alpha: f64 = 1.0;
    let accepted: bool = false;
    for (let ls: i32 = 0; ls < 8; ls += 1) {
      for (let i: i32 = 0; i < nTot; i += 1) xCand[i] = c.warmU[i];
      for (let kk: i32 = 0; kk < n; kk += 1) {
        for (let j: i32 = 0; j < nu; j += 1) {
          let idx: i32 = kk * nu + j;
          let step: f64 = qpOk ? deltaU[idx] : -(c.gradU[idx] / c.diagHessU[idx]);
          let nv: f64 = c.warmU[idx] + alpha * step;
          if (nv < c.uMin[j]) nv = c.uMin[j];
          if (nv > c.uMax[j]) nv = c.uMax[j];
          c.warmU[idx] = nv;
        }
      }
      nmpcRolloutLinear(c, xCurrent, aDisc, bDisc);
      let cCand: f64 = nmpcEvalCostKernel(c, xRef);
      if (cCand < bestCost) {
        bestCost = cCand;
        accepted = true;
        break;
      }
      for (let i: i32 = 0; i < nTot; i += 1) c.warmU[i] = xCand[i];
      alpha *= 0.5;
    }
    if (!accepted) break;
  }
  nmpcRolloutLinear(c, xCurrent, aDisc, bDisc);
  return bestCost;
}

// ============================================================================
// 4. Hermite-Simpson Direct Collocation (DirectCollocation)
// ============================================================================

export struct DirectCollocation {
  nx: i32;
  nu: i32;
  numSegments: i32;
  dt: f64;
  penalty: f64;
  xs: ptr<f64>; // (numSegments + 1) * nx
  us: ptr<f64>; // (numSegments + 1) * nu

  fn create(pool: ptr<ScratchPool>, nx: i32, nu: i32, numSegments: i32, horizon: f64, penalty: f64): ptr<DirectCollocation> {
    let n: i32 = numSegments > 1 ? numSegments : 1;
    let dc: ptr<DirectCollocation> = pool.allocBytes(sizeof(DirectCollocation) as i32) as ptr<DirectCollocation>;
    dc.nx = nx;
    dc.nu = nu;
    dc.numSegments = n;
    dc.dt = horizon / (n as f64);
    dc.penalty = penalty;
    dc.xs = pool.allocF64((n + 1) * nx);
    dc.us = pool.allocF64((n + 1) * nu);
    return dc;
  }

  fn initLinear(self: ptr<DirectCollocation>, x0: ptr<f64>, xGoal: ptr<f64>): void {
    collocInitKernel(self, x0, xGoal);
  }

  fn hermiteMidpoint(self: ptr<DirectCollocation>, k: i32, fk: ptr<f64>, fk1: ptr<f64>, outXMid: ptr<f64>, outUMid: ptr<f64>): void {
    collocMidpointKernel(self, k, fk, fk1, outXMid, outUMid);
  }

  fn simpsonDefectNorm(self: ptr<DirectCollocation>, fKnots: ptr<f64>, fMids: ptr<f64>): f64 {
    return collocDefectNormKernel(self, fKnots, fMids);
  }

  fn gradientStep(self: ptr<DirectCollocation>, gx: ptr<f64>, gu: ptr<f64>, lr: f64): void {
    collocGradStepKernel(self, gx, gu, lr);
  }
}

@no_gc
export fn collocInitKernel(dc: ptr<DirectCollocation>, x0: ptr<f64>, xGoal: ptr<f64>): void {
  let n: i32 = dc.numSegments;
  let nx: i32 = dc.nx;
  let nu: i32 = dc.nu;
  for (let k: i32 = 0; k <= n; k += 1) {
    let alpha: f64 = (k as f64) / (n as f64);
    for (let i: i32 = 0; i < nx; i += 1) {
      dc.xs[k * nx + i] = (1.0 - alpha) * x0[i] + alpha * xGoal[i];
    }
    for (let j: i32 = 0; j < nu; j += 1) dc.us[k * nu + j] = 0.0;
  }
}

@no_gc
export fn collocMidpointKernel(dc: ptr<DirectCollocation>, k: i32, fk: ptr<f64>, fk1: ptr<f64>, outXMid: ptr<f64>, outUMid: ptr<f64>): void {
  let nx: i32 = dc.nx;
  let nu: i32 = dc.nu;
  let dt8: f64 = dc.dt / 8.0;
  for (let i: i32 = 0; i < nx; i += 1) {
    outXMid[i] = 0.5 * (dc.xs[k * nx + i] + dc.xs[(k + 1) * nx + i]) + dt8 * (fk[i] - fk1[i]);
  }
  for (let j: i32 = 0; j < nu; j += 1) {
    outUMid[j] = 0.5 * (dc.us[k * nu + j] + dc.us[(k + 1) * nu + j]);
  }
}

@no_gc
export fn collocDefectNormKernel(dc: ptr<DirectCollocation>, fKnots: ptr<f64>, fMids: ptr<f64>): f64 {
  let n: i32 = dc.numSegments;
  let nx: i32 = dc.nx;
  let dt6: f64 = dc.dt / 6.0;
  let def2: f64 = 0.0;
  for (let k: i32 = 0; k < n; k += 1) {
    for (let i: i32 = 0; i < nx; i += 1) {
      let fk: f64 = fKnots[k * nx + i];
      let fk1: f64 = fKnots[(k + 1) * nx + i];
      let fm: f64 = fMids[k * nx + i];
      let d: f64 = dc.xs[(k + 1) * nx + i] - dc.xs[k * nx + i] - dt6 * (fk + 4.0 * fm + fk1);
      def2 += d * d;
    }
  }
  return sqrtF64(def2);
}

@no_gc
export fn collocGradStepKernel(dc: ptr<DirectCollocation>, gx: ptr<f64>, gu: ptr<f64>, lr: f64): void {
  let n: i32 = dc.numSegments;
  let nx: i32 = dc.nx;
  let nu: i32 = dc.nu;
  for (let k: i32 = 1; k < n; k += 1) {
    for (let i: i32 = 0; i < nx; i += 1) dc.xs[k * nx + i] -= lr * gx[k * nx + i];
  }
  for (let k: i32 = 0; k <= n; k += 1) {
    for (let j: i32 = 0; j < nu; j += 1) dc.us[k * nu + j] -= lr * gu[k * nu + j];
  }
}

// ============================================================================
// 5. iLQR Backward Pass Kernel
// ============================================================================

@no_gc
export fn ilqrBackwardStep(
  nx: i32,
  nu: i32,
  aMat: ptr<f64>,
  bMat: ptr<f64>,
  lx: ptr<f64>,
  lu: ptr<f64>,
  lxx: ptr<f64>,
  luu: ptr<f64>,
  vx: ptr<f64>,
  vxx: ptr<f64>,
  reg: f64,
  work: ptr<f64>, // 2*nx + 3*nu + nx*nx + nu*nu + nu*nx
  pivNu: ptr<i32>,
  outKff: ptr<f64>,
  outKfb: ptr<f64>
): bool {
  let base: usize = work as usize;
  let qx: ptr<f64> = base as ptr<f64>;
  let qu: ptr<f64> = (base + ((nx * 8) as usize)) as ptr<f64>;
  let rhsNu: ptr<f64> = (base + (((nx + nu) * 8) as usize)) as ptr<f64>;
  let solNu: ptr<f64> = (base + (((nx + 2 * nu) * 8) as usize)) as ptr<f64>;
  let qxx: ptr<f64> = (base + (((nx + 3 * nu) * 8) as usize)) as ptr<f64>;
  let quu: ptr<f64> = (base + (((nx + 3 * nu + nx * nx) * 8) as usize)) as ptr<f64>;
  let qux: ptr<f64> = (base + (((nx + 3 * nu + nx * nx + nu * nu) * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 0; i < nx; i += 1) {
    let s: f64 = lx[i];
    for (let r: i32 = 0; r < nx; r += 1) s += aMat[r * nx + i] * vx[r];
    qx[i] = s;
  }
  for (let i: i32 = 0; i < nu; i += 1) {
    let s: f64 = lu[i];
    for (let r: i32 = 0; r < nx; r += 1) s += bMat[r * nu + i] * vx[r];
    qu[i] = s;
  }
  for (let i: i32 = 0; i < nx * nx; i += 1) qxx[i] = lxx[i];
  for (let i: i32 = 0; i < nu * nu; i += 1) quu[i] = luu[i];
  for (let i: i32 = 0; i < nu; i += 1) quu[i * nu + i] += reg;
  for (let i: i32 = 0; i < nu * nx; i += 1) qux[i] = 0.0;

  for (let r: i32 = 0; r < nx; r += 1) {
    for (let c: i32 = 0; c < nx; c += 1) {
      let vrc: f64 = vxx[r * nx + c];
      if (vrc == 0.0) continue;
      for (let i: i32 = 0; i < nx; i += 1) {
        let ari: f64 = aMat[r * nx + i];
        for (let j: i32 = 0; j < nx; j += 1) qxx[i * nx + j] += ari * vrc * aMat[c * nx + j];
      }
      for (let i: i32 = 0; i < nu; i += 1) {
        let bri: f64 = bMat[r * nu + i];
        for (let j: i32 = 0; j < nu; j += 1) quu[i * nu + j] += bri * vrc * bMat[c * nu + j];
        for (let j: i32 = 0; j < nx; j += 1) qux[i * nx + j] += bri * vrc * aMat[c * nx + j];
      }
    }
  }
  if (!luFactorF64(nu, quu, pivNu)) return false;
  for (let i: i32 = 0; i < nu; i += 1) rhsNu[i] = -qu[i];
  luSolveF64(nu, quu, pivNu, rhsNu, outKff);
  for (let col: i32 = 0; col < nx; col += 1) {
    for (let i: i32 = 0; i < nu; i += 1) rhsNu[i] = -qux[i * nx + col];
    luSolveF64(nu, quu, pivNu, rhsNu, solNu);
    for (let i: i32 = 0; i < nu; i += 1) outKfb[i * nx + col] = solNu[i];
  }

  for (let i: i32 = 0; i < nx; i += 1) {
    let s: f64 = qx[i];
    for (let j: i32 = 0; j < nu; j += 1) s += outKfb[j * nx + i] * qu[j];
    vx[i] = s;
    for (let col: i32 = 0; col < nx; col += 1) {
      let mv: f64 = qxx[i * nx + col];
      for (let j: i32 = 0; j < nu; j += 1) mv += outKfb[j * nx + i] * qux[j * nx + col];
      vxx[i * nx + col] = mv;
    }
  }
  return true;
}

// ============================================================================
// 6. DGKF H-Infinity Control Synthesis (HinfSynthesizer)
// ============================================================================

export struct HinfSynthesizer {
  n: i32;
  nw: i32;
  nu: i32;
  nz: i32;
  converged: bool;
  gamma: f64;
  achievedNorm: f64;
  kGain: ptr<f64>;    // nu * n
  xRiccati: ptr<f64>; // n * n
  acl: ptr<f64>;      // n * n

  fn create(pool: ptr<ScratchPool>, n: i32, nw: i32, nu: i32, nz: i32): ptr<HinfSynthesizer> {
    let hs: ptr<HinfSynthesizer> = pool.allocBytes(sizeof(HinfSynthesizer) as i32) as ptr<HinfSynthesizer>;
    hs.n = n;
    hs.nw = nw;
    hs.nu = nu;
    hs.nz = nz;
    hs.converged = false;
    hs.gamma = 1.0e308;
    hs.achievedNorm = 1.0e308;
    hs.kGain = pool.allocF64(nu * n > 0 ? nu * n : 1);
    hs.xRiccati = pool.allocF64(n * n > 0 ? n * n : 1);
    hs.acl = pool.allocF64(n * n > 0 ? n * n : 1);
    return hs;
  }

  fn synthesizeStateFeedback(
    self: ptr<HinfSynthesizer>,
    pool: ptr<ScratchPool>,
    aMat: ptr<f64>,
    b1Mat: ptr<f64>,
    b2Mat: ptr<f64>,
    c1Mat: ptr<f64>,
    rMat: ptr<f64>,
    gMin: f64,
    gMax: f64,
    gTol: f64,
    maxGammaIter: i32
  ): bool {
    let ok: bool = false;
    with (pool.scope()) {
      let n: i32 = self.n;
      let nu: i32 = self.nu;
      let nw: i32 = self.nw;
      let nz: i32 = self.nz;
      let m: i32 = 2 * n;
      let rInv: ptr<f64> = pool.allocF64(nu * nu);
      let qMat: ptr<f64> = pool.allocF64(n * n);
      let b2rB2t: ptr<f64> = pool.allocF64(n * n);
      let b1B1t: ptr<f64> = pool.allocF64(n * n);
      let sMat: ptr<f64> = pool.allocF64(n * n);
      let xTry: ptr<f64> = pool.allocF64(n * n);
      let kTry: ptr<f64> = pool.allocF64(nu * n);
      let aclTry: ptr<f64> = pool.allocF64(n * n);
      let ccl: ptr<f64> = pool.allocF64((nz + nu) * n);
      let hHam: ptr<f64> = pool.allocF64(m * m);
      let hInv: ptr<f64> = pool.allocF64(m * m);
      let lhs: ptr<f64> = pool.allocF64(n * n);
      let rhsMat: ptr<f64> = pool.allocF64(n * n);
      let w12: ptr<f64> = pool.allocF64(n * n);
      let w22: ptr<f64> = pool.allocF64(n * n);
      let negW11: ptr<f64> = pool.allocF64(n * n);
      let negW21: ptr<f64> = pool.allocF64(n * n);
      let m2n: ptr<f64> = pool.allocF64(m * m);
      let pivM: ptr<i32> = pool.allocI32(m);
      let colM: ptr<f64> = pool.allocF64(m);
      let rhsM: ptr<f64> = pool.allocF64(m);
      let pivN: ptr<i32> = pool.allocI32(n);
      let colN: ptr<f64> = pool.allocF64(n);
      let rhsN: ptr<f64> = pool.allocF64(n);
      let pivU: ptr<i32> = pool.allocI32(nu);
      let colU: ptr<f64> = pool.allocF64(nu);
      let rhsU: ptr<f64> = pool.allocF64(nu);
      let tmpNuN: ptr<f64> = pool.allocF64(nu * n);
      ok = hinfSynthKernel(
        self, aMat, b1Mat, b2Mat, c1Mat, rMat, gMin, gMax, gTol, maxGammaIter,
        rInv, qMat, b2rB2t, b1B1t, sMat, xTry, kTry, aclTry, ccl,
        hHam, hInv, lhs, rhsMat, w12, w22, negW11, negW21, m2n,
        pivM, colM, rhsM, pivN, colN, rhsN, pivU, colU, rhsU, tmpNuN
      );
    }
    return ok;
  }
}

@no_gc
fn invertDenseKernel(n: i32, aIn: ptr<f64>, tmpA: ptr<f64>, piv: ptr<i32>, rhs: ptr<f64>, col: ptr<f64>, outInv: ptr<f64>): bool {
  for (let i: i32 = 0; i < n * n; i += 1) tmpA[i] = aIn[i];
  if (!luFactorF64(n, tmpA, piv)) return false;
  for (let j: i32 = 0; j < n; j += 1) {
    for (let i: i32 = 0; i < n; i += 1) rhs[i] = i == j ? 1.0 : 0.0;
    luSolveF64(n, tmpA, piv, rhs, col);
    for (let i: i32 = 0; i < n; i += 1) {
      if (!isFiniteF64(col[i])) return false;
      outInv[i * n + j] = col[i];
    }
  }
  return true;
}

@no_gc
fn isPsdSymKernel(n: i32, xMat: ptr<f64>, lMat: ptr<f64>): bool {
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j <= i; j += 1) {
      let s: f64 = 0.5 * (xMat[i * n + j] + xMat[j * n + i]);
      for (let k: i32 = 0; k < j; k += 1) s -= lMat[i * n + k] * lMat[j * n + k];
      if (i == j) {
        if (s < -1.0e-9 || !isFiniteF64(s)) return false;
        lMat[i * n + i] = s > 0.0 ? sqrtF64(s) : 0.0;
      } else {
        let d: f64 = lMat[j * n + j];
        lMat[i * n + j] = d > 1.0e-12 ? s / d : 0.0;
      }
    }
  }
  return true;
}

@no_gc
export fn hinfRiccatiSignKernel(
  n: i32,
  aMat: ptr<f64>,
  sMat: ptr<f64>,
  qMat: ptr<f64>,
  outX: ptr<f64>,
  hHam: ptr<f64>,
  hInv: ptr<f64>,
  m2n: ptr<f64>,
  pivM: ptr<i32>,
  colM: ptr<f64>,
  rhsM: ptr<f64>,
  w12: ptr<f64>,
  w22: ptr<f64>,
  negW11: ptr<f64>,
  negW21: ptr<f64>,
  lhs: ptr<f64>,
  rhsMat: ptr<f64>,
  pivN: ptr<i32>,
  colN: ptr<f64>,
  rhsN: ptr<f64>
): bool {
  let m: i32 = 2 * n;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      hHam[i * m + j] = aMat[i * n + j];
      hHam[i * m + (n + j)] = -sMat[i * n + j];
      hHam[(n + i) * m + j] = -qMat[i * n + j];
      hHam[(n + i) * m + (n + j)] = -aMat[j * n + i];
    }
  }
  for (let iter: i32 = 0; iter < 50; iter += 1) {
    if (!invertDenseKernel(m, hHam, m2n, pivM, rhsM, colM, hInv)) return false;
    let diffNorm: f64 = 0.0;
    for (let i: i32 = 0; i < m * m; i += 1) {
      let v: f64 = 0.5 * (hHam[i] + hInv[i]);
      diffNorm += fabs(v - hHam[i]);
      hHam[i] = v;
    }
    if (diffNorm < 1.0e-11 * (m as f64)) break;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      w12[i * n + j] = hHam[i * m + (n + j)];
      negW11[i * n + j] = -(hHam[i * m + j] + (i == j ? 1.0 : 0.0));
      negW21[i * n + j] = -hHam[(n + i) * m + j];
      w22[i * n + j] = hHam[(n + i) * m + (n + j)] + (i == j ? 1.0 : 0.0);
    }
  }
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let sl: f64 = 0.0;
      let sr: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        sl += w12[k * n + i] * w12[k * n + j] + w22[k * n + i] * w22[k * n + j];
        sr += w12[k * n + i] * negW11[k * n + j] + w22[k * n + i] * negW21[k * n + j];
      }
      lhs[i * n + j] = sl;
      rhsMat[i * n + j] = sr;
    }
  }
  if (!invertDenseKernel(n, lhs, hInv, pivN, rhsN, colN, outX)) return false;
  // outX holds lhsInv; multiply outX = lhsInv * rhsMat using hInv as temp
  for (let i: i32 = 0; i < n * n; i += 1) hInv[i] = outX[i];
  gemmF64(n, n, n, 1.0, hInv, rhsMat, 0.0, outX);
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      let avg: f64 = 0.5 * (outX[i * n + j] + outX[j * n + i]);
      outX[i * n + j] = avg;
      outX[j * n + i] = avg;
    }
  }
  // Verify Riccati residual A^T X + X A - X S X + Q
  // Use hInv for X*S, lhs for At*X + X*A + Q, rhsMat for X*S*X
  gemmF64(n, n, n, 1.0, outX, sMat, 0.0, hInv);
  gemmF64(n, n, n, 1.0, hInv, outX, 0.0, rhsMat);
  let resSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let atx: f64 = 0.0;
      let xa: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        atx += aMat[k * n + i] * outX[k * n + j];
        xa += outX[i * n + k] * aMat[k * n + j];
      }
      let r: f64 = atx + xa - rhsMat[i * n + j] + qMat[i * n + j];
      resSq += r * r;
    }
  }
  if (sqrtF64(resSq) > 1.0e-4) return false;
  return isPsdSymKernel(n, outX, hInv);
}

@no_gc
export fn hinfComputeNormKernel(
  n: i32,
  nw: i32,
  nz: i32,
  acl: ptr<f64>,
  b1: ptr<f64>,
  ccl: ptr<f64>,
  m2n: ptr<f64>,
  pivM: ptr<i32>,
  rhsM: ptr<f64>,
  solM: ptr<f64>
): f64 {
  let m: i32 = 2 * n;
  let maxNorm: f64 = 0.0;
  for (let step: i32 = 0; step <= 40; step += 1) {
    let w: f64 = step == 0 ? 0.0 : powF64(10.0, -3.0 + (step as f64) * 0.15);
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        let negA: f64 = -acl[i * n + j];
        m2n[i * m + j] = negA;
        m2n[(n + i) * m + (n + j)] = negA;
        m2n[i * m + (n + j)] = i == j ? -w : 0.0;
        m2n[(n + i) * m + j] = i == j ? w : 0.0;
      }
    }
    if (!luFactorF64(m, m2n, pivM)) continue;
    let frobSq: f64 = 0.0;
    for (let col: i32 = 0; col < nw; col += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        rhsM[i] = b1[i * nw + col];
        rhsM[n + i] = 0.0;
      }
      luSolveF64(m, m2n, pivM, rhsM, solM);
      for (let r: i32 = 0; r < nz; r += 1) {
        let re: f64 = 0.0;
        let im: f64 = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          re += ccl[r * n + i] * solM[i];
          im += ccl[r * n + i] * solM[n + i];
        }
        frobSq += re * re + im * im;
      }
    }
    let normVal: f64 = sqrtF64(frobSq);
    if (isFiniteF64(normVal) && normVal > maxNorm) maxNorm = normVal;
  }
  return maxNorm;
}

@no_gc
export fn hinfSynthKernel(
  hs: ptr<HinfSynthesizer>,
  aMat: ptr<f64>,
  b1Mat: ptr<f64>,
  b2Mat: ptr<f64>,
  c1Mat: ptr<f64>,
  rMat: ptr<f64>,
  gMin: f64,
  gMax: f64,
  gTol: f64,
  maxGammaIter: i32,
  rInv: ptr<f64>,
  qMat: ptr<f64>,
  b2rB2t: ptr<f64>,
  b1B1t: ptr<f64>,
  sMat: ptr<f64>,
  xTry: ptr<f64>,
  kTry: ptr<f64>,
  aclTry: ptr<f64>,
  ccl: ptr<f64>,
  hHam: ptr<f64>,
  hInv: ptr<f64>,
  lhs: ptr<f64>,
  rhsMat: ptr<f64>,
  w12: ptr<f64>,
  w22: ptr<f64>,
  negW11: ptr<f64>,
  negW21: ptr<f64>,
  m2n: ptr<f64>,
  pivM: ptr<i32>,
  colM: ptr<f64>,
  rhsM: ptr<f64>,
  pivN: ptr<i32>,
  colN: ptr<f64>,
  rhsN: ptr<f64>,
  pivU: ptr<i32>,
  colU: ptr<f64>,
  rhsU: ptr<f64>,
  tmpNuN: ptr<f64>
): bool {
  let n: i32 = hs.n;
  let nu: i32 = hs.nu;
  let nw: i32 = hs.nw;
  let nz: i32 = hs.nz;

  if ((rMat as usize) != 0) {
    if (!invertDenseKernel(nu, rMat, hInv, pivU, rhsU, colU, rInv)) return false;
  } else {
    for (let i: i32 = 0; i < nu * nu; i += 1) rInv[i] = 0.0;
    for (let i: i32 = 0; i < nu; i += 1) rInv[i * nu + i] = 1.0;
  }

  // Q = C1^T * C1
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < nz; k += 1) s += c1Mat[k * n + i] * c1Mat[k * n + j];
      qMat[i * n + j] = s;
    }
  }
  // B1 * B1^T
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < nw; k += 1) s += b1Mat[i * nw + k] * b1Mat[j * nw + k];
      b1B1t[i * n + j] = s;
    }
  }
  // tmpNuN = R^-1 * B2^T (nu x n), B2RinvB2t = B2 * tmpNuN (n x n)
  for (let i: i32 = 0; i < nu; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < nu; k += 1) s += rInv[i * nu + k] * b2Mat[j * nu + k];
      tmpNuN[i * n + j] = s;
    }
  }
  gemmF64(n, n, nu, 1.0, b2Mat, tmpNuN, 0.0, b2rB2t);

  let gLo: f64 = gMin;
  let gHi: f64 = gMax;
  let hasBest: bool = false;
  let bestGamma: f64 = gHi;
  let bestNorm: f64 = 1.0e308;

  for (let iter: i32 = 0; iter <= maxGammaIter; iter += 1) {
    let gCand: f64 = iter == 0 ? gHi : 0.5 * (gLo + gHi);
    if (iter > 0 && (gHi - gLo) / (gHi > 1.0e-6 ? gHi : 1.0e-6) <= gTol) break;

    let invG2: f64 = 1.0 / (gCand * gCand);
    for (let i: i32 = 0; i < n * n; i += 1) sMat[i] = b2rB2t[i] - invG2 * b1B1t[i];
    let okRic: bool = hinfRiccatiSignKernel(
      n, aMat, sMat, qMat, xTry,
      hHam, hInv, m2n, pivM, colM, rhsM, w12, w22, negW11, negW21, lhs, rhsMat, pivN, colN, rhsN
    );
    let okGamma: bool = false;
    let normVal: f64 = 1.0e308;
    if (okRic) {
      gemmF64(nu, n, n, 1.0, tmpNuN, xTry, 0.0, kTry);
      for (let i: i32 = 0; i < n * n; i += 1) aclTry[i] = aMat[i];
      gemmF64(n, n, nu, -1.0, b2Mat, kTry, 1.0, aclTry);
      for (let r: i32 = 0; r < nz; r += 1) {
        for (let c: i32 = 0; c < n; c += 1) ccl[r * n + c] = c1Mat[r * n + c];
      }
      for (let r: i32 = 0; r < nu; r += 1) {
        for (let c: i32 = 0; c < n; c += 1) ccl[(nz + r) * n + c] = -kTry[r * n + c];
      }
      normVal = hinfComputeNormKernel(n, nw, nz + nu, aclTry, b1Mat, ccl, m2n, pivM, rhsM, colM);
      if (isFiniteF64(normVal) && normVal <= gCand * 1.02) okGamma = true;
    }

    if (iter == 0 && !okGamma) return false;
    if (okGamma) {
      hasBest = true;
      bestGamma = gCand;
      bestNorm = normVal;
      for (let i: i32 = 0; i < nu * n; i += 1) hs.kGain[i] = kTry[i];
      for (let i: i32 = 0; i < n * n; i += 1) hs.xRiccati[i] = xTry[i];
      for (let i: i32 = 0; i < n * n; i += 1) hs.acl[i] = aclTry[i];
      gHi = gCand;
    } else {
      gLo = gCand;
    }
  }
  hs.converged = hasBest;
  hs.gamma = bestGamma;
  hs.achievedNorm = bestNorm;
  return hasBest;
}
