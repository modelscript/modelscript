// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified SciML-style Problem & Algorithm Dispatch Registry (`@modelscript/std/solve/dispatch`).
// Reuses `@modelscript/std/math/{numeric,opt-ext,ode,reach}` and local verify helpers.

import { alloc, arenaMark, arenaReset } from "../mem/arena";
import { abs } from "../core/math";
import { luSolveInPlace } from "../math/numeric";
import { OdeStepResult, rk45Step } from "../math/ode";
import { SimplexResult, SimplexStatus, simplexSolveLP } from "../math/opt-ext";
import { IntervalF64 } from "../math/reach";
import { CertStatus, ProofCertificate } from "./cert";
import { Octagon, SatSolver, octClose, satModelVal, satSolve } from "./verify-helpers";

export enum ProblemKind {
  LP = 0,
  QP = 1,
  NLP = 2,
  SAT = 3,
  Octagon = 4,
  ODE = 5,
  DAE = 6,
  RootFinding = 7,
}

export enum SolverAlgo {
  Simplex = 0,
  Newton = 1,
  BDF = 2,
  RK45 = 3,
  DPLL = 4,
  OctagonClosure = 5,
  IntervalNewton = 6,
}

export enum SolveReturnCode {
  Success = 0,
  Infeasible = 1,
  Unbounded = 2,
  MaxIters = 3,
  Singular = 4,
  Timeout = 5,
  Failure = 6,
}

export function defaultAlgoForProblem(kind: ProblemKind): SolverAlgo {
  if (kind == ProblemKind.LP) return SolverAlgo.Simplex;
  if (kind == ProblemKind.QP) return SolverAlgo.Newton;
  if (kind == ProblemKind.NLP) return SolverAlgo.Newton;
  if (kind == ProblemKind.SAT) return SolverAlgo.DPLL;
  if (kind == ProblemKind.Octagon) return SolverAlgo.OctagonClosure;
  if (kind == ProblemKind.ODE) return SolverAlgo.RK45;
  if (kind == ProblemKind.DAE) return SolverAlgo.BDF;
  return SolverAlgo.Newton;
}

// Single general n x n Newton-Raphson step: x <- x - J^{-1} f(x).
// Returns infinity-norm step size ||dx||_inf, or -1.0 if Jacobian is singular.
export function newtonStepDense(n: i32, xVec: f64*, fVec: f64*, jacMat: f64*): f64 {
  if (n <= 0) return -1.0;
  let savedPos: usize = arenaMark();
  let ok: bool = false;
  let maxStep: f64 = 0.0;
  unsafe {
    let aCopy: f64* = alloc((n * n) as usize * 8usize) as f64*;
    let bCopy: f64* = alloc((n as usize) * 8usize) as f64*;
    let dx: f64* = alloc((n as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < n * n; i += 1) aCopy[i] = jacMat[i];
    for (let i: i32 = 0; i < n; i += 1) bCopy[i] = fVec[i];
    ok = luSolveInPlace(aCopy, bCopy, dx, n as isize);
    if (ok) {
      for (let i: i32 = 0; i < n; i += 1) {
        let s: f64 = abs(dx[i]);
        if (s > maxStep) maxStep = s;
        xVec[i] = xVec[i] - dx[i];
      }
    }
  }
  arenaReset(savedPos);
  if (!ok) return -1.0;
  return maxStep;
}

// Solve 2x2 nonlinear system: x + y = targetSum, x^2 + y^2 = targetSqSum.
export function newtonSolve2x2(
  x0: f64,
  y0: f64,
  targetSum: f64,
  targetSqSum: f64,
  outXY: f64*,
  maxIter: i32,
  tol: f64
): i32 {
  let savedPos: usize = arenaMark();
  let result: i32 = -1;
  unsafe {
    outXY[0] = x0;
    outXY[1] = y0;
    let f: f64* = alloc(16usize) as f64*;
    let j: f64* = alloc(32usize) as f64*;
    for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
      let x: f64 = outXY[0];
      let y: f64 = outXY[1];
      f[0] = x + y - targetSum;
      f[1] = x * x + y * y - targetSqSum;
      if (abs(f[0]) + abs(f[1]) <= tol) {
        result = iter;
        break;
      }
      j[0] = 1.0;
      j[1] = 1.0;
      j[2] = 2.0 * x;
      j[3] = 2.0 * y;
      let step: f64 = newtonStepDense(2, outXY, f, j);
      if (step < 0.0) {
        result = -1;
        break;
      }
      if (step <= tol) {
        result = iter;
        break;
      }
    }
  }
  arenaReset(savedPos);
  return result;
}

