// SPDX-License-Identifier: AGPL-3.0-or-later
// Lambda-Continuation Homotopy Initialization Solver with Adaptive Step Halving.
// Ported from packages/runtime/src/dae/wasm_init/homotopy_strategies.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, fmax, fmin, isFiniteF64 } from "../math/elementary";
import { AdTape } from "../math/sparse-hessian";

export enum HomotopyStrategy {
  Residual = 0,
  FixedPoint = 1,
  Symbolic = 2,
  Parameter = 3,
  Operator = 4,
  Auto = 5
}

export enum HomotopyStatus {
  Pending = 0,
  Converged = 1,
  Diverged = 2,
  MaxStepsReached = 3,
  SingularJacobian = 4,
  StepUnderflow = 5
}

// State machine phases for reverse-communication homotopy continuation
enum RcPhase {
  Idle = 0,
  NewtonEval = 1,
  LineSearchTrial = 2,
  FinalVerify = 3,
  Done = 4
}

@no_gc
fn isFiniteVec(v: ptr<f64>, n: i32): bool {
  for (let i: i32 = 0; i < n; i += 1) {
    if (!isFiniteF64(v[i])) return false;
  }
  return true;
}

@no_gc
fn vecL1Norm(v: ptr<f64>, n: i32): f64 {
  let s: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let x: f64 = v[i];
    if (!isFiniteF64(x)) return x;
    s += fabs(x);
  }
  return s;
}

// Solves J * dz = rhs via LU; if singular, falls back to Tikhonov (J^T J + mu I) * dz = J^T rhs.
@no_gc
export fn solveLinearOrTikhonov(
  jMat: ptr<f64>,
  rhs: ptr<f64>,
  n: i32,
  outDz: ptr<f64>,
  workMat: ptr<f64>, // n * n
  workRhs: ptr<f64>, // n
  piv: ptr<i32>,     // n
  baseMu: f64
): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n * n; i += 1) workMat[i] = jMat[i];
  if (luFactorF64(n, workMat, piv)) {
    luSolveF64(n, workMat, piv, rhs, outDz);
    if (isFiniteVec(outDz, n)) return true;
  }

  // Tikhonov regularization ladder: (J^T J + mu * I) * dz = J^T * rhs
  let mu: f64 = baseMu > 0.0 ? baseMu : 1.0e-5;
  for (let attempt: i32 = 0; attempt < 6; attempt += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      let g: f64 = 0.0;
      for (let k: i32 = 0; k < n; k += 1) {
        g += jMat[k * n + i] * rhs[k];
      }
      workRhs[i] = g;
      for (let j: i32 = 0; j < n; j += 1) {
        let s: f64 = 0.0;
        for (let k: i32 = 0; k < n; k += 1) {
          s += jMat[k * n + i] * jMat[k * n + j];
        }
        if (i == j) s += mu;
        workMat[i * n + j] = s;
      }
    }
    if (luFactorF64(n, workMat, piv)) {
      luSolveF64(n, workMat, piv, workRhs, outDz);
      if (isFiniteVec(outDz, n)) return true;
    }
    mu *= 10.0;
  }
  return false;
}

export struct HomotopySolver {
  n: i32;
  strategy: HomotopyStrategy;
  activeStrategy: HomotopyStrategy;
  status: HomotopyStatus;

  lambda: f64;
  targetLambda: f64;
  prevLambda: f64;
  lambdaStep: f64;
  initialStep: f64;
  minStep: f64;
  maxGrowth: f64;
  dampingFactor: f64;
  tol: f64;
  maxSteps: i32;
  maxNewtonIter: i32;

  iterations: i32;
  stepsAccepted: i32;
  stepsRejected: i32;
  residualNorm: f64;
  hasPrev: bool;
  hasBounds: bool;

  // Owned SoA state buffers (length n or n*n)
  z0: ptr<f64>;
  z: ptr<f64>;
  zSaved: ptr<f64>;
  zPrev: ptr<f64>;
  zOrig: ptr<f64>;
  r0: ptr<f64>;
  j0: ptr<f64>;
  diagScale: ptr<f64>;
  lb: ptr<f64>;
  ub: ptr<f64>;
  nominal: ptr<f64>;

