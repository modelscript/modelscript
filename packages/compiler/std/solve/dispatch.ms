// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified SciML-style Problem & Algorithm Dispatch Registry over std/ solvers.
// Ported from packages/solve/src/{problems.ts,algorithms.ts,solve.ts}.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { octClose } from "../verify/octagon";
import { satModelVal, satSolve } from "../verify/sat";
import { fabs } from "../math/elementary";
import { newtonSolve2x2, newtonStepDense } from "../math/newton";
import { simplexNew, simplexSetConstraint, simplexSetObjective, simplexSolve } from "../math/simplex";
import { bdfNew, bdfStep } from "../numeric/ode/bdf";
import { qpSolveBoxF64 } from "../numeric/nlp";
import { Rk45Stepper, rk45Advance } from "../numeric/ode/ode";
import { CertStatus, ProofCertificate } from "./cert";
import { Interval } from "../math/interval";

export enum ProblemKind {
  LP = 0,
  QP = 1,
  NLP = 2,
  SAT = 3,
  Octagon = 4,
  ODE = 5,
  DAE = 6,
  RootFinding = 7
}

export enum SolverAlgo {
  Simplex = 0,
  Newton = 1,
  BDF = 2,
  RK45 = 3,
  DPLL = 4,
  OctagonClosure = 5,
  IntervalNewton = 6
}

export enum SolveReturnCode {
  Success = 0,
  Infeasible = 1,
  Unbounded = 2,
  MaxIters = 3,
  Singular = 4,
  Timeout = 5,
  Failure = 6
}

export function defaultAlgoForProblem(kind: ProblemKind): SolverAlgo {
  switch (kind) {
    LP => { return SolverAlgo.Simplex; },
    QP => { return SolverAlgo.Newton; },
    NLP => { return SolverAlgo.Newton; },
    SAT => { return SolverAlgo.DPLL; },
    Octagon => { return SolverAlgo.OctagonClosure; },
    ODE => { return SolverAlgo.RK45; },
    DAE => { return SolverAlgo.BDF; },
    RootFinding => { return SolverAlgo.Newton; },
    _ => { return SolverAlgo.Newton; }
  }
}

export struct SolveRequest {
  kind: ProblemKind;
  algo: SolverAlgo;
  handle: usize;
  n: i32;
  m: i32;
  maxIter: i32;
  maxOrder: i32;
  dt: f64;
  tol: f64;
  rtol: f64;
  atol: f64;
  aMat: ptr<f64>;
  bVec: ptr<f64>;
  cVec: ptr<f64>;
  lb: ptr<f64>;
  ub: ptr<f64>;
  xVec: ptr<f64>;
  work: ptr<f64>;
  outX: ptr<f64>;
  outModel: ptr<i32>;
  outScalar: ptr<f64>;
  ivBox: Interval;
  param0: f64;
  param1: f64;
  cert: ptr<ProofCertificate>;

  export empty(kind: ProblemKind, algo: SolverAlgo): SolveRequest {
    let zeroF64: ptr<f64> = 0 as ptr<f64>;
    let zeroI32: ptr<i32> = 0 as ptr<i32>;
    let zeroCert: ptr<ProofCertificate> = 0 as ptr<ProofCertificate>;
    return SolveRequest {
      kind: kind,
      algo: algo,
      handle: 0,
      n: 0,
      m: 0,
      maxIter: 100,
      maxOrder: 5,
      dt: 0.01,
      tol: 1.0e-9,
      rtol: 1.0e-6,
      atol: 1.0e-9,
      aMat: zeroF64,
      bVec: zeroF64,
      cVec: zeroF64,
      lb: zeroF64,
      ub: zeroF64,
      xVec: zeroF64,
      work: zeroF64,
      outX: zeroF64,
      outModel: zeroI32,
      outScalar: zeroF64,
      ivBox: Interval.empty(),
      param0: 0.0,
      param1: 0.0,
      cert: zeroCert,
    };
  }