function projectBoxF64(n: i32, x: f64*, lb: f64*, ub: f64*): void {
  unsafe {
    let hasLb: bool = (lb as usize) != 0;
    let hasUb: bool = (ub as usize) != 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let v: f64 = x[i];
      if (hasLb && v < lb[i]) v = lb[i];
      if (hasUb && v > ub[i]) v = ub[i];
      x[i] = v;
    }
  }
}

// Box-constrained QP: min 0.5 * x^T H x + c^T x s.t. lb <= x <= ub
// Uses Barzilai-Borwein projected gradient. `work` has size >= 3*n f64s.
export function qpSolveBoxF64(
  n: i32,
  hMat: f64*,
  cVec: f64*,
  lb: f64*,
  ub: f64*,
  x: f64*,
  work: f64*,
  maxIter: i32,
  tol: f64
): i32 {
  if (n <= 0 || maxIter <= 0) return maxIter;
  projectBoxF64(n, x, lb, ub);
  let alpha: f64 = 0.1;
  unsafe {
    let g: f64* = work;
    let xPrev: f64* = ((work as usize) + (n as usize) * 8usize) as f64*;
    let gPrev: f64* = ((work as usize) + (2 * n) as usize * 8usize) as f64*;

    for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        let sum: f64 = cVec[i];
        let rowOff: i32 = i * n;
        for (let j: i32 = 0; j < n; j += 1) {
          sum += hMat[rowOff + j] * x[j];
        }
        g[i] = sum;
      }

      if (iter > 1) {
        let ss: f64 = 0.0;
        let sy: f64 = 0.0;
        for (let i: i32 = 0; i < n; i += 1) {
          let s: f64 = x[i] - xPrev[i];
          let y: f64 = g[i] - gPrev[i];
          ss += s * s;
          sy += s * y;
        }
        if (sy > 1.0e-14) {
          let cand: f64 = ss / sy;
          if (cand < 1.0e-6) cand = 1.0e-6;
          if (cand > 1.0e4) cand = 1.0e4;
          alpha = cand;
        }
      }

      for (let i: i32 = 0; i < n; i += 1) {
        xPrev[i] = x[i];
        gPrev[i] = g[i];
        x[i] = x[i] - alpha * g[i];
      }
      projectBoxF64(n, x, lb, ub);

      let maxStep: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let d: f64 = abs(x[i] - xPrev[i]);
        if (d > maxStep) maxStep = d;
      }
      if (maxStep <= tol) return iter;
    }
  }
  return maxIter;
}

// Variable-order BDF(1..5) linear-implicit stepper reusing `luSolveInPlace`.
export class BdfStepper {
  n: i32;
  order: i32;
  histLen: i32;
  yHist: f64*;
  mat: f64*;
  rhs: f64*;
  dy: f64*;

  constructor(n: i32, y0: f64*) {
    let dim: i32 = n if n > 0 else 1;
    this.n = n;
    this.order = 1;
    this.histLen = 1;
    unsafe {
      this.yHist = alloc((6 * dim) as usize * 8usize) as f64*;
      this.mat = alloc((dim * dim) as usize * 8usize) as f64*;
      this.rhs = alloc((dim as usize) * 8usize) as f64*;
      this.dy = alloc((dim as usize) * 8usize) as f64*;
      if ((y0 as usize) != 0) {
        for (let i: i32 = 0; i < n; i += 1) this.yHist[i] = y0[i];
      }
    }
  }
}