  // Reverse-communication state
  rcPhase: i32;
  rcNewtonIter: i32;
  rcAlpha: f64;
  rcMinAlpha: f64;
  rcBaseNorm: f64;
  rcEvalNeedJac: bool;
  rcDz: ptr<f64>;
  rcH: ptr<f64>;
  rcJ: ptr<f64>;
  rcNegH: ptr<f64>;
  rcWorkMat: ptr<f64>;
  rcWorkRhs: ptr<f64>;
  rcPiv: ptr<i32>;

  pool: ptr<ScratchPool>;
  ownsPool: bool;

  export fn create(n: i32, strategy: HomotopyStrategy, pool: ptr<ScratchPool>): ptr<HomotopySolver> {
    let dim: i32 = n > 0 ? n : 1;
    let s: ptr<HomotopySolver> = stdAlloc(sizeof(HomotopySolver) as i32) as ptr<HomotopySolver>;
    s.n = n;
    s.strategy = strategy;
    s.activeStrategy = strategy;
    s.status = HomotopyStatus.Pending;

    s.lambda = 0.0;
    s.targetLambda = 0.0;
    s.prevLambda = 0.0;
    s.initialStep = strategy == HomotopyStrategy.FixedPoint ? 0.05 : 0.1;
    s.lambdaStep = s.initialStep;
    s.minStep = 1.0e-6;
    s.maxGrowth = strategy == HomotopyStrategy.FixedPoint ? 1.3 : 1.5;
    s.dampingFactor = 1.0;
    s.tol = 1.0e-10;
    s.maxSteps = 100;
    s.maxNewtonIter = 25;

    s.iterations = 0;
    s.stepsAccepted = 0;
    s.stepsRejected = 0;
    s.residualNorm = 0.0;
    s.hasPrev = false;
    s.hasBounds = false;

    s.z0 = stdAlloc(dim * 8) as ptr<f64>;
    s.z = stdAlloc(dim * 8) as ptr<f64>;
    s.zSaved = stdAlloc(dim * 8) as ptr<f64>;
    s.zPrev = stdAlloc(dim * 8) as ptr<f64>;
    s.zOrig = stdAlloc(dim * 8) as ptr<f64>;
    s.r0 = stdAlloc(dim * 8) as ptr<f64>;
    s.j0 = stdAlloc(dim * dim * 8) as ptr<f64>;
    s.diagScale = stdAlloc(dim * 8) as ptr<f64>;
    s.lb = stdAlloc(dim * 8) as ptr<f64>;
    s.ub = stdAlloc(dim * 8) as ptr<f64>;
    s.nominal = stdAlloc(dim * 8) as ptr<f64>;

    for (let i: i32 = 0; i < dim; i += 1) {
      s.diagScale[i] = 1.0;
      s.nominal[i] = 1.0;
      s.lb[i] = -1.0e30;
      s.ub[i] = 1.0e30;
    }

    s.rcPhase = RcPhase.Idle as i32;
    s.rcNewtonIter = 0;
    s.rcAlpha = 1.0;
    s.rcMinAlpha = 1.0e-6;
    s.rcBaseNorm = 0.0;
    s.rcEvalNeedJac = true;
    s.rcDz = stdAlloc(dim * 8) as ptr<f64>;
    s.rcH = stdAlloc(dim * 8) as ptr<f64>;
    s.rcJ = stdAlloc(dim * dim * 8) as ptr<f64>;
    s.rcNegH = stdAlloc(dim * 8) as ptr<f64>;
    s.rcWorkMat = stdAlloc(dim * dim * 8) as ptr<f64>;
    s.rcWorkRhs = stdAlloc(dim * 8) as ptr<f64>;
    s.rcPiv = stdAlloc(dim * 4) as ptr<i32>;

    if ((pool as usize) == 0) {
      s.pool = scratchPoolNew(16384);
      s.ownsPool = true;
    } else {
      s.pool = pool;
      s.ownsPool = false;
    }
    return s;
  }

  export fn dispose(self: ptr<HomotopySolver>): void {
    if (self.ownsPool && (self.pool as usize) != 0) {
      self.pool.dispose();
      self.pool = 0 as ptr<ScratchPool>;
    }
  }

  export fn setOptions(
    self: ptr<HomotopySolver>,
    initialStep: f64,
    maxGrowth: f64,
    dampingFactor: f64,
    tol: f64,
    maxSteps: i32
  ): void {
    if (initialStep > 0.0) {
      self.initialStep = initialStep;
      self.lambdaStep = initialStep;
    }
    if (maxGrowth >= 1.0) self.maxGrowth = maxGrowth;
    if (dampingFactor > 0.0 && dampingFactor <= 1.0) self.dampingFactor = dampingFactor;
    if (tol > 0.0) self.tol = tol;
    if (maxSteps > 0) self.maxSteps = maxSteps;
  }

