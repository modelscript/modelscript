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
function isFiniteVec(v: ptr<f64>, n: i32): bool {
  for (let i: i32 = 0; i < n; i += 1) {
    if (!isFiniteF64(v[i])) return false;
  }
  return true;
}

@no_gc
function vecL1Norm(v: ptr<f64>, n: i32): f64 {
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
export function solveLinearOrTikhonov(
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
  let mu: f64 = baseMu if baseMu > 0.0 else 1.0e-5;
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

  export create(n: i32, strategy: HomotopyStrategy, pool: ptr<ScratchPool>): ptr<HomotopySolver> {
    let dim: i32 = n if n > 0 else 1;
    let s: ptr<HomotopySolver> = stdAlloc(sizeof(HomotopySolver) as i32) as ptr<HomotopySolver>;
    s.n = n;
    s.strategy = strategy;
    s.activeStrategy = strategy;
    s.status = HomotopyStatus.Pending;

    s.lambda = 0.0;
    s.targetLambda = 0.0;
    s.prevLambda = 0.0;
    s.initialStep = 0.05 if strategy == HomotopyStrategy.FixedPoint else 0.1;
    s.lambdaStep = s.initialStep;
    s.minStep = 1.0e-6;
    s.maxGrowth = 1.3 if strategy == HomotopyStrategy.FixedPoint else 1.5;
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

  export dispose(): void {
    if (this.ownsPool && (this.pool as usize) != 0) {
      this.pool.dispose();
      this.pool = 0 as ptr<ScratchPool>;
    }
  }

  export setOptions(
    initialStep: f64,
    maxGrowth: f64,
    dampingFactor: f64,
    tol: f64,
    maxSteps: i32
  ): void {
    if (initialStep > 0.0) {
      this.initialStep = initialStep;
      this.lambdaStep = initialStep;
    }
    if (maxGrowth >= 1.0) this.maxGrowth = maxGrowth;
    if (dampingFactor > 0.0 && dampingFactor <= 1.0) this.dampingFactor = dampingFactor;
    if (tol > 0.0) this.tol = tol;
    if (maxSteps > 0) this.maxSteps = maxSteps;
  }

  export setBounds(lb: ptr<f64>, ub: ptr<f64>, nominal: ptr<f64>): void {
    this.hasBounds = true;
    for (let i: i32 = 0; i < this.n; i += 1) {
      if ((lb as usize) != 0) this.lb[i] = lb[i];
      if ((ub as usize) != 0) this.ub[i] = ub[i];
      if ((nominal as usize) != 0) this.nominal[i] = nominal[i] if nominal[i] > 1.0e-12 else 1.0;
    }
  }

  export clampBound(idx: i32, val: f64): f64 {
    if (!this.hasBounds) return val;
    let v: f64 = val;
    if (v < this.lb[idx]) v = this.lb[idx];
    if (v > this.ub[idx]) v = this.ub[idx];
    return v;
  }

  export transformSystem(
    strat: HomotopyStrategy,
    lam: f64,
    rVec: ptr<f64>,
    jMat: ptr<f64>,
    outH: ptr<f64>,
    outJ: ptr<f64>,
    computeJac: bool
  ): f64 {
    let n: i32 = this.n;
    let oneMinus: f64 = 1.0 - lam;
    let norm: f64 = 0.0;

    for (let row: i32 = 0; row < n; row += 1) {
      let ri: f64 = rVec[row];
      if (!isFiniteF64(ri)) return ri;
      let dzRow: f64 = this.z[row] - this.z0[row];
      let hi: f64 = 0.0;
      switch (strat) {
        Residual => {
          hi = lam * ri + oneMinus * dzRow;
        },
        FixedPoint => {
          hi = lam * ri + oneMinus * this.diagScale[row] * dzRow;
        },
        Symbolic => {
          let linR: f64 = this.r0[row];
          let rOff: i32 = row * n;
          for (let col: i32 = 0; col < n; col += 1) {
            linR += this.j0[rOff + col] * (this.z[col] - this.z0[col]);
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
          switch (strat) {
            Residual => {
              jVal = lam * dRdz + (oneMinus if row == col else 0.0);
            },
            FixedPoint => {
              jVal = lam * dRdz + (oneMinus * this.diagScale[row] if row == col else 0.0);
            },
            Symbolic => {
              jVal = lam * dRdz + oneMinus * this.j0[rOff + col];
            },
            Parameter => {
              jVal = dRdz + (oneMinus * 1.0e-2 if row == col else 0.0);
            },
            Operator => {
              jVal = dRdz;
            },
            _ => {
              jVal = lam * dRdz + (oneMinus if row == col else 0.0);
            }
          }
          outJ[rOff + col] = jVal if isFiniteF64(jVal) else 0.0;
        }
      }
    }
    return norm;
  }

  // Evaluates tape system R(z) and optionally dR/dz into caller buffers.
  export evalTapes(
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
    let n: i32 = this.n;
    for (let i: i32 = 0; i < n; i += 1) allVars[i] = this.z[i];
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
          outJ[rOff + col] = g if isFiniteF64(g) else 0.0;
        }
      }
    }
    return true;
  }

  runSingleStrategyOnTapes(
    strat: HomotopyStrategy,
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    param0: ptr<f64>,
    param1: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    let n: i32 = this.n;
    if (n <= 0) {
      this.status = HomotopyStatus.Converged;
      return HomotopyStatus.Converged;
    }

    let maxTapeLen: i32 = 1;
    for (let r: i32 = 0; r < n; r += 1) {
      let tr: ptr<AdTape> = tapes[r] as ptr<AdTape>;
      if (tr.length > maxTapeLen) maxTapeLen = tr.length;
    }

    this.activeStrategy = strat;
    this.status = HomotopyStatus.Pending;
    this.lambda = 0.0;
    this.prevLambda = 0.0;
    this.hasPrev = false;
    this.lambdaStep = 0.05 if strat == HomotopyStrategy.FixedPoint else this.initialStep;
    let growth: f64 = 1.3 if strat == HomotopyStrategy.FixedPoint else this.maxGrowth;
    let maxTotalIter: i32 = this.maxSteps * this.maxNewtonIter;
    this.iterations = 0;
    this.stepsAccepted = 0;
    this.stepsRejected = 0;

    for (let i: i32 = 0; i < n; i += 1) {
      this.z0[i] = z0[i];
      this.z[i] = z0[i];
      this.zSaved[i] = z0[i];
      this.zPrev[i] = z0[i];
    }

    let finalStatus: HomotopyStatus = HomotopyStatus.Diverged;

    with (scratchScope(this.pool)) {
      let tBuf: ptr<f64> = this.pool.allocF64(maxTapeLen);
      let dtBuf: ptr<f64> = this.pool.allocF64(maxTapeLen);
      let gradsBuf: ptr<f64> = this.pool.allocF64(totalVars if totalVars > n else n);
      let allVars: ptr<f64> = this.pool.allocF64(totalVars if totalVars > n else n);
      let rVec: ptr<f64> = this.pool.allocF64(n);
      let jMat: ptr<f64> = this.pool.allocF64(n * n);
      let hVec: ptr<f64> = this.pool.allocF64(n);
      let jH: ptr<f64> = this.pool.allocF64(n * n);
      let negH: ptr<f64> = this.pool.allocF64(n);
      let dz: ptr<f64> = this.pool.allocF64(n);
      let workMat: ptr<f64> = this.pool.allocF64(n * n);
      let workRhs: ptr<f64> = this.pool.allocF64(n);
      let piv: ptr<i32> = this.pool.allocI32(n);

      for (let k: i32 = n; k < totalVars; k += 1) {
        allVars[k] = param1[k - n] if (param1 as usize) != 0 else 0.0;
      }

      // Precompute FixedPoint diagonal scaling or Symbolic R0 / J0 at z0
      if (strat == HomotopyStrategy.FixedPoint || strat == HomotopyStrategy.Symbolic) {
        if (this.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, true)) {
          for (let row: i32 = 0; row < n; row += 1) {
            this.r0[row] = rVec[row];
            let dDiag: f64 = jMat[row * n + row];
            let invNom: f64 = 1.0 / (this.nominal[row] if this.nominal[row] > 1.0e-12 else 1.0);
            let sgn: f64 = -1.0 if dDiag < 0.0 else 1.0;
            this.diagScale[row] = sgn * fmax(fabs(dDiag), invNom) if (isFiniteF64(dDiag) && fabs(dDiag) > 1.0e-12) else invNom;
            let rOff: i32 = row * n;
            for (let col: i32 = 0; col < n; col += 1) {
              this.j0[rOff + col] = jMat[rOff + col];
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
          if (this.lambda >= 1.0 - 1.0e-12 || this.iterations >= maxTotalIter) break;
          curTarget = fmin(this.lambda + this.lambdaStep, 1.0);
          if (1.0 - curTarget < 1.0e-6) curTarget = 1.0;

          // Linear tangent extrapolation predictor
          if (this.hasPrev && this.lambda - this.prevLambda > 1.0e-9) {
            let ratio: f64 = (curTarget - this.lambda) / (this.lambda - this.prevLambda);
            let predOk: bool = true;
            for (let i: i32 = 0; i < n; i += 1) {
              let rawPred: f64 = this.zSaved[i] + ratio * (this.zSaved[i] - this.zPrev[i]);
              let clamped: f64 = this.clampBound(i, rawPred);
              if (!isFiniteF64(clamped)) {
                predOk = false;
                break;
              }
              this.z[i] = clamped;
            }
            if (!predOk) {
              for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zSaved[i];
            }
          }
        }

        if (strat == HomotopyStrategy.Parameter && (param0 as usize) != 0 && (param1 as usize) != 0) {
          for (let k: i32 = n; k < totalVars; k += 1) {
            allVars[k] = (1.0 - curTarget) * param0[k - n] + curTarget * param1[k - n];
          }
        }

        let stepTol: f64 = this.tol if curTarget >= 1.0 - 1.0e-9 else this.tol * 10.0;
        let stepConverged: bool = false;

        for (let iter: i32 = 0; iter < this.maxNewtonIter && this.iterations < maxTotalIter; iter += 1) {
          this.iterations = this.iterations + 1;
          if (!this.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, true)) {
            break;
          }
          let hNorm: f64 = this.transformSystem(strat, curTarget, rVec, jMat, hVec, jH, true);
          if (!isFiniteF64(hNorm)) break;
          this.residualNorm = hNorm;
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
            let sc: f64 = fmax(1.0, fabs(this.z[i]));
            let rel: f64 = fabs(d) / sc;
            if (rel > maxRelStep) maxRelStep = rel;
          }
          if (maxRelStep < 0.0) break;

          let initAlpha: f64 = fmin(this.dampingFactor, 50.0 / maxRelStep) if maxRelStep > 50.0 else this.dampingFactor;
          let minAlpha: f64 = fmin(1.0e-6, initAlpha * 1.0e-4);
          for (let i: i32 = 0; i < n; i += 1) this.zOrig[i] = this.z[i];

          let alpha: f64 = initAlpha;
          let accepted: bool = false;
          while (alpha >= minAlpha) {
            let candOk: bool = true;
            for (let i: i32 = 0; i < n; i += 1) {
              let nv: f64 = this.clampBound(i, this.zOrig[i] + alpha * dz[i]);
              if (!isFiniteF64(nv) || fabs(nv) > 1.0e15) {
                candOk = false;
                break;
              }
              this.z[i] = nv;
            }
            if (candOk && this.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, false)) {
              let trialNorm: f64 = this.transformSystem(strat, curTarget, rVec, 0 as ptr<f64>, hVec, 0 as ptr<f64>, false);
              if (isFiniteF64(trialNorm) && (trialNorm < stepTol || trialNorm <= hNorm * (1.0 - 1.0e-4 * alpha))) {
                accepted = true;
                break;
              }
            }
            alpha *= 0.5;
          }

          if (!accepted) {
            for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zOrig[i];
            break;
          }
        }

        if (solvingInit) {
          if (!stepConverged) {
            for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zSaved[i];
          } else {
            for (let i: i32 = 0; i < n; i += 1) {
              this.zSaved[i] = this.z[i];
              this.zPrev[i] = this.z[i];
            }
          }
          solvingInit = false;
        } else {
          if (stepConverged) {
            for (let i: i32 = 0; i < n; i += 1) {
              this.zPrev[i] = this.zSaved[i];
              this.zSaved[i] = this.z[i];
            }
            this.prevLambda = this.lambda;
            this.hasPrev = true;
            this.lambda = curTarget;
            this.lambdaStep = fmin(this.lambdaStep * growth, 0.5);
            this.stepsAccepted = this.stepsAccepted + 1;
          } else {
            // Exact rollback + adaptive step halving
            for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zSaved[i];
            this.stepsRejected = this.stepsRejected + 1;
            this.lambdaStep *= 0.5;
            if (this.lambdaStep < this.minStep) {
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
      let trueFinite: bool = this.evalTapes(tapes, outIndices, allVars, totalVars, tBuf, dtBuf, gradsBuf, rVec, jMat, false);
      let trueNorm: f64 = vecL1Norm(rVec, n) if trueFinite else 1.0e30;
      this.residualNorm = trueNorm;

      if (this.lambda >= 1.0 - 1.0e-10 && trueFinite && isFiniteF64(trueNorm) && trueNorm < 1.0e-6) {
        finalStatus = HomotopyStatus.Converged;
      } else if (!aborted) {
        finalStatus = HomotopyStatus.MaxStepsReached if this.iterations >= maxTotalIter else HomotopyStatus.Diverged;
      }
    }

    if ((outZ as usize) != 0) {
      for (let i: i32 = 0; i < n; i += 1) outZ[i] = this.z[i];
    }
    this.status = finalStatus;
    return finalStatus;
  }

  // Solves a tape-encoded nonlinear system using the configured strategy (or Auto cascade).
  export solveTapes(
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    param0: ptr<f64>,
    param1: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    if (this.strategy != HomotopyStrategy.Auto) {
      return this.runSingleStrategyOnTapes(this.strategy, tapes, outIndices, z0, param0, param1, totalVars, outZ);
    }

    let st: HomotopyStatus = this.runSingleStrategyOnTapes(
      HomotopyStrategy.Residual, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    st = this.runSingleStrategyOnTapes(
      HomotopyStrategy.FixedPoint, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    st = this.runSingleStrategyOnTapes(
      HomotopyStrategy.Symbolic, tapes, outIndices, z0, param0, param1, totalVars, outZ
    );
    if (st == HomotopyStatus.Converged) return st;

    if ((param0 as usize) != 0 && (param1 as usize) != 0 && totalVars > this.n) {
      st = this.runSingleStrategyOnTapes(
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

  export beginReverseComm(z0: ptr<f64>): void {
    let n: i32 = this.n;
    for (let i: i32 = 0; i < n; i += 1) {
      this.z0[i] = z0[i];
      this.z[i] = z0[i];
      this.zSaved[i] = z0[i];
      this.zPrev[i] = z0[i];
    }
    this.status = HomotopyStatus.Pending;
    this.activeStrategy = HomotopyStrategy.Residual if this.strategy == HomotopyStrategy.Auto else this.strategy;
    this.lambda = 0.0;
    this.targetLambda = 0.0;
    this.prevLambda = 0.0;
    this.hasPrev = false;
    this.lambdaStep = this.initialStep;
    this.iterations = 0;
    this.stepsAccepted = 0;
    this.stepsRejected = 0;
    this.rcPhase = RcPhase.NewtonEval as i32;
    this.rcNewtonIter = 0;
    this.rcEvalNeedJac = true;
  }

  export needsEval(): bool {
    return this.rcPhase != (RcPhase.Done as i32) && this.rcPhase != (RcPhase.Idle as i32);
  }

  export evalZ(): ptr<f64> {
    return this.z;
  }

  export evalLambda(): f64 {
    return this.targetLambda;
  }

  export evalNeedsJacobian(): bool {
    return this.rcEvalNeedJac;
  }

  rcHandleStepFail(): void {
    let n: i32 = this.n;
    if (this.targetLambda == 0.0 && !this.hasPrev && this.stepsAccepted == 0 && this.lambda == 0.0) {
      // Initial lambda = 0 failed; advance anyway or fail if Operator mode
      if (this.activeStrategy == HomotopyStrategy.Operator) {
        for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.z0[i];
        this.status = HomotopyStatus.Diverged;
        this.rcPhase = RcPhase.Done as i32;
        return;
      }
      for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zSaved[i];
      this.targetLambda = fmin(this.lambdaStep, 1.0);
      this.rcNewtonIter = 0;
      this.rcPhase = RcPhase.NewtonEval as i32;
      this.rcEvalNeedJac = true;
      return;
    }

    for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zSaved[i];
    this.stepsRejected = this.stepsRejected + 1;
    this.lambdaStep *= 0.5;
    if (this.lambdaStep < this.minStep) {
      this.status = HomotopyStatus.StepUnderflow;
      this.rcPhase = RcPhase.Done as i32;
      return;
    }
    this.targetLambda = fmin(this.lambda + this.lambdaStep, 1.0);
    if (1.0 - this.targetLambda < 1.0e-6) this.targetLambda = 1.0;
    this.rcNewtonIter = 0;
    this.rcPhase = RcPhase.NewtonEval as i32;
    this.rcEvalNeedJac = true;
  }

  rcHandleStepSuccess(): void {
    let n: i32 = this.n;
    for (let i: i32 = 0; i < n; i += 1) {
      this.zPrev[i] = this.zSaved[i];
      this.zSaved[i] = this.z[i];
    }
    if (this.targetLambda > 0.0) {
      this.prevLambda = this.lambda;
      this.hasPrev = true;
      this.lambda = this.targetLambda;
      this.lambdaStep = fmin(this.lambdaStep * this.maxGrowth, 0.5);
      this.stepsAccepted = this.stepsAccepted + 1;
    }

    if (this.lambda >= 1.0 - 1.0e-12) {
      this.targetLambda = 1.0;
      this.rcPhase = RcPhase.FinalVerify as i32;
      this.rcEvalNeedJac = false;
      return;
    }

    let nextT: f64 = fmin(this.lambda + this.lambdaStep, 1.0);
    if (1.0 - nextT < 1.0e-6) nextT = 1.0;
    if (this.hasPrev && this.lambda - this.prevLambda > 1.0e-9) {
      let ratio: f64 = (nextT - this.lambda) / (this.lambda - this.prevLambda);
      for (let i: i32 = 0; i < n; i += 1) {
        let pred: f64 = this.clampBound(i, this.zSaved[i] + ratio * (this.zSaved[i] - this.zPrev[i]));
        if (isFiniteF64(pred)) this.z[i] = pred;
      }
    }
    this.targetLambda = nextT;
    this.rcNewtonIter = 0;
    this.rcPhase = RcPhase.NewtonEval as i32;
    this.rcEvalNeedJac = true;
  }

  export submitEval(rVec: ptr<f64>, jMat: ptr<f64>): void {
    let n: i32 = this.n;
    let phase: RcPhase = this.rcPhase as RcPhase;
    let stepTol: f64 = this.tol if this.targetLambda >= 1.0 - 1.0e-9 else this.tol * 10.0;

    switch (phase) {
      FinalVerify => {
        let trueNorm: f64 = vecL1Norm(rVec, n);
        this.residualNorm = trueNorm;
        if (isFiniteF64(trueNorm) && trueNorm < 1.0e-6) {
          this.status = HomotopyStatus.Converged;
        } else {
          this.status = HomotopyStatus.Diverged;
        }
        this.rcPhase = RcPhase.Done as i32;
        return;
      },
      LineSearchTrial => {
        let trialNorm: f64 = this.transformSystem(
          this.activeStrategy, this.targetLambda, rVec, 0 as ptr<f64>, this.rcH, 0 as ptr<f64>, false
        );
        if (isFiniteF64(trialNorm) && (trialNorm < stepTol || trialNorm <= this.rcBaseNorm * (1.0 - 1.0e-4 * this.rcAlpha))) {
          this.rcNewtonIter = this.rcNewtonIter + 1;
          if (trialNorm < stepTol) {
            this.residualNorm = trialNorm;
            this.rcHandleStepSuccess();
            return;
          }
          if (this.rcNewtonIter >= this.maxNewtonIter || this.iterations >= this.maxSteps * this.maxNewtonIter) {
            this.rcHandleStepFail();
            return;
          }
          this.rcPhase = RcPhase.NewtonEval as i32;
          this.rcEvalNeedJac = true;
          return;
        }

        this.rcAlpha *= 0.5;
        if (this.rcAlpha < this.rcMinAlpha) {
          for (let i: i32 = 0; i < n; i += 1) this.z[i] = this.zOrig[i];
          this.rcHandleStepFail();
          return;
        }
        for (let i: i32 = 0; i < n; i += 1) {
          this.z[i] = this.clampBound(i, this.zOrig[i] + this.rcAlpha * this.rcDz[i]);
        }
        this.rcEvalNeedJac = false;
        return;
      },
      NewtonEval => {
        if (this.rcNewtonIter == 0 && this.targetLambda == 0.0 && this.iterations == 0 &&
            (this.activeStrategy == HomotopyStrategy.FixedPoint || this.activeStrategy == HomotopyStrategy.Symbolic)) {
          for (let row: i32 = 0; row < n; row += 1) {
            this.r0[row] = rVec[row];
            let dDiag: f64 = jMat[row * n + row];
            let invNom: f64 = 1.0 / (this.nominal[row] if this.nominal[row] > 1.0e-12 else 1.0);
            let sgn: f64 = -1.0 if dDiag < 0.0 else 1.0;
            this.diagScale[row] = sgn * fmax(fabs(dDiag), invNom) if (isFiniteF64(dDiag) && fabs(dDiag) > 1.0e-12) else invNom;
            let rOff: i32 = row * n;
            for (let col: i32 = 0; col < n; col += 1) this.j0[rOff + col] = jMat[rOff + col];
          }
        }

        this.iterations = this.iterations + 1;
        let hNorm: f64 = this.transformSystem(
          this.activeStrategy, this.targetLambda, rVec, jMat, this.rcH, this.rcJ, true
        );
        if (!isFiniteF64(hNorm)) {
          this.rcHandleStepFail();
          return;
        }
        this.residualNorm = hNorm;
        if (hNorm < stepTol) {
          this.rcHandleStepSuccess();
          return;
        }

        for (let i: i32 = 0; i < n; i += 1) this.rcNegH[i] = -this.rcH[i];
        if (!solveLinearOrTikhonov(this.rcJ, this.rcNegH, n, this.rcDz, this.rcWorkMat, this.rcWorkRhs, this.rcPiv, 1.0e-5)) {
          this.rcHandleStepFail();
          return;
        }

        let maxRel: f64 = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          let sc: f64 = fmax(1.0, fabs(this.z[i]));
          let rel: f64 = fabs(this.rcDz[i]) / sc;
          if (rel > maxRel) maxRel = rel;
        }
        let initAlpha: f64 = fmin(this.dampingFactor, 50.0 / maxRel) if maxRel > 50.0 else this.dampingFactor;
        this.rcAlpha = initAlpha;
        this.rcMinAlpha = fmin(1.0e-6, initAlpha * 1.0e-4);
        this.rcBaseNorm = hNorm;
        for (let i: i32 = 0; i < n; i += 1) {
          this.zOrig[i] = this.z[i];
          this.z[i] = this.clampBound(i, this.zOrig[i] + initAlpha * this.rcDz[i]);
        }
        this.rcPhase = RcPhase.LineSearchTrial as i32;
        this.rcEvalNeedJac = false;
        return;
      },
      _ => {
        this.rcPhase = RcPhase.Done as i32;
        return;
      }
    }
  }
}