export function bdfNew(n: i32, y0: f64*): BdfStepper {
  return new BdfStepper(n, y0);
}

export function bdfStep(
  b: BdfStepper,
  dt: f64,
  maxOrder: i32,
  f0: f64*,
  jMat: f64*,
  yOut: f64*
): bool {
  unsafe {
    if ((b as usize) == 0) return false;
  }
  let n: i32 = b.n;
  if (n <= 0) return false;
  let k: i32 = b.order;
  if (k < 1) k = 1;
  if (k > 5) k = 5;

  let beta: f64 = 1.0;
  let a1: f64 = -1.0;
  let a2: f64 = 0.0;
  let a3: f64 = 0.0;
  let a4: f64 = 0.0;
  let a5: f64 = 0.0;
  if (k == 2) {
    beta = 2.0 / 3.0;
    a1 = -4.0 / 3.0; a2 = 1.0 / 3.0;
  } else if (k == 3) {
    beta = 6.0 / 11.0;
    a1 = -18.0 / 11.0; a2 = 9.0 / 11.0; a3 = -2.0 / 11.0;
  } else if (k == 4) {
    beta = 12.0 / 25.0;
    a1 = -48.0 / 25.0; a2 = 36.0 / 25.0; a3 = -16.0 / 25.0; a4 = 3.0 / 25.0;
  } else if (k == 5) {
    beta = 60.0 / 137.0;
    a1 = -300.0 / 137.0; a2 = 300.0 / 137.0; a3 = -200.0 / 137.0; a4 = 75.0 / 137.0; a5 = -12.0 / 137.0;
  }

  unsafe {
    for (let r: i32 = 0; r < n; r += 1) {
      for (let c: i32 = 0; c < n; c += 1) {
        let idx: i32 = r * n + c;
        let eye: f64 = 1.0 if r == c else 0.0;
        b.mat[idx] = eye - beta * dt * jMat[idx];
      }
      let yn: f64 = b.yHist[r];
      let histSum: f64 = a1 * yn;
      if (k >= 2) histSum += a2 * b.yHist[n + r];
      if (k >= 3) histSum += a3 * b.yHist[2 * n + r];
      if (k >= 4) histSum += a4 * b.yHist[3 * n + r];
      if (k >= 5) histSum += a5 * b.yHist[4 * n + r];
      b.rhs[r] = -(yn + histSum) + beta * dt * f0[r];
    }

    if (!luSolveInPlace(b.mat, b.rhs, b.dy, n as isize)) return false;

    for (let h: i32 = 5; h >= 1; h -= 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        b.yHist[h * n + i] = b.yHist[(h - 1) * n + i];
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      let val: f64 = b.yHist[i] + b.dy[i];
      b.yHist[i] = val;
      yOut[i] = val;
    }
  }
  if (b.histLen < 6) b.histLen += 1;
  let capOrd: i32 = 5 if maxOrder > 5 else (1 if maxOrder < 1 else maxOrder);
  if (b.order < capOrd && b.histLen > b.order) b.order += 1;
  return true;
}

export struct SolveRequest {
  kind: ProblemKind;
  algo: SolverAlgo;
  n: i32;
  m: i32;
  maxIter: i32;
  maxOrder: i32;
  dt: f64;
  tol: f64;
  rtol: f64;
  atol: f64;
  aMat: f64*;
  bVec: f64*;
  cVec: f64*;
  lb: f64*;
  ub: f64*;
  xVec: f64*;
  work: f64*;
  outX: f64*;
  outModel: i32*;
  outScalar: f64*;
  ivBox: IntervalF64;
  param0: f64;
  param1: f64;
  satHandle: SatSolver?;
  octHandle: Octagon?;
  bdfHandle: BdfStepper?;
  cert: ProofCertificate?;