  export fn setBounds(self: ptr<HomotopySolver>, lb: ptr<f64>, ub: ptr<f64>, nominal: ptr<f64>): void {
    self.hasBounds = true;
    for (let i: i32 = 0; i < self.n; i += 1) {
      if ((lb as usize) != 0) self.lb[i] = lb[i];
      if ((ub as usize) != 0) self.ub[i] = ub[i];
      if ((nominal as usize) != 0) self.nominal[i] = nominal[i] > 1.0e-12 ? nominal[i] : 1.0;
    }
  }

  export fn clampBound(self: ptr<HomotopySolver>, idx: i32, val: f64): f64 {
    if (!self.hasBounds) return val;
    let v: f64 = val;
    if (v < self.lb[idx]) v = self.lb[idx];
    if (v > self.ub[idx]) v = self.ub[idx];
    return v;
  }

  export fn transformSystem(
    self: ptr<HomotopySolver>,
    strat: HomotopyStrategy,
    lam: f64,
    rVec: ptr<f64>,
    jMat: ptr<f64>,
    outH: ptr<f64>,
    outJ: ptr<f64>,
    computeJac: bool
  ): f64 {
    let n: i32 = self.n;
    let oneMinus: f64 = 1.0 - lam;
    let norm: f64 = 0.0;

    for (let row: i32 = 0; row < n; row += 1) {
      let ri: f64 = rVec[row];
      if (!isFiniteF64(ri)) return ri;
      let dzRow: f64 = self.z[row] - self.z0[row];
      let hi: f64 = 0.0;
      match (strat) {
        Residual => {
          hi = lam * ri + oneMinus * dzRow;
        },
        FixedPoint => {
          hi = lam * ri + oneMinus * self.diagScale[row] * dzRow;
        },
        Symbolic => {
          let linR: f64 = self.r0[row];
          let rOff: i32 = row * n;
          for (let col: i32 = 0; col < n; col += 1) {
            linR += self.j0[rOff + col] * (self.z[col] - self.z0[col]);
          }
          hi = lam * ri + oneMinus * linR;
        },
        Parameter => {
          hi = ri + oneMinus * 1.0e-2 * dzRow;
        },
        Operator => {
          hi = ri;
        },
        _ => {
          hi = lam * ri + oneMinus * dzRow;
        }
      }
      if (!isFiniteF64(hi)) return hi;
      outH[row] = hi;
      norm += fabs(hi);

      if (computeJac && (outJ as usize) != 0 && (jMat as usize) != 0) {
        let rOff: i32 = row * n;
        for (let col: i32 = 0; col < n; col += 1) {
          let dRdz: f64 = jMat[rOff + col];
          let jVal: f64 = 0.0;
          match (strat) {
            Residual => {
              jVal = lam * dRdz + (row == col ? oneMinus : 0.0);
            },
            FixedPoint => {
              jVal = lam * dRdz + (row == col ? oneMinus * self.diagScale[row] : 0.0);
            },
            Symbolic => {
              jVal = lam * dRdz + oneMinus * self.j0[rOff + col];
            },
            Parameter => {
              jVal = dRdz + (row == col ? oneMinus * 1.0e-2 : 0.0);
            },
            Operator => {
              jVal = dRdz;
            },
            _ => {
              jVal = lam * dRdz + (row == col ? oneMinus : 0.0);
            }
          }
          outJ[rOff + col] = isFiniteF64(jVal) ? jVal : 0.0;
        }
      }
    }
    return norm;
  }