  export lp(lpHandle: usize, outX: ptr<f64>, outOpt: ptr<f64>): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.LP, SolverAlgo.Simplex);
    r.handle = lpHandle;
    r.outX = outX;
    r.outScalar = outOpt;
    return r;
  }

  export lpDense(
    m: i32,
    n: i32,
    aMat: ptr<f64>,
    bVec: ptr<f64>,
    cVec: ptr<f64>,
    outX: ptr<f64>,
    outOpt: ptr<f64>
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

  export qp(
    n: i32,
    hMat: ptr<f64>,
    cVec: ptr<f64>,
    lb: ptr<f64>,
    ub: ptr<f64>,
    xVec: ptr<f64>,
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

  export sat(satHandle: usize, numVars: i32, outModel: ptr<i32>): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.SAT, SolverAlgo.DPLL);
    r.handle = satHandle;
    r.n = numVars;
    r.outModel = outModel;
    return r;
  }

  export octagon(octHandle: usize): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.Octagon, SolverAlgo.OctagonClosure);
    r.handle = octHandle;
    return r;
  }

  export odeRk45(stepperPtr: usize): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.ODE, SolverAlgo.RK45);
    r.handle = stepperPtr;
    return r;
  }

  export daeBdf(bdfHandle: usize, dt: f64, maxOrder: i32, f0: ptr<f64>, jMat: ptr<f64>, yOut: ptr<f64>): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.DAE, SolverAlgo.BDF);
    r.handle = bdfHandle;
    r.dt = dt;
    r.maxOrder = maxOrder;
    r.bVec = f0;
    r.aMat = jMat;
    r.outX = yOut;
    return r;
  }

  export newtonDense(n: i32, xVec: ptr<f64>, fVec: ptr<f64>, jacMat: ptr<f64>, tol: f64): SolveRequest {
    let r: SolveRequest = SolveRequest.empty(ProblemKind.RootFinding, SolverAlgo.Newton);
    r.n = n;
    r.xVec = xVec;
    r.bVec = fVec;
    r.aMat = jacMat;
    r.outX = xVec;
    r.tol = tol;
    return r;
  }

  export intervalNewton(box: Interval, fMid: f64, dfLo: f64, dfHi: f64, tol: f64): SolveRequest {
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
  box: Interval;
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
    box: Interval.empty(),
    certStatus: CertStatus.Pending,
  };
}

function dispatchLP(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  let lpHandle: usize = req.handle;
  let rc: i32 = -1;

  if (lpHandle != 0) {
    let outX: ptr<f64> = req.outX;
    let outOpt: ptr<f64> = req.outScalar;
    let mark: usize = stdArenaMark();
    if ((outX as usize) == 0 && req.n > 0) outX = stdAlloc(req.n * 8) as ptr<f64>;
    if ((outOpt as usize) == 0) outOpt = stdAlloc(8) as ptr<f64>;
    outOpt[0] = 0.0;
    rc = simplexSolve(lpHandle, outX, outOpt);
    out.scalar = outOpt[0];
    stdArenaReset(mark);
  } else if (req.m > 0 && req.n > 0 && (req.aMat as usize) != 0 && (req.bVec as usize) != 0 && (req.cVec as usize) != 0) {
    let mark: usize = stdArenaMark();
    let tmpLp: usize = simplexNew(req.m, req.n);
    let aBase: usize = req.aMat as usize;
    let stride: usize = (req.n * 8) as usize;
    for (let r: i32 = 0; r < req.m; r += 1) {
      simplexSetConstraint(tmpLp, r, (aBase + (r as usize) * stride) as ptr<f64>, req.bVec[r]);
    }
    simplexSetObjective(tmpLp, req.cVec);
    let outX: ptr<f64> = req.outX;
    if ((outX as usize) == 0) outX = stdAlloc(req.n * 8) as ptr<f64>;
    let outOpt: ptr<f64> = req.outScalar;
    if ((outOpt as usize) == 0) outOpt = stdAlloc(8) as ptr<f64>;
    outOpt[0] = 0.0;
    rc = simplexSolve(tmpLp, outX, outOpt);
    out.scalar = outOpt[0];
    stdArenaReset(mark);
  } else {
    out.retcode = SolveReturnCode.Failure;
    return out;
  }

  if (rc == 1) {
    out.retcode = SolveReturnCode.Success;
    out.converged = true;
    out.consistent = true;
  } else if (rc == 0) {
    out.retcode = SolveReturnCode.Unbounded;
  } else {
    out.retcode = SolveReturnCode.MaxIters;
  }
  return out;
}