  static empty(kind: ProblemKind, algo: SolverAlgo): SolveRequest {
    let zf: f64* = 0 as f64*;
    let zi: i32* = 0 as i32*;
    return SolveRequest {
      kind: kind,
      algo: algo,
      n: 0,
      m: 0,
      maxIter: 100,
      maxOrder: 5,
      dt: 0.01,
      tol: 1.0e-9,
      rtol: 1.0e-6,
      atol: 1.0e-9,
      aMat: zf,
      bVec: zf,
      cVec: zf,
      lb: zf,
      ub: zf,
      xVec: zf,
      work: zf,
      outX: zf,
      outModel: zi,
      outScalar: zf,
      ivBox: IntervalF64.empty(),
      param0: 0.0,
      param1: 0.0,
      satHandle: null,
      octHandle: null,
      bdfHandle: null,
      cert: null,
    };
  }

  static lpDense(
    m: i32,
    n: i32,
    aMat: f64*,
    bVec: f64*,
    cVec: f64*,
    outX: f64*,
    outOpt: f64*
  ): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.LP, SolverAlgo.Simplex);
    r.m = m;
    r.n = n;
    r.aMat = aMat;
    r.bVec = bVec;
    r.cVec = cVec;
    r.outX = outX;
    r.outScalar = outOpt;
    return r;
  }

  static qp(
    n: i32,
    hMat: f64*,
    cVec: f64*,
    lb: f64*,
    ub: f64*,
    xVec: f64*,
    maxIter: i32,
    tol: f64
  ): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.QP, SolverAlgo.Newton);
    r.n = n;
    r.aMat = hMat;
    r.cVec = cVec;
    r.lb = lb;
    r.ub = ub;
    r.xVec = xVec;
    r.outX = xVec;
    r.maxIter = maxIter;
    r.tol = tol;
    return r;
  }

  static sat(satHandle: SatSolver, numVars: i32, outModel: i32*): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.SAT, SolverAlgo.DPLL);
    r.satHandle = satHandle;
    r.n = numVars;
    r.outModel = outModel;
    return r;
  }

  static octagon(octHandle: Octagon): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.Octagon, SolverAlgo.OctagonClosure);
    r.octHandle = octHandle;
    return r;
  }

  static daeBdf(
    bdfHandle: BdfStepper,
    dt: f64,
    maxOrder: i32,
    f0: f64*,
    jMat: f64*,
    yOut: f64*
  ): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.DAE, SolverAlgo.BDF);
    r.bdfHandle = bdfHandle;
    r.dt = dt;
    r.maxOrder = maxOrder;
    r.bVec = f0;
    r.aMat = jMat;
    r.outX = yOut;
    return r;
  }

  static newtonDense(n: i32, xVec: f64*, fVec: f64*, jacMat: f64*, tol: f64): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.RootFinding, SolverAlgo.Newton);
    r.n = n;
    r.xVec = xVec;
    r.bVec = fVec;
    r.aMat = jacMat;
    r.outX = xVec;
    r.tol = tol;
    return r;
  }

  static intervalNewton(box: IntervalF64, fMid: f64, dfLo: f64, dfHi: f64, tol: f64): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.RootFinding, SolverAlgo.IntervalNewton);
    r.ivBox = box;
    r.param0 = fMid;
    r.param1 = dfLo;
    r.rtol = dfHi;
    r.tol = tol;
    return r;
  }
}

export struct SolveOutcome {
  kind: ProblemKind;
  algo: SolverAlgo;
  retcode: SolveReturnCode;
  converged: bool;
  satisfiable: bool;
  consistent: bool;
  iters: i32;
  scalar: f64;
  box: IntervalF64;
  certStatus: CertStatus;
}

function makeOutcome(kind: ProblemKind, algo: SolverAlgo): SolveOutcome {
  return SolveOutcome {
    kind: kind,
    algo: algo,
    retcode: SolveReturnCode.Failure,
    converged: false,
    satisfiable: false,
    consistent: false,
    iters: 0,
    scalar: 0.0,
    box: IntervalF64.empty(),
    certStatus: CertStatus.Pending,
  };
}