  // Evaluates tape system R(z) and optionally dR/dz into caller buffers.
  export fn evalTapes(
    self: ptr<HomotopySolver>,
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    allVars: ptr<f64>,
    totalVars: i32,
    tBuf: ptr<f64>,
    dtBuf: ptr<f64>,
    gradsBuf: ptr<f64>,
    outR: ptr<f64>,
    outJ: ptr<f64>,
    needJac: bool
  ): bool {
    let n: i32 = self.n;
    for (let i: i32 = 0; i < n; i += 1) allVars[i] = self.z[i];
    for (let row: i32 = 0; row < n; row += 1) {
      let tape: ptr<AdTape> = tapes[row] as ptr<AdTape>;
      tape.evalForward(allVars, totalVars, tBuf);
      let ri: f64 = tBuf[outIndices[row]];
      if (!isFiniteF64(ri)) return false;
      outR[row] = ri;
      if (needJac) {
        tape.evalReverse(tBuf, dtBuf, outIndices[row], gradsBuf, totalVars);
        let rOff: i32 = row * n;
        for (let col: i32 = 0; col < n; col += 1) {
          let g: f64 = gradsBuf[col];
          outJ[rOff + col] = isFiniteF64(g) ? g : 0.0;
        }
      }
    }
    return true;
  }

