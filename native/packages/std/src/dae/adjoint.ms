// SPDX-License-Identifier: AGPL-3.0-or-later
// Discrete & Continuous Adjoint Sensitivity Engine for SoA DaeModel.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import { luSolveInPlace } from "../math/numeric";
import { DaeModel } from "./dae-model";
import { DaeCsrJac, daeBuildRhsSymbolicJac, daeCsrToDense, daeEvalSymbolicJac } from "./sparse-jac";

export class AdjointEngine {
  nState: i32;
  nParam: i32;
  lambdaCur: f64*;
  lambdaPrev: f64*;
  gradParam: f64*;
  stepCount: i32;
}

export function daeAdjointNew(nState: i32, nParam: i32): AdjointEngine {
  let adj: AdjointEngine = new AdjointEngine();
  adj.nState = nState if nState > 0 else 0;
  adj.nParam = nParam if nParam > 0 else 0;
  let ns: i32 = nState if nState > 0 else 1;
  let np: i32 = nParam if nParam > 0 else 1;
  unsafe {
    adj.lambdaCur = allocUninit((ns as usize) * 8usize) as f64*;
    adj.lambdaPrev = allocUninit((ns as usize) * 8usize) as f64*;
    adj.gradParam = allocUninit((np as usize) * 8usize) as f64*;
    fillBytes(adj.lambdaCur as usize, 0u8, (ns as usize) * 8usize);
    fillBytes(adj.lambdaPrev as usize, 0u8, (ns as usize) * 8usize);
    fillBytes(adj.gradParam as usize, 0u8, (np as usize) * 8usize);
  }
  adj.stepCount = 0;
  return adj;
}

export function daeAdjointReset(adj: AdjointEngine, terminalLambda: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < adj.nState; i += 1) {
      adj.lambdaCur[i] = terminalLambda[i] if (terminalLambda as usize) != 0 else 0.0;
    }
    fillBytes(adj.gradParam as usize, 0u8, ((adj.nParam if adj.nParam > 0 else 1) as usize) * 8usize);
  }
  adj.stepCount = 0;
}

// Explicit (forward-Euler) reverse-mode adjoint step:
//   lambda_k = (I + dt * J_x^T) * lambda_{k+1} + dt * dgDx
//   gradParam += dt * (J_p^T * lambda_{k+1} + dgDp)
export function daeAdjointStepExplicit(
  adj: AdjointEngine,
  dt: f64,
  jacX: f64*,
  jacP: f64*,
  dgDx: f64*,
  dgDp: f64*
): void {
  let ns: i32 = adj.nState;
  let np: i32 = adj.nParam;
  unsafe {
    for (let i: i32 = 0; i < ns; i += 1) {
      let jtLam: f64 = 0.0;
      for (let j: i32 = 0; j < ns; j += 1) {
        jtLam += jacX[j * ns + i] * adj.lambdaCur[j];
      }
      let g: f64 = dgDx[i] if (dgDx as usize) != 0 else 0.0;
      adj.lambdaPrev[i] = adj.lambdaCur[i] + dt * (jtLam + g);
    }
    if ((jacP as usize) != 0 && np > 0) {
      for (let p: i32 = 0; p < np; p += 1) {
        let jptLam: f64 = 0.0;
        for (let j: i32 = 0; j < ns; j += 1) {
          jptLam += jacP[j * np + p] * adj.lambdaCur[j];
        }
        let gp: f64 = dgDp[p] if (dgDp as usize) != 0 else 0.0;
        adj.gradParam[p] += dt * (jptLam + gp);
      }
    }
    for (let i: i32 = 0; i < ns; i += 1) {
      adj.lambdaCur[i] = adj.lambdaPrev[i];
    }
  }
  adj.stepCount += 1;
}