function dispatchLP(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let valid: bool = false;
  unsafe {
    valid = req.m > 0 && req.n > 0 && (req.aMat as usize) != 0 && (req.bVec as usize) != 0 && (req.cVec as usize) != 0;
  }
  if (!valid) {
    out.retcode = SolveReturnCode.Failure;
    return out;
  }
  let maxIt: isize = (req.maxIter if req.maxIter > 0 else 200) as isize;
  let savedPos: usize = arenaMark();
  let res: SimplexResult = SimplexResult { status: SimplexStatus.InvalidInput, objVal: 0.0, iters: 0 };
  unsafe {
    let outX: f64* = req.outX;
    if ((outX as usize) == 0) outX = alloc((req.n as usize) * 8usize) as f64*;
    res = simplexSolveLP(req.cVec, req.aMat, req.bVec, req.m as isize, req.n as isize, outX, maxIt);
    if ((req.outScalar as usize) != 0) req.outScalar[0] = res.objVal;
  }
  arenaReset(savedPos);

  out.iters = res.iters as i32;
  out.scalar = res.objVal;
  if (res.status == SimplexStatus.Optimal) {
    out.retcode = SolveReturnCode.Success;
    out.converged = true;
    out.consistent = true;
  } else if (res.status == SimplexStatus.Infeasible) {
    out.retcode = SolveReturnCode.Infeasible;
  } else if (res.status == SimplexStatus.Unbounded) {
    out.retcode = SolveReturnCode.Unbounded;
  } else if (res.status == SimplexStatus.MaxIters) {
    out.retcode = SolveReturnCode.MaxIters;
  } else {
    out.retcode = SolveReturnCode.Failure;
  }
  return out;
}

function dispatchQP(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let valid: bool = false;
  unsafe {
    valid = req.n > 0 && (req.aMat as usize) != 0 && (req.cVec as usize) != 0 && (req.xVec as usize) != 0;
  }
  if (!valid) return out;
  let maxIt: i32 = req.maxIter if req.maxIter > 0 else 200;
  let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-8;
  let iters: i32 = 0;
  let hasWork: bool = false;
  unsafe {
    hasWork = (req.work as usize) != 0;
  }
  if (hasWork) {
    iters = qpSolveBoxF64(req.n, req.aMat, req.cVec, req.lb, req.ub, req.xVec, req.work, maxIt, tol);
  } else {
    let savedPos: usize = arenaMark();
    unsafe {
      let w: f64* = alloc((req.n * 3) as usize * 8usize) as f64*;
      iters = qpSolveBoxF64(req.n, req.aMat, req.cVec, req.lb, req.ub, req.xVec, w, maxIt, tol);
    }
    arenaReset(savedPos);
  }
  unsafe {
    if ((req.outX as usize) != 0 && (req.outX as usize) != (req.xVec as usize)) {
      for (let i: i32 = 0; i < req.n; i += 1) req.outX[i] = req.xVec[i];
    }
  }
  out.iters = iters;
  out.converged = iters < maxIt;
  out.consistent = true;
  out.retcode = SolveReturnCode.Success if out.converged else SolveReturnCode.MaxIters;
  return out;
}