  fn runSingleStrategyOnTapes(
    self: ptr<HomotopySolver>,
    strat: HomotopyStrategy,
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    param0: ptr<f64>,
    param1: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    let n: i32 = self.n;
    if (n <= 0) {
      self.status = HomotopyStatus.Converged;
      return HomotopyStatus.Converged;
    }

    let maxTapeLen: i32 = 1;
    for (let r: i32 = 0; r < n; r += 1) {
      let tr: ptr<AdTape> = tapes[r] as ptr<AdTape>;
      if (tr.length > maxTapeLen) maxTapeLen = tr.length;
    }

    self.activeStrategy = strat;
    self.status = HomotopyStatus.Pending;
    self.lambda = 0.0;
    self.prevLambda = 0.0;
    self.hasPrev = false;
    self.lambdaStep = strat == HomotopyStrategy.FixedPoint ? 0.05 : self.initialStep;
    let growth: f64 = strat == HomotopyStrategy.FixedPoint ? 1.3 : self.maxGrowth;
    let maxTotalIter: i32 = self.maxSteps * self.maxNewtonIter;
    self.iterations = 0;
    self.stepsAccepted = 0;
    self.stepsRejected = 0;

    for (let i: i32 = 0; i < n; i += 1) {
      self.z0[i] = z0[i];
      self.z[i] = z0[i];
      self.zSaved[i] = z0[i];
      self.zPrev[i] = z0[i];
    }

    let finalStatus: HomotopyStatus = HomotopyStatus.Diverged;

    with (scratchScope(self.pool)) {
      let tBuf: ptr<f64> = self.pool.allocF64(maxTapeLen);
      let dtBuf: ptr<f64> = self.pool.allocF64(maxTapeLen);
      let gradsBuf: ptr<f64> = self.pool.allocF64(totalVars > n ? totalVars : n);
      let allVars: ptr<f64> = self.pool.allocF64(totalVars > n ? totalVars : n);
      let rVec: ptr<f64> = self.pool.allocF64(n);
      let jMat: ptr<f64> = self.pool.allocF64(n * n);
      let hVec: ptr<f64> = self.pool.allocF64(n);
      let jH: ptr<f64> = self.pool.allocF64(n * n);
      let negH: ptr<f64> = self.pool.allocF64(n);
      let dz: ptr<f64> = self.pool.allocF64(n);
      let workMat: ptr<f64> = self.pool.allocF64(n * n);
      let workRhs: ptr<f64> = self.pool.allocF64(n);
      let piv: ptr<i32> = self.pool.allocI32(n);

      for (let k: i32 = n; k < totalVars; k += 1) {
        allVars[k] = (param1 as usize) != 0 ? param1[k - n] : 0.0;
      }

      // Precompute FixedPoint diagonal scaling or Symbolic R0 / J0 at z0
      if (strat == HomotopyStrategy.FixedPoint || strat == HomotopyStrategy.Symbolic) {
        if (self.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, true)) {
          for (let row: i32 = 0; row < n; row += 1) {
            self.r0[row] = rVec[row];
            let dDiag: f64 = jMat[row * n + row];
            let invNom: f64 = 1.0 / (self.nominal[row] > 1.0e-12 ? self.nominal[row] : 1.0);
            let sgn: f64 = dDiag < 0.0 ? -1.0 : 1.0;
            self.diagScale[row] = (isFiniteF64(dDiag) && fabs(dDiag) > 1.0e-12)
              ? sgn * fmax(fabs(dDiag), invNom)
              : invNom;
            let rOff: i32 = row * n;
            for (let col: i32 = 0; col < n; col += 1) {
              self.j0[rOff + col] = jMat[rOff + col];
            }
          }
        }
      }

      // Helper logic: solve at targetLambda using damped Newton + Armijo backtracking
      // First ensure lambda = 0 is solved
      let curTarget: f64 = 0.0;
      let solvingInit: bool = true;
      let aborted: bool = false;

      while (!aborted) {
        if (solvingInit) {
          curTarget = 0.0;
        } else {
          if (self.lambda >= 1.0 - 1.0e-12 || self.iterations >= maxTotalIter) break;
          curTarget = fmin(self.lambda + self.lambdaStep, 1.0);
          if (1.0 - curTarget < 1.0e-6) curTarget = 1.0;

          // Linear tangent extrapolation predictor
          if (self.hasPrev && self.lambda - self.prevLambda > 1.0e-9) {
            let ratio: f64 = (curTarget - self.lambda) / (self.lambda - self.prevLambda);
            let predOk: bool = true;
            for (let i: i32 = 0; i < n; i += 1) {
              let rawPred: f64 = self.zSaved[i] + ratio * (self.zSaved[i] - self.zPrev[i]);
              let clamped: f64 = self.clampBound(i, rawPred);
              if (!isFiniteF64(clamped)) {
                predOk = false;
                break;
              }
              self.z[i] = clamped;
            }
            if (!predOk) {
              for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zSaved[i];
            }
          }
        }

        if (strat == HomotopyStrategy.Parameter && (param0 as usize) != 0 && (param1 as usize) != 0) {
          for (let k: i32 = n; k < totalVars; k += 1) {
            allVars[k] = (1.0 - curTarget) * param0[k - n] + curTarget * param1[k - n];
          }
        }

        let stepTol: f64 = curTarget >= 1.0 - 1.0e-9 ? self.tol : self.tol * 10.0;
        let stepConverged: bool = false;

        for (let iter: i32 = 0; iter < self.maxNewtonIter && self.iterations < maxTotalIter; iter += 1) {
          self.iterations = self.iterations + 1;
          if (!self.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, true)) {
            break;
          }
          let hNorm: f64 = self.transformSystem(strat, curTarget, rVec, jMat, hVec, jH, true);
          if (!isFiniteF64(hNorm)) break;
          self.residualNorm = hNorm;
          if (hNorm < stepTol) {
            stepConverged = true;
            break;
          }

          for (let i: i32 = 0; i < n; i += 1) negH[i] = -hVec[i];
          if (!solveLinearOrTikhonov(jH, negH, n, dz, workMat, workRhs, piv, 1.0e-5)) {
            break;
          }

          let maxRelStep: f64 = 0.0;
          for (let i: i32 = 0; i < n; i += 1) {
            let d: f64 = dz[i];
            if (!isFiniteF64(d)) {
              maxRelStep = -1.0;
              break;
            }
            let sc: f64 = fmax(1.0, fabs(self.z[i]));
            let rel: f64 = fabs(d) / sc;
            if (rel > maxRelStep) maxRelStep = rel;
          }
          if (maxRelStep < 0.0) break;

          let initAlpha: f64 = maxRelStep > 50.0 ? fmin(self.dampingFactor, 50.0 / maxRelStep) : self.dampingFactor;
          let minAlpha: f64 = fmin(1.0e-6, initAlpha * 1.0e-4);
          for (let i: i32 = 0; i < n; i += 1) self.zOrig[i] = self.z[i];

          let alpha: f64 = initAlpha;
          let accepted: bool = false;
          while (alpha >= minAlpha) {
            let candOk: bool = true;
            for (let i: i32 = 0; i < n; i += 1) {
              let nv: f64 = self.clampBound(i, self.zOrig[i] + alpha * dz[i]);
              if (!isFiniteF64(nv) || fabs(nv) > 1.0e15) {
                candOk = false;
                break;
              }
              self.z[i] = nv;
            }
            if (candOk && self.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, false)) {
              let trialNorm: f64 = self.transformSystem(strat, curTarget, rVec, 0 as ptr<f64>, hVec, 0 as ptr<f64>, false);
              if (isFiniteF64(trialNorm) && (trialNorm < stepTol || trialNorm <= hNorm * (1.0 - 1.0e-4 * alpha))) {
                accepted = true;
                break;
              }
            }
            alpha *= 0.5;
          }

          if (!accepted) {
            for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zOrig[i];
            break;
          }
        }