// Exact discrete reverse-mode adjoint step for Backward Euler (x_{k+1} - dt*f(x_{k+1}, p) = x_k):
//   Solves (I - dt * J_x^T) * mu = lambda_{k+1} + dt * dgDx
//   lambda_k = mu
//   gradParam += dt * (J_p^T * mu + dgDp)
export function daeAdjointStepImplicit(
  adj: AdjointEngine,
  dt: f64,
  jacX: f64*,
  jacP: f64*,
  dgDx: f64*,
  dgDp: f64*
): bool {
  let ns: i32 = adj.nState;
  let np: i32 = adj.nParam;
  if (ns <= 0) return false;
  let mat: f64* = 0 as f64*;
  let rhs: f64* = 0 as f64*;
  unsafe {
    mat = allocUninit(((ns * ns) as usize) * 8usize) as f64*;
    rhs = allocUninit((ns as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < ns; i += 1) {
      for (let j: i32 = 0; j < ns; j += 1) {
        let id: f64 = 1.0 if i == j else 0.0;
        // (I - dt * J_x^T)[i, j] = delta_ij - dt * J_x[j, i]
        mat[i * ns + j] = id - dt * jacX[j * ns + i];
      }
      let g: f64 = dgDx[i] if (dgDx as usize) != 0 else 0.0;
      rhs[i] = adj.lambdaCur[i] + dt * g;
    }
  }
  if (!luSolveInPlace(mat, rhs, adj.lambdaPrev, ns as isize)) return false;
  unsafe {
    if ((jacP as usize) != 0 && np > 0) {
      for (let p: i32 = 0; p < np; p += 1) {
        let jptMu: f64 = 0.0;
        for (let j: i32 = 0; j < ns; j += 1) {
          jptMu += jacP[j * np + p] * adj.lambdaPrev[j];
        }
        let gp: f64 = dgDp[p] if (dgDp as usize) != 0 else 0.0;
        adj.gradParam[p] += dt * (jptMu + gp);
      }
    }
    for (let i: i32 = 0; i < ns; i += 1) {
      adj.lambdaCur[i] = adj.lambdaPrev[i];
    }
  }
  adj.stepCount += 1;
  return true;
}

// End-to-end discrete reverse-mode adjoint sensitivity through a Backward Euler trajectory
// using symbolic Jacobians ∂f/∂x and ∂f/∂p generated directly from `DaeModel`.
// `trajX` stores `(nSteps + 1)` snapshots of the full model vector `x` (length `m.varCount`).
export function daeAdjointSolveDae(
  m: DaeModel,
  stateVars: i32*,
  paramVars: i32*,
  rhsEqs: i32*,
  nState: i32,
  nParam: i32,
  trajX: f64*,
  t0: f64,
  dt: f64,
  nSteps: i32,
  dgDxFinal: f64*,
  outGradP: f64*
): bool {
  if (nState <= 0 || nSteps <= 0) return false;
  let jacXSym: DaeCsrJac = daeBuildRhsSymbolicJac(m, rhsEqs, nState, stateVars, nState);
  let jacPSym: DaeCsrJac = daeBuildRhsSymbolicJac(m, rhsEqs, nState, paramVars, nParam);

  let adj: AdjointEngine = daeAdjointNew(nState, nParam);
  daeAdjointReset(adj, dgDxFinal);

  let jxDense: f64* = 0 as f64*;
  let jpDense: f64* = 0 as f64*;
  let dxZero: f64* = 0 as f64*;
  unsafe {
    jxDense = allocUninit(((nState * nState) as usize) * 8usize) as f64*;
    jpDense = allocUninit(((nState * (nParam if nParam > 0 else 1)) as usize) * 8usize) as f64*;
    dxZero = allocUninit((m.varCount as usize) * 8usize) as f64*;
    fillBytes(dxZero as usize, 0u8, (m.varCount as usize) * 8usize);
  }

  let stride: i32 = m.varCount;
  for (let step: i32 = nSteps; step >= 1; step -= 1) {
    let xStep: f64* = 0 as f64*;
    unsafe {
      xStep = ((trajX as usize) + ((step * stride) as usize) * 8usize) as f64*;
    }
    let tStep: f64 = t0 + (step as f64) * dt;
    daeEvalSymbolicJac(m, jacXSym, xStep, dxZero, tStep, xStep);
    daeEvalSymbolicJac(m, jacPSym, xStep, dxZero, tStep, xStep);
    daeCsrToDense(jacXSym, jxDense);
    daeCsrToDense(jacPSym, jpDense);
    if (!daeAdjointStepImplicit(adj, dt, jxDense, jpDense, 0 as f64*, 0 as f64*)) {
      return false;
    }
  }

  unsafe {
    for (let p: i32 = 0; p < nParam; p += 1) {
      outGradP[p] = adj.gradParam[p];
    }
  }
  return true;
}