function dispatchNewtonOrRoot(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  if (req.algo == SolverAlgo.IntervalNewton) {
    if (req.ivBox.isEmpty()) {
      out.retcode = SolveReturnCode.Infeasible;
      return out;
    }
    let m: f64 = req.ivBox.mid();
    let fMid: IntervalF64 = IntervalF64.point(req.param0);
    let dfIv: IntervalF64 = IntervalF64.bounds(req.param1, req.rtol);
    if (dfIv.isEmpty()) {
      out.retcode = SolveReturnCode.Failure;
      return out;
    }
    let stepIv: IntervalF64 = fMid.div(dfIv);
    let newtonIv: IntervalF64 = IntervalF64.point(m).sub(stepIv);
    let contracted: IntervalF64 = req.ivBox.intersect(newtonIv);
    out.box = contracted;
    out.iters = 1;
    if (contracted.isEmpty()) {
      out.retcode = SolveReturnCode.Infeasible;
      out.converged = false;
      out.consistent = false;
      return out;
    }
    let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-12;
    out.scalar = contracted.mid();
    out.converged = contracted.width() <= tol;
    out.consistent = true;
    out.retcode = SolveReturnCode.Success;
    let cOpt: ProofCertificate? = req.cert;
    if (cOpt != null) {
      cOpt.addIntervalClaim(contracted, out.scalar);
      out.certStatus = cOpt.verifyAll();
    }
    return out;
  }

  let hasDense: bool = false;
  unsafe {
    hasDense = req.n > 0 && (req.xVec as usize) != 0 && (req.bVec as usize) != 0 && (req.aMat as usize) != 0;
  }
  if (hasDense) {
    let step: f64 = newtonStepDense(req.n, req.xVec, req.bVec, req.aMat);
    if (step < 0.0) {
      out.retcode = SolveReturnCode.Singular;
      return out;
    }
    unsafe {
      if ((req.outX as usize) != 0 && (req.outX as usize) != (req.xVec as usize)) {
        for (let i: i32 = 0; i < req.n; i += 1) req.outX[i] = req.xVec[i];
      }
      if ((req.outScalar as usize) != 0) req.outScalar[0] = step;
    }
    let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-9;
    out.iters = 1;
    out.scalar = step;
    out.converged = step <= tol;
    out.consistent = true;
    out.retcode = SolveReturnCode.Success;
    let cOpt2: ProofCertificate? = req.cert;
    if (cOpt2 != null) {
      let maxRes: f64 = 0.0;
      unsafe {
        for (let i: i32 = 0; i < req.n; i += 1) {
          let r: f64 = abs(req.bVec[i]);
          if (r > maxRes) maxRes = r;
        }
      }
      cOpt2.addResidualClaim(maxRes, tol);
      out.certStatus = cOpt2.verifyAll();
    }
    return out;
  }

  let has2x2: bool = false;
  unsafe {
    has2x2 = req.n == 2 && (req.outX as usize) != 0;
  }
  if (has2x2) {
    let maxIt: i32 = req.maxIter if req.maxIter > 0 else 50;
    let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-9;
    let x0: f64 = 1.0;
    let y0: f64 = 0.0;
    unsafe {
      if ((req.xVec as usize) != 0) {
        x0 = req.xVec[0];
        y0 = req.xVec[1];
      }
    }
    let iters: i32 = newtonSolve2x2(x0, y0, req.param0, req.param1, req.outX, maxIt, tol);
    if (iters > 0) {
      out.iters = iters;
      out.converged = true;
      out.consistent = true;
      out.retcode = SolveReturnCode.Success;
    } else {
      out.retcode = SolveReturnCode.Singular;
    }
    return out;
  }

  return out;
}

function dispatchSAT(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let sat: SatSolver? = req.satHandle;
  if (sat == null) return out;
  let savedPos: usize = arenaMark();
  let res: i32 = satSolve(sat);
  arenaReset(savedPos);
  out.iters = 1;
  out.converged = true;
  if (res == 1) {
    out.satisfiable = true;
    out.consistent = true;
    out.scalar = 1.0;
    out.retcode = SolveReturnCode.Success;
    unsafe {
      if ((req.outModel as usize) != 0 && req.n > 0) {
        for (let i: i32 = 0; i < req.n; i += 1) {
          req.outModel[i] = satModelVal(sat, i + 1);
        }
      }
    }
  } else {
    out.satisfiable = false;
    out.consistent = false;
    out.scalar = 0.0;
    out.retcode = SolveReturnCode.Infeasible;
  }
  return out;
}