        if (solvingInit) {
          if (!stepConverged) {
            for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zSaved[i];
          } else {
            for (let i: i32 = 0; i < n; i += 1) {
              self.zSaved[i] = self.z[i];
              self.zPrev[i] = self.z[i];
            }
          }
          solvingInit = false;
        } else {
          if (stepConverged) {
            for (let i: i32 = 0; i < n; i += 1) {
              self.zPrev[i] = self.zSaved[i];
              self.zSaved[i] = self.z[i];
            }
            self.prevLambda = self.lambda;
            self.hasPrev = true;
            self.lambda = curTarget;
            self.lambdaStep = fmin(self.lambdaStep * growth, 0.5);
            self.stepsAccepted = self.stepsAccepted + 1;
          } else {
            // Exact rollback + adaptive step halving
            for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zSaved[i];
            self.stepsRejected = self.stepsRejected + 1;
            self.lambdaStep *= 0.5;
            if (self.lambdaStep < self.minStep) {
              finalStatus = HomotopyStatus.StepUnderflow;
              aborted = true;
            }
          }
        }
      }

      // Restore target parameters at lambda = 1 and evaluate true residual norm
      if ((param1 as usize) != 0) {
        for (let k: i32 = n; k < totalVars; k += 1) allVars[k] = param1[k - n];
      }
      let trueFinite: bool = self.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, false);
      let trueNorm: f64 = trueFinite ? vecL1Norm(rVec, n) : 1.0e30;
      self.residualNorm = trueNorm;

      if (self.lambda >= 1.0 - 1.0e-10 && trueFinite && isFiniteF64(trueNorm) && trueNorm < 1.0e-6) {
        finalStatus = HomotopyStatus.Converged;
      } else if (!aborted) {
        finalStatus = self.iterations >= maxTotalIter ? HomotopyStatus.MaxStepsReached : HomotopyStatus.Diverged;
      }
    }

    if ((outZ as usize) != 0) {
      for (let i: i32 = 0; i < n; i += 1) outZ[i] = self.z[i];
    }
    self.status = finalStatus;
    return finalStatus;
  }

  // Solves a tape-encoded nonlinear system using the configured strategy (or Auto cascade).
  export fn solveTapes(
    self: ptr<HomotopySolver>,
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    param0: ptr<f64>,
    param1: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    if (self.strategy != HomotopyStrategy.Auto) {
      return self.runSingleStrategyOnTapes(self.strategy, tapes, outIndices, z0, param0, param1, totalVars, outZ);
    }

    let st: HomotopyStatus = self.runSingleStrategyOnTapes(
      HomotopyStrategy.Residual, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    st = self.runSingleStrategyOnTapes(
      HomotopyStrategy.FixedPoint, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    st = self.runSingleStrategyOnTapes(
      HomotopyStrategy.Symbolic, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    if ((param0 as usize) != 0 && (param1 as usize) != 0 && totalVars > self.n) {
      st = self.runSingleStrategyOnTapes(
        HomotopyStrategy.Parameter, tapes, outIndices, z0, param0, param1, totalVars, outZ
      );
      if (st == HomotopyStatus.Converged) return st;
    }
    return st;
  }

  // ============================================================================
  // Reverse-Communication Continuation API (supports Modelica `homotopy(actual, simplified)`)
  // Usage:
  //   solver.beginReverseComm(z0);
  //   while (solver.needsEval()) {
  //     evalSystem(solver.evalZ(), solver.evalLambda(), rVec, jMat, solver.evalNeedsJacobian());
  //     solver.submitEval(rVec, jMat);
  //   }
  // ============================================================================

  export fn beginReverseComm(self: ptr<HomotopySolver>, z0: ptr<f64>): void {
    let n: i32 = self.n;
    for (let i: i32 = 0; i < n; i += 1) {
      self.z0[i] = z0[i];
      self.z[i] = z0[i];
      self.zSaved[i] = z0[i];
      self.zPrev[i] = z0[i];
    }
    self.status = HomotopyStatus.Pending;
    self.activeStrategy = self.strategy == HomotopyStrategy.Auto ? HomotopyStrategy.Residual : self.strategy;
    self.lambda = 0.0;
    self.targetLambda = 0.0;
    self.prevLambda = 0.0;
    self.hasPrev = false;
    self.lambdaStep = self.initialStep;
    self.iterations = 0;
    self.stepsAccepted = 0;
    self.stepsRejected = 0;
    self.rcPhase = RcPhase.NewtonEval as i32;
    self.rcNewtonIter = 0;
    self.rcEvalNeedJac = true;
  }

  export fn needsEval(self: ptr<HomotopySolver>): bool {
    return self.rcPhase != (RcPhase.Done as i32) && self.rcPhase != (RcPhase.Idle as i32);
  }

  export fn evalZ(self: ptr<HomotopySolver>): ptr<f64> {
    return self.z;
  }

  export fn evalLambda(self: ptr<HomotopySolver>): f64 {
    return self.targetLambda;
  }

  export fn evalNeedsJacobian(self: ptr<HomotopySolver>): bool {
    return self.rcEvalNeedJac;
  }

  fn rcHandleStepFail(self: ptr<HomotopySolver>): void {
    let n: i32 = self.n;
    if (self.targetLambda == 0.0 && !self.hasPrev && self.stepsAccepted == 0 && self.lambda == 0.0) {
      // Initial lambda = 0 failed; advance anyway or fail if Operator mode
      if (self.activeStrategy == HomotopyStrategy.Operator) {
        for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.z0[i];
        self.status = HomotopyStatus.Diverged;
        self.rcPhase = RcPhase.Done as i32;
        return;
      }
      for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zSaved[i];
      self.targetLambda = fmin(self.lambdaStep, 1.0);
      self.rcNewtonIter = 0;
      self.rcPhase = RcPhase.NewtonEval as i32;
      self.rcEvalNeedJac = true;
      return;
    }

    for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zSaved[i];
    self.stepsRejected = self.stepsRejected + 1;
    self.lambdaStep *= 0.5;
    if (self.lambdaStep < self.minStep) {
      self.status = HomotopyStatus.StepUnderflow;
      self.rcPhase = RcPhase.Done as i32;
      return;
    }
    self.targetLambda = fmin(self.lambda + self.lambdaStep, 1.0);
    if (1.0 - self.targetLambda < 1.0e-6) self.targetLambda = 1.0;
    self.rcNewtonIter = 0;
    self.rcPhase = RcPhase.NewtonEval as i32;
    self.rcEvalNeedJac = true;
  }

  fn rcHandleStepSuccess(self: ptr<HomotopySolver>): void {
    let n: i32 = self.n;
    for (let i: i32 = 0; i < n; i += 1) {
      self.zPrev[i] = self.zSaved[i];
      self.zSaved[i] = self.z[i];
    }
    if (self.targetLambda > 0.0) {
      self.prevLambda = self.lambda;
      self.hasPrev = true;
      self.lambda = self.targetLambda;
      self.lambdaStep = fmin(self.lambdaStep * self.maxGrowth, 0.5);
      self.stepsAccepted = self.stepsAccepted + 1;
    }

    if (self.lambda >= 1.0 - 1.0e-12) {
      self.targetLambda = 1.0;
      self.rcPhase = RcPhase.FinalVerify as i32;
      self.rcEvalNeedJac = false;
      return;
    }

    let nextT: f64 = fmin(self.lambda + self.lambdaStep, 1.0);
    if (1.0 - nextT < 1.0e-6) nextT = 1.0;
    if (self.hasPrev && self.lambda - self.prevLambda > 1.0e-9) {
      let ratio: f64 = (nextT - self.lambda) / (self.lambda - self.prevLambda);
      for (let i: i32 = 0; i < n; i += 1) {
        let pred: f64 = self.clampBound(i, self.zSaved[i] + ratio * (self.zSaved[i] - self.zPrev[i]));
        if (isFiniteF64(pred)) self.z[i] = pred;
      }
    }
    self.targetLambda = nextT;
    self.rcNewtonIter = 0;
    self.rcPhase = RcPhase.NewtonEval as i32;
    self.rcEvalNeedJac = true;
  }

  export fn submitEval(self: ptr<HomotopySolver>, rVec: ptr<f64>, jMat: ptr<f64>): void {
    let n: i32 = self.n;
    let phase: RcPhase = self.rcPhase as RcPhase;
    let stepTol: f64 = self.targetLambda >= 1.0 - 1.0e-9 ? self.tol : self.tol * 10.0;

    match (phase) {
      FinalVerify => {
        let trueNorm: f64 = vecL1Norm(rVec, n);
        self.residualNorm = trueNorm;
        if (isFiniteF64(trueNorm) && trueNorm < 1.0e-6) {
          self.status = HomotopyStatus.Converged;
        } else {
          self.status = HomotopyStatus.Diverged;
        }
        self.rcPhase = RcPhase.Done as i32;
        return;
      },
      LineSearchTrial => {
        let trialNorm: f64 = self.transformSystem(
          self.activeStrategy, self.targetLambda, rVec, 0 as ptr<f64>, self.rcH, 0 as ptr<f64>, false
        );
        if (isFiniteF64(trialNorm) && (trialNorm < stepTol || trialNorm <= self.rcBaseNorm * (1.0 - 1.0e-4 * self.rcAlpha))) {
          self.rcNewtonIter = self.rcNewtonIter + 1;
          if (trialNorm < stepTol) {
            self.residualNorm = trialNorm;
            self.rcHandleStepSuccess();
            return;
          }
          if (self.rcNewtonIter >= self.maxNewtonIter || self.iterations >= self.maxSteps * self.maxNewtonIter) {
            self.rcHandleStepFail();
            return;
          }
          self.rcPhase = RcPhase.NewtonEval as i32;
          self.rcEvalNeedJac = true;
          return;
        }

        self.rcAlpha *= 0.5;
        if (self.rcAlpha < self.rcMinAlpha) {
          for (let i: i32 = 0; i < n; i += 1) self.z[i] = self.zOrig[i];
          self.rcHandleStepFail();
          return;
        }
        for (let i: i32 = 0; i < n; i += 1) {
          self.z[i] = self.clampBound(i, self.zOrig[i] + self.rcAlpha * self.rcDz[i]);
        }
        self.rcEvalNeedJac = false;
        return;
      },
      NewtonEval => {
        if (self.rcNewtonIter == 0 && self.targetLambda == 0.0 && self.iterations == 0 &&
            (self.activeStrategy == HomotopyStrategy.FixedPoint || self.activeStrategy == HomotopyStrategy.Symbolic)) {
          for (let row: i32 = 0; row < n; row += 1) {
            self.r0[row] = rVec[row];
            let dDiag: f64 = jMat[row * n + row];
            let invNom: f64 = 1.0 / (self.nominal[row] > 1.0e-12 ? self.nominal[row] : 1.0);
            let sgn: f64 = dDiag < 0.0 ? -1.0 : 1.0;
            self.diagScale[row] = (isFiniteF64(dDiag) && fabs(dDiag) > 1.0e-12)
              ? sgn * fmax(fabs(dDiag), invNom)
              : invNom;
            let rOff: i32 = row * n;
            for (let col: i32 = 0; col < n; col += 1) self.j0[rOff + col] = jMat[rOff + col];
          }
        }

        self.iterations = self.iterations + 1;
        let hNorm: f64 = self.transformSystem(
          self.activeStrategy, self.targetLambda, rVec, jMat, self.rcH, self.rcJ, true
        );
        if (!isFiniteF64(hNorm)) {
          self.rcHandleStepFail();
          return;
        }
        self.residualNorm = hNorm;
        if (hNorm < stepTol) {
          self.rcHandleStepSuccess();
          return;
        }

        for (let i: i32 = 0; i < n; i += 1) self.rcNegH[i] = -self.rcH[i];
        if (!solveLinearOrTikhonov(self.rcJ, self.rcNegH, n, self.rcDz, self.rcWorkMat, self.rcWorkRhs, self.rcPiv, 1.0e-5)) {
          self.rcHandleStepFail();
          return;
        }

        let maxRel: f64 = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          let sc: f64 = fmax(1.0, fabs(self.z[i]));
          let rel: f64 = fabs(self.rcDz[i]) / sc;
          if (rel > maxRel) maxRel = rel;
        }
        let initAlpha: f64 = maxRel > 50.0 ? fmin(self.dampingFactor, 50.0 / maxRel) : self.dampingFactor;
        self.rcAlpha = initAlpha;
        self.rcMinAlpha = fmin(1.0e-6, initAlpha * 1.0e-4);
        self.rcBaseNorm = hNorm;
        for (let i: i32 = 0; i < n; i += 1) {
          self.zOrig[i] = self.z[i];
          self.z[i] = self.clampBound(i, self.zOrig[i] + initAlpha * self.rcDz[i]);
        }
        self.rcPhase = RcPhase.LineSearchTrial as i32;
        self.rcEvalNeedJac = false;
        return;
      },
      _ => {
        self.rcPhase = RcPhase.Done as i32;
        return;
      }
    }
  }
}