function dispatchQP(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  if (req.n <= 0 || (req.aMat as usize) == 0 || (req.cVec as usize) == 0 || (req.xVec as usize) == 0) {
    return out;
  }
  let maxIt: i32 = req.maxIter if req.maxIter > 0 else 200;
  let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-8;
  let iters: i32 = 0;
  if ((req.work as usize) != 0) {
    iters = qpSolveBoxF64(req.n, req.aMat, req.cVec, req.lb, req.ub, req.xVec, req.work, maxIt, tol);
  } else {
    let mark: usize = stdArenaMark();
    let w: ptr<f64> = stdAlloc(req.n * 3 * 8) as ptr<f64>;
    iters = qpSolveBoxF64(req.n, req.aMat, req.cVec, req.lb, req.ub, req.xVec, w, maxIt, tol);
    stdArenaReset(mark);
  }
  if ((req.outX as usize) != 0 && (req.outX as usize) != (req.xVec as usize)) {
    for (let i: i32 = 0; i < req.n; i += 1) req.outX[i] = req.xVec[i];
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
    let fMid: Interval = Interval.fromPoint(req.param0);
    let dfIv: Interval = Interval.fromBounds(req.param1, req.rtol);
    if (dfIv.isEmpty()) {
      out.retcode = SolveReturnCode.Failure;
      return out;
    }
    let stepIv: Interval = fMid.div(dfIv);
    let newtonIv: Interval = Interval.fromPoint(m).sub(stepIv);
    let contracted: Interval = req.ivBox.intersect(newtonIv);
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
    if ((req.cert as usize) != 0) {
      req.cert.addIntervalClaim(contracted, out.scalar);
      out.certStatus = req.cert.verifyAll();
    }
    return out;
  }

  if (req.n > 0 && (req.xVec as usize) != 0 && (req.bVec as usize) != 0 && (req.aMat as usize) != 0) {
    let mark: usize = stdArenaMark();
    let step: f64 = newtonStepDense(req.n, req.xVec, req.bVec, req.aMat);
    stdArenaReset(mark);
    if (step < 0.0) {
      out.retcode = SolveReturnCode.Singular;
      return out;
    }
    if ((req.outX as usize) != 0 && (req.outX as usize) != (req.xVec as usize)) {
      for (let i: i32 = 0; i < req.n; i += 1) req.outX[i] = req.xVec[i];
    }
    if ((req.outScalar as usize) != 0) req.outScalar[0] = step;
    let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-9;
    out.iters = 1;
    out.scalar = step;
    out.converged = step <= tol;
    out.consistent = true;
    out.retcode = SolveReturnCode.Success;
    if ((req.cert as usize) != 0) {
      let maxRes: f64 = 0.0;
      for (let i: i32 = 0; i < req.n; i += 1) {
        let r: f64 = fabs(req.bVec[i]);
        if (r > maxRes) maxRes = r;
      }
      req.cert.addResidualClaim(maxRes, tol);
      out.certStatus = req.cert.verifyAll();
    }
    return out;
  }

  if (req.n == 2 && (req.outX as usize) != 0) {
    let maxIt: i32 = req.maxIter if req.maxIter > 0 else 50;
    let tol: f64 = req.tol if req.tol > 0.0 else 1.0e-9;
    let x0: f64 = req.xVec[0] if (req.xVec as usize) != 0 else 1.0;
    let y0: f64 = req.xVec[1] if (req.xVec as usize) != 0 else 0.0;
    let mark: usize = stdArenaMark();
    let iters: i32 = newtonSolve2x2(x0, y0, req.param0, req.param1, req.outX, maxIt, tol);
    stdArenaReset(mark);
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
  if (req.handle == 0) return out;
  let mark: usize = stdArenaMark();
  let res: i32 = satSolve(req.handle);
  stdArenaReset(mark);
  out.iters = 1;
  out.converged = true;
  if (res == 1) {
    out.satisfiable = true;
    out.consistent = true;
    out.scalar = 1.0;
    out.retcode = SolveReturnCode.Success;
    if ((req.outModel as usize) != 0 && req.n > 0) {
      for (let i: i32 = 0; i < req.n; i += 1) {
        req.outModel[i] = satModelVal(req.handle, i + 1);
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
  if (req.handle == 0) return out;
  let ok: bool = octClose(req.handle);
  out.iters = 1;
  out.converged = true;
  out.consistent = ok;
  out.scalar = 1.0 if ok else 0.0;
  out.retcode = SolveReturnCode.Success if ok else SolveReturnCode.Infeasible;
  return out;
}

function dispatchODE(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  if (req.algo == SolverAlgo.BDF) {
    return dispatchDAE(req);
  }
  if (req.handle == 0) return out;
  let st: Rk45Stepper = (req.handle as Rk45Stepper);
  let more: bool = rk45Advance(st);
  out.iters = st.stage;
  out.scalar = st.lastErr;
  out.converged = more || st.accepted;
  out.consistent = true;
  out.retcode = SolveReturnCode.Success;
  if (!more && (req.cert as usize) != 0) {
    req.cert.addResidualClaim(st.lastErr, 1.0);
    out.certStatus = req.cert.verifyAll();
  }
  return out;
}

function dispatchDAE(req: SolveRequest): SolveOutcome {
  let out: SolveOutcome = makeOutcome(req.kind, req.algo);
  if ((req.bVec as usize) == 0 || (req.aMat as usize) == 0) return out;
  let maxOrd: i32 = req.maxOrder if req.maxOrder > 0 else 5;
  let ok: bool = false;
  if (req.handle != 0) {
    let yOut: ptr<f64> = req.outX if (req.outX as usize) != 0 else req.xVec;
    if ((yOut as usize) == 0) return out;
    ok = bdfStep(req.handle, req.dt, maxOrd, req.bVec, req.aMat, yOut);
  } else if (req.n > 0 && (req.xVec as usize) != 0) {
    let yOut: ptr<f64> = req.outX if (req.outX as usize) != 0 else req.xVec;
    let mark: usize = stdArenaMark();
    let bp: usize = bdfNew(req.n, req.xVec);
    ok = bdfStep(bp, req.dt, maxOrd, req.bVec, req.aMat, yOut);
    stdArenaReset(mark);
  } else {
    return out;
  }
  out.iters = 1;
  out.converged = ok;
  out.consistent = ok;
  out.retcode = SolveReturnCode.Success if ok else SolveReturnCode.Singular;
  return out;
}

// Unified single-verb solver entry point routing to std/ solvers.
export function solveDispatch(req: SolveRequest): SolveOutcome {
  switch (req.kind) {
    LP => { return dispatchLP(req); },
    QP => { return dispatchQP(req); },
    NLP => { return dispatchNewtonOrRoot(req); },
    SAT => { return dispatchSAT(req); },
    Octagon => { return dispatchOctagon(req); },
    ODE => { return dispatchODE(req); },
    DAE => { return dispatchDAE(req); },
    RootFinding => { return dispatchNewtonOrRoot(req); },
    _ => { return makeOutcome(req.kind, req.algo); }
  }
}