function dispatchOctagon(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let oct: Octagon? = req.octHandle;
  if (oct == null) return out;
  let ok: bool = octClose(oct);
  out.iters = 1;
  out.converged = true;
  out.consistent = ok;
  out.scalar = 1.0 if ok else 0.0;
  out.retcode = SolveReturnCode.Success if ok else SolveReturnCode.Infeasible;
  return out;
}

function dispatchDAE(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let hasMats: bool = false;
  unsafe {
    hasMats = (req.bVec as usize) != 0 && (req.aMat as usize) != 0;
  }
  if (!hasMats) return out;
  let maxOrd: i32 = req.maxOrder if req.maxOrder > 0 else 5;
  let ok: bool = false;
  let bdf: BdfStepper? = req.bdfHandle;
  if (bdf != null) {
    let yOut: f64* = req.outX;
    unsafe {
      if ((yOut as usize) == 0) yOut = req.xVec;
      if ((yOut as usize) == 0) return out;
    }
    ok = bdfStep(bdf, req.dt, maxOrd, req.bVec, req.aMat, yOut);
  } else {
    let canAlloc: bool = false;
    unsafe {
      canAlloc = req.n > 0 && (req.xVec as usize) != 0;
    }
    if (!canAlloc) return out;
    let yOut: f64* = req.outX;
    unsafe {
      if ((yOut as usize) == 0) yOut = req.xVec;
    }
    let savedPos: usize = arenaMark();
    let bp: BdfStepper = bdfNew(req.n, req.xVec);
    ok = bdfStep(bp, req.dt, maxOrd, req.bVec, req.aMat, yOut);
    arenaReset(savedPos);
  }
  out.iters = 1;
  out.converged = ok;
  out.consistent = ok;
  out.retcode = SolveReturnCode.Success if ok else SolveReturnCode.Singular;
  return out;
}

// Dispatches a single Dormand-Prince RK45 adaptive step via `@modelscript/std/math/ode`.
export function solveOdeRk45Step(
  f: (f64, f64*, f64*) => void,
  t: f64,
  dt: f64,
  y: f64*,
  yOut: f64*,
  n: isize,
  rtol: f64,
  atol: f64,
  cert: ProofCertificate?
): SolveOutcome {
  let out: SolveOutcome = makeOutcome(ProblemKind.ODE, SolverAlgo.RK45);
  if (n <= 0) return out;
  let savedPos: usize = arenaMark();
  let res: OdeStepResult = OdeStepResult { tNext: t, dtNext: dt, errNorm: 0.0, accepted: false };
  unsafe {
    let scratch: f64* = alloc((n * 8) as usize * 8usize) as f64*;
    res = rk45Step(f, t, dt, y, yOut, scratch, n, rtol, atol);
  }
  arenaReset(savedPos);

  out.iters = 7;
  out.scalar = res.errNorm;
  out.converged = res.accepted;
  out.consistent = true;
  out.retcode = SolveReturnCode.Success if res.accepted else SolveReturnCode.MaxIters;
  if (cert != null && res.accepted) {
    cert.addResidualClaim(res.errNorm, 1.0);
    out.certStatus = cert.verifyAll();
  }
  return out;
}

// Unified single-verb solver entry point routing to std/ solvers.
export function solveDispatch(req: SolveRequest): SolveOutcome {
  if (req.kind == ProblemKind.LP) return dispatchLP(req);
  if (req.kind == ProblemKind.QP) return dispatchQP(req);
  if (req.kind == ProblemKind.NLP) return dispatchNewtonOrRoot(req);
  if (req.kind == ProblemKind.SAT) return dispatchSAT(req);
  if (req.kind == ProblemKind.Octagon) return dispatchOctagon(req);
  if (req.kind == ProblemKind.DAE) return dispatchDAE(req);
  if (req.kind == ProblemKind.ODE) return dispatchDAE(req);
  if (req.kind == ProblemKind.RootFinding) return dispatchNewtonOrRoot(req);
  return makeOutcome(req.kind, req.algo);
}
