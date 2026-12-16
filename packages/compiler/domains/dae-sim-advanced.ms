// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Advanced DAE Simulator wiring SBG vector causalization, Homotopy initialization,
// Multi-Facet DAE descriptors (BVP, Delay, JumpReset, Stochastic, Uncertainty/STL),
// and Zero-GC Scientific Integrators (Tsit5, Radau5, Rodas4P, TrBdf2, QSS2).

import { stdAlloc } from "../std/alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../std/alloc/scratch-pool";
import { cosF64, expF64, fabs, fmax, fmin, isFiniteF64, logF64, powF64, sinF64, sqrtF64, tanF64 } from "../std/math/elementary";
import { AdTape, TapeOp } from "../std/math/sparse-hessian";
import { DaeBuilder, ExprId, VarId } from "../std/dae/dae-builder";
import {
  SbgAliasKind,
  SbgEdgeId,
  SbgGraph,
  SbgInterval,
  SbgMatchResult,
  SbgMatchStatus,
  SbgMdi,
  SbgNodeId,
  SbgNodeKind,
  SbgPwlMap,
  SbgSet,
  SbgVectorAliasTable,
  sbgAliasResolveHot,
} from "../std/dae/sbg";
import { HomotopySolver, HomotopyStatus, HomotopyStrategy } from "../std/dae/homotopy";
import {
  BvpFacet,
  BvpMethod,
  DelayChannelId,
  DelayFacet,
  DualVal,
  JumpAffectMode,
  JumpId,
  JumpRateKind,
  JumpResetFacet,
  SdeCalculus,
  SdeNoiseType,
  StateId,
  StlNodeId,
  StochasticFacet,
  UncertaintyFacet,
  evalDaeExpr,
  evalDaeExprDual,
} from "../std/dae/facets";
import {
  QssWorkspace,
  Radau5Workspace,
  Rodas4PWorkspace,
  StepResult,
  StepStatus,
  TRBDF2_GAMMA,
  TrBdf2Workspace,
  Tsit5Workspace,
} from "../std/sci/integrators";

export newtype SimVarId = i32;
export newtype SimEqId = i32;
export newtype SimStepIdx = i32;

export enum DaeIntegratorKind {
  DaeTsit5 = 0,
  DaeRadau5 = 1,
  DaeRodas4P = 2,
  DaeTrBdf2 = 3,
  DaeQss2 = 4,
  DaeSdeEulerMaruyama = 5,
  DaeJumpGillespie = 6,
  DaeBvpCollocation = 7,
}

export enum DaeSimStatus {
  SimPending = 0,
  SimOk = 1,
  SimCausalized = 2,
  SimInitialized = 3,
  SimSingularSystem = 4,
  SimConvergenceFailed = 5,
  SimInvalidConfig = 6,
}

export struct AdvancedDaeConfig {
  integrator: DaeIntegratorKind;
  t0: f64;
  tEnd: f64;
  dtInit: f64;
  atol: f64;
  rtol: f64;
  maxSteps: i32;
  homotopyStrategy: HomotopyStrategy;
  qssOrder: i32;
  qssLiqss: bool;
  sdeSeed: i64;
  sdeSteps: i32;
  jumpMaxEvents: i32;

  export fn defaults(): AdvancedDaeConfig {
    let cfg: AdvancedDaeConfig = stdAlloc(sizeof(AdvancedDaeConfig) as i32) as AdvancedDaeConfig;
    cfg.integrator = DaeIntegratorKind.DaeTsit5;
    cfg.t0 = 0.0;
    cfg.tEnd = 1.0;
    cfg.dtInit = 0.01;
    cfg.atol = 1.0e-8;
    cfg.rtol = 1.0e-6;
    cfg.maxSteps = 10000;
    cfg.homotopyStrategy = HomotopyStrategy.Residual;
    cfg.qssOrder = 2;
    cfg.qssLiqss = false;
    cfg.sdeSeed = 1337 as i64;
    cfg.sdeSteps = 100;
    cfg.jumpMaxEvents = 512;
    return cfg;
  }
}

export struct AdvancedDaeResult {
  status: DaeSimStatus;
  stepsTaken: i32;
  rejectedSteps: i32;
  finalTime: f64;
  stlMargin: f64;
  homotopyStatus: HomotopyStatus;
  sbgMatchStatus: SbgMatchStatus;
  aliasedVarCount: i32;
  recordedPoints: i32;
  timesPtr: ptr<f64>;
  statesPtr: ptr<f64>;
  envTrajPtr: ptr<f64>;
  envDim: i32;
  bvpMaxResidual: f64;
}

// ============================================================================
// @no_gc Hot Kernels for State Gathering, RHS & Dual-AD Jacobian Evaluation
// ============================================================================

@no_gc
fn simCopyF64(dst: ptr<f64>, src: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@no_gc
fn simScatterStateToEnv(stateVars: ptr<VarId>, yState: ptr<f64>, nStates: i32, envVals: ptr<f64>, envDim: i32): void {
  for (let i: i32 = 0; i < nStates; i += 1) {
    let vid: i32 = stateVars[i] as i32;
    if (vid >= 0 && vid < envDim) {
      envVals[vid] = yState[i];
    }
  }
}

@no_gc
fn simEvalRhsVec(
  dae: ptr<DaeBuilder>,
  stateVars: ptr<VarId>,
  rhsExprs: ptr<ExprId>,
  nStates: i32,
  yState: ptr<f64>,
  envVals: ptr<f64>,
  envDim: i32,
  outF: ptr<f64>
): void {
  simScatterStateToEnv(stateVars, yState, nStates, envVals, envDim);
  for (let i: i32 = 0; i < nStates; i += 1) {
    let eid: ExprId = rhsExprs[i];
    outF[i] = (eid as i32) >= 0 ? evalDaeExpr(dae, eid, envVals) : 0.0;
  }
}

@no_gc
fn simEvalRhsAndJacobian(
  dae: ptr<DaeBuilder>,
  stateVars: ptr<VarId>,
  rhsExprs: ptr<ExprId>,
  nStates: i32,
  yState: ptr<f64>,
  envVals: ptr<f64>,
  envDots: ptr<f64>,
  envDim: i32,
  outF: ptr<f64>,
  outJ: ptr<f64>,
  needJac: bool
): void {
  simScatterStateToEnv(stateVars, yState, nStates, envVals, envDim);
  if (!needJac) {
    for (let row: i32 = 0; row < nStates; row += 1) {
      let eid: ExprId = rhsExprs[row];
      outF[row] = (eid as i32) >= 0 ? evalDaeExpr(dae, eid, envVals) : 0.0;
    }
    return;
  }

  for (let i: i32 = 0; i < envDim; i += 1) envDots[i] = 0.0;
  for (let col: i32 = 0; col < nStates; col += 1) {
    let vid: i32 = stateVars[col] as i32;
    if (vid >= 0 && vid < envDim) envDots[vid] = 1.0;
    for (let row: i32 = 0; row < nStates; row += 1) {
      let eid: ExprId = rhsExprs[row];
      let dv: DualVal = (eid as i32) >= 0
        ? evalDaeExprDual(dae, eid, envVals, envDots)
        : DualVal { val: 0.0, dot: 0.0 };
      if (col == 0) outF[row] = dv.val;
      outJ[row * nStates + col] = dv.dot;
    }
    if (vid >= 0 && vid < envDim) envDots[vid] = 0.0;
  }
}

@no_gc
fn simRecordPoint(
  recIdx: i32,
  maxRec: i32,
  t: f64,
  yState: ptr<f64>,
  nStates: i32,
  envVals: ptr<f64>,
  envDim: i32,
  timesPtr: ptr<f64>,
  statesPtr: ptr<f64>,
  envTrajPtr: ptr<f64>
): i32 {
  if (recIdx >= maxRec) return recIdx;
  timesPtr[recIdx] = t;
  let stOff: i32 = recIdx * nStates;
  for (let i: i32 = 0; i < nStates; i += 1) {
    statesPtr[stOff + i] = yState[i];
  }
  simScatterStateToEnv(0 as ptr<VarId>, yState, 0, envVals, envDim);
  let envOff: i32 = recIdx * envDim;
  for (let i: i32 = 0; i < envDim; i += 1) {
    envTrajPtr[envOff + i] = envVals[i];
  }
  return recIdx + 1;
}

@no_gc
fn simMaxAbsVec(v: ptr<f64>, n: i32): f64 {
  let m: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let a: f64 = fabs(v[i]);
    if (!isFiniteF64(a)) return a;
    if (a > m) m = a;
  }
  return m;
}

@no_gc
fn simEvalTapeForwardSafe(tape: ptr<AdTape>, varVals: ptr<f64>, numVars: i32, tBuf: ptr<f64>): void {
  let len: i32 = tape.length;
  let kConst: i32 = TapeOp.Const as i32;
  let kVar: i32 = TapeOp.Var as i32;
  let kAdd: i32 = TapeOp.Add as i32;
  let kSub: i32 = TapeOp.Sub as i32;
  let kMul: i32 = TapeOp.Mul as i32;
  let kDiv: i32 = TapeOp.Div as i32;
  let kPow: i32 = TapeOp.Pow as i32;
  let kNeg: i32 = TapeOp.Neg as i32;
  let kSin: i32 = TapeOp.Sin as i32;
  let kCos: i32 = TapeOp.Cos as i32;
  let kTan: i32 = TapeOp.Tan as i32;
  let kExp: i32 = TapeOp.Exp as i32;
  let kLog: i32 = TapeOp.Log as i32;
  let kSqrt: i32 = TapeOp.Sqrt as i32;

  for (let i: i32 = 0; i < len; i += 1) {
    let op: i32 = tape.kinds[i];
    let a: i32 = tape.data1[i];
    let b: i32 = tape.data2[i];
    if (op == kConst) {
      tBuf[i] = tape.vals[i];
    } else if (op == kVar) {
      tBuf[i] = (a >= 0 && a < numVars) ? varVals[a] : 0.0;
    } else if (op == kAdd) {
      tBuf[i] = tBuf[a] + tBuf[b];
    } else if (op == kSub) {
      tBuf[i] = tBuf[a] - tBuf[b];
    } else if (op == kMul) {
      tBuf[i] = tBuf[a] * tBuf[b];
    } else if (op == kDiv) {
      tBuf[i] = tBuf[a] / tBuf[b];
    } else if (op == kPow) {
      tBuf[i] = powF64(tBuf[a], tBuf[b]);
    } else if (op == kNeg) {
      tBuf[i] = -tBuf[a];
    } else if (op == kSin) {
      tBuf[i] = sinF64(tBuf[a]);
    } else if (op == kCos) {
      tBuf[i] = cosF64(tBuf[a]);
    } else if (op == kTan) {
      tBuf[i] = tanF64(tBuf[a]);
    } else if (op == kExp) {
      tBuf[i] = expF64(tBuf[a]);
    } else if (op == kLog) {
      tBuf[i] = logF64(tBuf[a]);
    } else if (op == kSqrt) {
      tBuf[i] = sqrtF64(tBuf[a]);
    }
  }
}

@no_gc
fn simEvalTapeReverseSafe(
  tape: ptr<AdTape>,
  tBuf: ptr<f64>,
  dtBuf: ptr<f64>,
  outputIdx: i32,
  outGrads: ptr<f64>,
  numVars: i32
): void {
  let len: i32 = tape.length;
  if (outputIdx < 0 || outputIdx >= len) return;
  for (let i: i32 = 0; i < len; i += 1) dtBuf[i] = 0.0;
  for (let j: i32 = 0; j < numVars; j += 1) outGrads[j] = 0.0;
  dtBuf[outputIdx] = 1.0;

  let kVar: i32 = TapeOp.Var as i32;
  let kAdd: i32 = TapeOp.Add as i32;
  let kSub: i32 = TapeOp.Sub as i32;
  let kMul: i32 = TapeOp.Mul as i32;
  let kDiv: i32 = TapeOp.Div as i32;
  let kPow: i32 = TapeOp.Pow as i32;
  let kNeg: i32 = TapeOp.Neg as i32;
  let kSin: i32 = TapeOp.Sin as i32;
  let kCos: i32 = TapeOp.Cos as i32;
  let kTan: i32 = TapeOp.Tan as i32;
  let kExp: i32 = TapeOp.Exp as i32;
  let kLog: i32 = TapeOp.Log as i32;
  let kSqrt: i32 = TapeOp.Sqrt as i32;

  let i: i32 = len - 1;
  while (i >= 0) {
    let dti: f64 = dtBuf[i];
    if (dti != 0.0) {
      let op: i32 = tape.kinds[i];
      let a: i32 = tape.data1[i];
      let b: i32 = tape.data2[i];
      if (op == kVar) {
        if (a >= 0 && a < numVars) outGrads[a] = outGrads[a] + dti;
      } else if (op == kAdd) {
        dtBuf[a] = dtBuf[a] + dti;
        dtBuf[b] = dtBuf[b] + dti;
      } else if (op == kSub) {
        dtBuf[a] = dtBuf[a] + dti;
        dtBuf[b] = dtBuf[b] - dti;
      } else if (op == kMul) {
        dtBuf[a] = dtBuf[a] + dti * tBuf[b];
        dtBuf[b] = dtBuf[b] + dti * tBuf[a];
      } else if (op == kDiv) {
        let tb: f64 = tBuf[b];
        dtBuf[a] = dtBuf[a] + dti / tb;
        dtBuf[b] = dtBuf[b] - (dti * tBuf[a]) / (tb * tb);
      } else if (op == kPow) {
        let base: f64 = tBuf[a];
        let ex: f64 = tBuf[b];
        dtBuf[a] = dtBuf[a] + dti * ex * powF64(base, ex - 1.0);
        if (base > 0.0) dtBuf[b] = dtBuf[b] + dti * tBuf[i] * logF64(base);
      } else if (op == kNeg) {
        dtBuf[a] = dtBuf[a] - dti;
      } else if (op == kSin) {
        dtBuf[a] = dtBuf[a] + dti * cosF64(tBuf[a]);
      } else if (op == kCos) {
        dtBuf[a] = dtBuf[a] - dti * sinF64(tBuf[a]);
      } else if (op == kTan) {
        let ti: f64 = tBuf[i];
        dtBuf[a] = dtBuf[a] + dti * (1.0 + ti * ti);
      } else if (op == kExp) {
        dtBuf[a] = dtBuf[a] + dti * tBuf[i];
      } else if (op == kLog) {
        dtBuf[a] = dtBuf[a] + dti / tBuf[a];
      } else if (op == kSqrt) {
        dtBuf[a] = dtBuf[a] + dti / (2.0 * tBuf[i]);
      }
    }
    i -= 1;
  }
}

@no_gc
fn simEvalTapesSystemSafe(
  n: i32,
  tapes: ptr<usize>,
  outIndices: ptr<i32>,
  zVals: ptr<f64>,
  totalVars: i32,
  tBuf: ptr<f64>,
  dtBuf: ptr<f64>,
  gradsBuf: ptr<f64>,
  outR: ptr<f64>,
  outJ: ptr<f64>,
  needJac: bool
): void {
  for (let row: i32 = 0; row < n; row += 1) {
    let tape: ptr<AdTape> = tapes[row] as ptr<AdTape>;
    simEvalTapeForwardSafe(tape, zVals, totalVars, tBuf);
    let outIdx: i32 = outIndices[row];
    outR[row] = (outIdx >= 0 && outIdx < tape.length) ? tBuf[outIdx] : 0.0;
    if (needJac) {
      simEvalTapeReverseSafe(tape, tBuf, dtBuf, outIdx, gradsBuf, totalVars);
      let rOff: i32 = row * n;
      for (let col: i32 = 0; col < n; col += 1) {
        outJ[rOff + col] = gradsBuf[col];
      }
    }
  }
}

// ============================================================================
// Unified Advanced DAE Simulator
// ============================================================================

export struct AdvancedDaeSimulator {
  dae: ptr<DaeBuilder>;
  config: AdvancedDaeConfig;
  pool: ptr<ScratchPool>;
  ownsPool: bool;

  // SoA State Equations (dx_i/dt = rhsExpr_i)
  nStates: i32;
  stateCap: i32;
  stateVars: ptr<VarId>;
  rhsExprs: ptr<ExprId>;
  yInit: ptr<f64>;
  yCur: ptr<f64>; // Full DaeBuilder variable vector

  // Subsystems
  sbgGraph: ptr<SbgGraph>;
  aliasTable: ptr<SbgVectorAliasTable>;
  homotopy: ptr<HomotopySolver>;
  bvpFacet: ptr<BvpFacet>;
  delayFacet: ptr<DelayFacet>;
  jumpFacet: ptr<JumpResetFacet>;
  stochasticFacet: ptr<StochasticFacet>;
  uncertaintyFacet: ptr<UncertaintyFacet>;

  // Integrator Workspaces (lazily created per dimension)
  tsit5: ptr<Tsit5Workspace>;
  radau5: ptr<Radau5Workspace>;
  rodas4p: ptr<Rodas4PWorkspace>;
  trbdf2: ptr<TrBdf2Workspace>;
  qss: ptr<QssWorkspace>;
  wsDim: i32;

  lastMatchStatus: SbgMatchStatus;
  lastHomotopyStatus: HomotopyStatus;
  lastResult: AdvancedDaeResult;

  export fn create(
    dae: ptr<DaeBuilder>,
    config: AdvancedDaeConfig,
    pool: ptr<ScratchPool>
  ): ptr<AdvancedDaeSimulator> {
    let sim: ptr<AdvancedDaeSimulator> = stdAlloc(sizeof(AdvancedDaeSimulator) as i32) as ptr<AdvancedDaeSimulator>;
    sim.dae = dae;
    sim.config = config;
    if ((pool as usize) == 0) {
      sim.pool = scratchPoolNew(65536);
      sim.ownsPool = true;
    } else {
      sim.pool = pool;
      sim.ownsPool = false;
    }

    sim.nStates = 0;
    sim.stateCap = 16;
    sim.stateVars = stdAlloc(sim.stateCap * 4) as ptr<VarId>;
    sim.rhsExprs = stdAlloc(sim.stateCap * 4) as ptr<ExprId>;
    sim.yInit = stdAlloc(sim.stateCap * 8) as ptr<f64>;

    let envCap: i32 = (dae as usize) != 0 && dae.varCount > 16 ? dae.varCount : 64;
    sim.yCur = stdAlloc(envCap * 8) as ptr<f64>;
    for (let i: i32 = 0; i < envCap; i += 1) sim.yCur[i] = 0.0;
    if ((dae as usize) != 0) {
      for (let i: i32 = 0; i < dae.varCount; i += 1) {
        sim.yCur[i] = dae.varPtr(i as VarId).startVal;
      }
    }

    sim.sbgGraph = SbgGraph.create(1, 0 as ptr<SbgSet>, 0 as ptr<SbgSet>, 0 as ptr<SbgPwlMap>, 0 as ptr<SbgPwlMap>);
    sim.aliasTable = SbgVectorAliasTable.create(16);
    sim.homotopy = 0 as ptr<HomotopySolver>;

    sim.bvpFacet = BvpFacet.create(dae);
    sim.delayFacet = DelayFacet.create(dae, 256);
    sim.jumpFacet = JumpResetFacet.create(dae, sim.pool);
    sim.stochasticFacet = StochasticFacet.create(dae, sim.pool);
    sim.uncertaintyFacet = UncertaintyFacet.create(dae, sim.pool);

    sim.tsit5 = 0 as ptr<Tsit5Workspace>;
    sim.radau5 = 0 as ptr<Radau5Workspace>;
    sim.rodas4p = 0 as ptr<Rodas4PWorkspace>;
    sim.trbdf2 = 0 as ptr<TrBdf2Workspace>;
    sim.qss = 0 as ptr<QssWorkspace>;
    sim.wsDim = 0;

    sim.lastMatchStatus = SbgMatchStatus.Unmatched;
    sim.lastHomotopyStatus = HomotopyStatus.Pending;
    sim.lastResult = AdvancedDaeResult {
      status: DaeSimStatus.SimPending,
      stepsTaken: 0,
      rejectedSteps: 0,
      finalTime: config.t0,
      stlMargin: 0.0,
      homotopyStatus: HomotopyStatus.Pending,
      sbgMatchStatus: SbgMatchStatus.Unmatched,
      aliasedVarCount: 0,
      recordedPoints: 0,
      timesPtr: 0 as ptr<f64>,
      statesPtr: 0 as ptr<f64>,
      envTrajPtr: 0 as ptr<f64>,
      envDim: 0,
      bvpMaxResidual: 0.0,
    };
    return sim;
  }

  export fn dispose(self: ptr<AdvancedDaeSimulator>): void {
    if ((self.homotopy as usize) != 0) {
      self.homotopy.dispose();
      self.homotopy = 0 as ptr<HomotopySolver>;
    }
    if (self.ownsPool && (self.pool as usize) != 0) {
      self.pool.dispose();
      self.pool = 0 as ptr<ScratchPool>;
    }
  }

  export fn addStateEquation(
    self: ptr<AdvancedDaeSimulator>,
    varId: VarId,
    rhsExpr: ExprId,
    y0: f64
  ): SimEqId {
    if (self.nStates >= self.stateCap) {
      let nc: i32 = self.stateCap * 2;
      let nv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let nr: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let ny: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.nStates; i += 1) {
        nv[i] = self.stateVars[i];
        nr[i] = self.rhsExprs[i];
        ny[i] = self.yInit[i];
      }
      self.stateVars = nv;
      self.rhsExprs = nr;
      self.yInit = ny;
      self.stateCap = nc;
    }
    let idx: i32 = self.nStates;
    self.stateVars[idx] = varId;
    self.rhsExprs[idx] = rhsExpr;
    self.yInit[idx] = y0;
    let vid: i32 = varId as i32;
    if (vid >= 0 && vid < self.dae.varCount) {
      self.yCur[vid] = y0;
    }
    self.nStates = idx + 1;
    return idx as SimEqId;
  }

  export fn registerVectorAlias(
    self: ptr<AdvancedDaeSimulator>,
    elimVarId: i32,
    targetVarId: i32,
    lo: i32,
    hi: i32,
    elimOff: i32,
    targetOff: i32,
    elimLen: i32,
    relSign: i32
  ): bool {
    return self.aliasTable.tryAddVectorAlias(
      elimVarId,
      targetVarId,
      SbgInterval.make(lo, 1, hi),
      elimOff,
      targetOff,
      elimLen,
      relSign
    );
  }

  export fn addVectorCoupling(
    self: ptr<AdvancedDaeSimulator>,
    dims: i32,
    eqDom: ptr<SbgSet>,
    unkDom: ptr<SbgSet>,
    eqArenaId: i32,
    unkArenaId: i32,
    gainPtr: ptr<i32>,
    offPtr: ptr<i32>
  ): SbgEdgeId {
    if (self.sbgGraph.dims != dims && dims > 0) {
      self.sbgGraph = SbgGraph.create(dims, 0 as ptr<SbgSet>, 0 as ptr<SbgSet>, 0 as ptr<SbgPwlMap>, 0 as ptr<SbgPwlMap>);
    }
    let eqNode: SbgNodeId = self.sbgGraph.addNode(SbgNodeKind.Equation, eqArenaId, eqDom);
    let unkNode: SbgNodeId = self.sbgGraph.addNode(SbgNodeKind.StateDer, unkArenaId, unkDom);
    return self.sbgGraph.addEdge(eqNode, unkNode, eqDom, gainPtr, offPtr);
  }

  // Runs SBG vector alias resolution, connected components, and bipartite matching.
  export fn causalizeVectorSystem(self: ptr<AdvancedDaeSimulator>): SbgMatchResult {
    sbgAliasResolveHot(self.aliasTable);

    // If caller did not populate custom array nodes, synthesize 1D SBG graph from registered states
    if (self.sbgGraph.nodeCount == 0 && self.nStates > 0) {
      let n: i32 = self.nStates;
      let domSet: ptr<SbgSet> = SbgSet.fromInterval(1, 1, n);
      let g: ptr<SbgGraph> = SbgGraph.create(
        1,
        domSet,
        domSet,
        SbgPwlMap.identity(domSet),
        SbgPwlMap.identity(domSet)
      );
      let gain: ptr<i32> = self.pool.allocI32(1);
      let off: ptr<i32> = self.pool.allocI32(1);
      gain[0] = 1;
      off[0] = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ptSet: ptr<SbgSet> = SbgSet.fromInterval(i + 1, 1, i + 1);
        let eqN: SbgNodeId = g.addNode(SbgNodeKind.Equation, i, ptSet);
        let unN: SbgNodeId = g.addNode(SbgNodeKind.StateDer, self.stateVars[i] as i32, ptSet);
        g.addEdge(eqN, unN, ptSet, gain, off);
      }
      self.sbgGraph = g;
    }

    let _comps: ptr<SbgPwlMap> = self.sbgGraph.connectedComponents();
    let mr: SbgMatchResult = self.sbgGraph.matchBipartite();
    self.lastMatchStatus = mr.status;
    self.lastResult.sbgMatchStatus = mr.status;
    self.lastResult.aliasedVarCount = self.aliasTable.count;
    if (mr.isFullEquationMatch && self.lastResult.status == DaeSimStatus.SimPending) {
      self.lastResult.status = DaeSimStatus.SimCausalized;
    }
    return mr;
  }

  // Solves initialization either via compiled AdTapes or via reverse-communication on registered DAE RHS.
  export fn initializeHomotopy(
    self: ptr<AdvancedDaeSimulator>,
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    let n: i32 = self.nStates > 0 ? self.nStates : (totalVars > 0 ? totalVars : 1);
    if ((self.homotopy as usize) == 0 || self.homotopy.n != n) {
      if ((self.homotopy as usize) != 0) self.homotopy.dispose();
      self.homotopy = HomotopySolver.create(n, self.config.homotopyStrategy, self.pool);
    }

    let zStart: ptr<f64> = (z0 as usize) != 0 ? z0 : self.yInit;
    let st: HomotopyStatus = HomotopyStatus.Pending;

    if ((tapes as usize) != 0) {
      let tv: i32 = totalVars > n ? totalVars : n;
      let maxTapeLen: i32 = 1;
      for (let r: i32 = 0; r < n; r += 1) {
        let tr: ptr<AdTape> = tapes[r] as ptr<AdTape>;
        if (tr.length > maxTapeLen) maxTapeLen = tr.length;
      }
      with (scratchScope(self.pool)) {
        let tBuf: ptr<f64> = self.pool.allocF64(maxTapeLen);
        let dtBuf: ptr<f64> = self.pool.allocF64(maxTapeLen);
        let gradsBuf: ptr<f64> = self.pool.allocF64(tv);
        let rVec: ptr<f64> = self.pool.allocF64(n);
        let jMat: ptr<f64> = self.pool.allocF64(n * n);

        self.homotopy.beginReverseComm(zStart);
        while (self.homotopy.needsEval()) {
          let zEval: ptr<f64> = self.homotopy.evalZ();
          let needJ: bool = self.homotopy.evalNeedsJacobian();
          simEvalTapesSystemSafe(n, tapes, outIndices, zEval, tv, tBuf, dtBuf, gradsBuf, rVec, jMat, needJ);
          self.homotopy.submitEval(rVec, jMat);
        }
        st = self.homotopy.status;
        if ((outZ as usize) != 0) {
          simCopyF64(outZ, self.homotopy.z, n);
        }
      }
    } else if (self.nStates > 0) {
      let envDim: i32 = self.dae.varCount > n ? self.dae.varCount : n;
      with (scratchScope(self.pool)) {
        let envVals: ptr<f64> = self.pool.allocF64(envDim);
        let envDots: ptr<f64> = self.pool.allocF64(envDim);
        let rVec: ptr<f64> = self.pool.allocF64(n);
        let jMat: ptr<f64> = self.pool.allocF64(n * n);
        simCopyF64(envVals, self.yCur, envDim);

        self.homotopy.beginReverseComm(zStart);
        while (self.homotopy.needsEval()) {
          let zEval: ptr<f64> = self.homotopy.evalZ();
          let needJ: bool = self.homotopy.evalNeedsJacobian();
          simEvalRhsAndJacobian(
            self.dae,
            self.stateVars,
            self.rhsExprs,
            n,
            zEval,
            envVals,
            envDots,
            envDim,
            rVec,
            jMat,
            needJ
          );
          self.homotopy.submitEval(rVec, jMat);
        }
        st = self.homotopy.status;
        if ((outZ as usize) != 0) {
          simCopyF64(outZ, self.homotopy.z, n);
        }
      }
    } else {
      st = HomotopyStatus.Diverged;
    }

    self.lastHomotopyStatus = st;
    self.lastResult.homotopyStatus = st;
    if (st == HomotopyStatus.Converged) {
      if ((outZ as usize) != 0 && self.nStates > 0) {
        simCopyF64(self.yInit, outZ, self.nStates);
        simScatterStateToEnv(self.stateVars, outZ, self.nStates, self.yCur, self.dae.varCount);
      }
      self.lastResult.status = DaeSimStatus.SimInitialized;
    }
    return st;
  }

  fn ensureWorkspaces(self: ptr<AdvancedDaeSimulator>, n: i32): void {
    if (self.wsDim == n && (self.tsit5 as usize) != 0) return;
    let atol: f64 = self.config.atol;
    let rtol: f64 = self.config.rtol;
    self.tsit5 = Tsit5Workspace.create(self.pool, n, atol, rtol);
    self.radau5 = Radau5Workspace.create(self.pool, n, atol, rtol);
    self.rodas4p = Rodas4PWorkspace.create(self.pool, n, atol, rtol);
    self.trbdf2 = TrBdf2Workspace.create(self.pool, n, atol, rtol);
    self.qss = QssWorkspace.create(self.pool, n, self.config.qssOrder, self.config.qssLiqss, atol, rtol);
    self.wsDim = n;
  }

  export fn integrate(self: ptr<AdvancedDaeSimulator>): AdvancedDaeResult {
    let n: i32 = self.nStates;
    let t0: f64 = self.config.t0;
    let tEnd: f64 = self.config.tEnd;
    if (n <= 0 || tEnd < t0 || self.config.maxSteps <= 0) {
      self.lastResult.status = DaeSimStatus.SimInvalidConfig;
      return self.lastResult;
    }

    self.ensureWorkspaces(n);

    let envDim: i32 = self.dae.varCount > n ? self.dae.varCount : n;
    let maxRec: i32 = self.config.maxSteps + 2;
    if (maxRec > 4096) maxRec = 4096;
    let timesPtr: ptr<f64> = stdAlloc(maxRec * 8) as ptr<f64>;
    let statesPtr: ptr<f64> = stdAlloc(maxRec * n * 8) as ptr<f64>;
    let envTrajPtr: ptr<f64> = stdAlloc(maxRec * envDim * 8) as ptr<f64>;

    let status: DaeSimStatus = DaeSimStatus.SimOk;
    let stepsTaken: i32 = 0;
    let rejectedSteps: i32 = 0;
    let recCount: i32 = 0;
    let t: f64 = t0;
    let bvpResMax: f64 = 0.0;

    with (scratchScope(self.pool)) {
      let y: ptr<f64> = self.pool.allocF64(n);
      let yNew: ptr<f64> = self.pool.allocF64(n);
      let f0: ptr<f64> = self.pool.allocF64(n);
      let fStage: ptr<f64> = self.pool.allocF64(n);
      let dfdt: ptr<f64> = self.pool.allocF64(n);
      let jMat: ptr<f64> = self.pool.allocF64(n * n);
      let yStage: ptr<f64> = self.pool.allocF64(n);
      let envVals: ptr<f64> = self.pool.allocF64(envDim);
      let envDots: ptr<f64> = self.pool.allocF64(envDim);

      simCopyF64(y, self.yInit, n);
      simCopyF64(envVals, self.yCur, envDim);
      simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
      for (let i: i32 = 0; i < n; i += 1) dfdt[i] = 0.0;

      // Record initial point
      timesPtr[0] = t0;
      for (let i: i32 = 0; i < n; i += 1) statesPtr[i] = y[i];
      for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[i] = envVals[i];
      recCount = 1;

      if (self.delayFacet.channelCount() > 0) {
        self.delayFacet.recordHistory(t0, envVals, envDim);
      }

      match (self.config.integrator) {
        DaeTsit5 => {
          let dt: f64 = self.config.dtInit > 0.0 ? self.config.dtInit : (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < self.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            self.tsit5.beginStep(t, dt, y);
            simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.tsit5.evalY, envVals, envDim, self.tsit5.evalK);
            while (self.tsit5.nextEval()) {
              simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.tsit5.evalY, envVals, envDim, self.tsit5.evalK);
            }
            let sr: StepResult = self.tsit5.stepResult();
            if (sr.status == StepStatus.Accepted) {
              t = self.tsit5.t;
              dt = self.tsit5.dt;
              stepsTaken += 1;
              simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
              if (self.delayFacet.channelCount() > 0) {
                self.delayFacet.recordHistory(t, envVals, envDim);
              }
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
            } else {
              dt = self.tsit5.dt;
              rejectedSteps += 1;
              if (dt < 1.0e-15) {
                status = DaeSimStatus.SimConvergenceFailed;
                break;
              }
            }
          }
        },

        DaeRadau5 => {
          let dt: f64 = self.config.dtInit > 0.0 ? self.config.dtInit : (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < self.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(self.dae, self.stateVars, self.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!self.radau5.factorDecoupled(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            self.radau5.resetStages();
            let newtonOk: bool = false;
            for (let it: i32 = 0; it < 10; it += 1) {
              for (let stg: i32 = 0; stg < 3; stg += 1) {
                self.radau5.evalStageY(stg, y, yStage);
                let fDst: ptr<f64> = ((self.radau5.fAll as usize) + ((stg * n * 8) as usize)) as ptr<f64>;
                simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, yStage, envVals, envDim, fDst);
              }
              let _mr: f64 = self.radau5.stageResidual(dt, false, 0 as ptr<f64>);
              let delta: f64 = self.radau5.newtonSolveAndUpdate(y);
              if (delta < 1.0e-3) {
                newtonOk = true;
                break;
              }
            }
            if (!newtonOk) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimConvergenceFailed; break; }
              continue;
            }
            let err: f64 = self.radau5.errorEstimate(dt, false, 0 as ptr<f64>, f0, y);
            if (err <= 1.0 || dt <= 1.0e-12) {
              self.radau5.acceptStep(y);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
              let safeE: f64 = fmax(err, 1.0e-6);
              let fac: f64 = 0.9 * powF64(safeE, -0.2);
              if (fac > 2.5) fac = 2.5;
              if (fac < 0.2) fac = 0.2;
              dt *= fac;
            } else {
              rejectedSteps += 1;
              let fac: f64 = fmax(0.1, 0.9 * powF64(err, -0.2));
              dt *= fac;
            }
          }
        },

        DaeRodas4P => {
          let dt: f64 = self.config.dtInit > 0.0 ? self.config.dtInit : (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < self.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(self.dae, self.stateVars, self.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!self.rodas4p.assembleAndFactor(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            let stOk: bool = self.rodas4p.stageStep(1, dt, false, 0 as ptr<f64>, y, f0, dfdt);
            for (let stg: i32 = 2; stg <= 6 && stOk; stg += 1) {
              simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.rodas4p.yStage, envVals, envDim, fStage);
              stOk = self.rodas4p.stageStep(stg, dt, false, 0 as ptr<f64>, y, fStage, dfdt);
            }
            let err: f64 = self.rodas4p.errorNormAndFinish(y, yNew);
            if (err <= 1.0 || dt <= 1.0e-12) {
              simCopyF64(y, yNew, n);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
              let safeE: f64 = fmax(err, 1.0e-6);
              let fac: f64 = 0.9 * powF64(safeE, -0.25);
              if (fac > 2.5) fac = 2.5;
              if (fac < 0.2) fac = 0.2;
              dt *= fac;
            } else {
              rejectedSteps += 1;
              dt *= fmax(0.1, 0.9 * powF64(err, -0.25));
            }
          }
        },

        DaeTrBdf2 => {
          let dt: f64 = self.config.dtInit > 0.0 ? self.config.dtInit : (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < self.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(self.dae, self.stateVars, self.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!self.trbdf2.assembleAndFactor(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            for (let i: i32 = 0; i < n; i += 1) {
              self.trbdf2.yGamma[i] = y[i] + 0.5 * TRBDF2_GAMMA * dt * f0[i];
            }
            for (let it: i32 = 0; it < 8; it += 1) {
              simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.trbdf2.yGamma, envVals, envDim, self.trbdf2.fGamma);
              let d1: f64 = self.trbdf2.trStageNewtonStep(dt, false, 0 as ptr<f64>, y, f0);
              if (d1 < 1.0e-4) break;
            }
            for (let i: i32 = 0; i < n; i += 1) {
              self.trbdf2.yNew[i] = self.trbdf2.yGamma[i];
            }
            for (let it: i32 = 0; it < 8; it += 1) {
              simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.trbdf2.yNew, envVals, envDim, self.trbdf2.fNew);
              let d2: f64 = self.trbdf2.bdf2StageNewtonStep(dt, false, 0 as ptr<f64>, y);
              if (d2 < 1.0e-4) break;
            }
            simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.trbdf2.yNew, envVals, envDim, self.trbdf2.fNew);
            let err: f64 = self.trbdf2.errorEstimate(dt, y, f0);
            if (err <= 1.0 || dt <= 1.0e-12) {
              simCopyF64(y, self.trbdf2.yNew, n);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
              let safeE: f64 = fmax(err, 1.0e-6);
              let fac: f64 = 0.9 * powF64(safeE, -1.0 / 3.0);
              if (fac > 2.5) fac = 2.5;
              if (fac < 0.2) fac = 0.2;
              dt *= fac;
            } else {
              rejectedSteps += 1;
              dt *= fmax(0.1, 0.9 * powF64(err, -1.0 / 3.0));
            }
          }
        },

        DaeQss2 => {
          let qBuf: ptr<f64> = self.pool.allocF64(n);
          let xBuf: ptr<f64> = self.pool.allocF64(n);
          self.qss.init(t0, y);
          self.qss.evalQAll(t0, qBuf);
          simEvalRhsAndJacobian(self.dae, self.stateVars, self.rhsExprs, n, qBuf, envVals, envDots, envDim, f0, jMat, true);
          for (let i: i32 = 0; i < n; i += 1) {
            self.qss.x1[i] = f0[i];
            self.qss.diagJac[i] = jMat[i * n + i];
          }
          for (let i: i32 = 0; i < n; i += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < n; j += 1) acc += jMat[i * n + j] * f0[j];
            self.qss.x2[i] = 0.5 * acc;
            self.qss.scheduleNextCrossing(i, t0, true);
          }

          while (stepsTaken < self.config.maxSteps) {
            let idx: i32 = self.qss.findMinEvent();
            if (idx < 0) break;
            let tNext: f64 = self.qss.nextEventTime[idx];
            if (tNext > tEnd) break;
            t = tNext;
            self.qss.advanceQuantizedState(idx, t);
            self.qss.evalXAll(t, xBuf);
            self.qss.evalQAll(t, qBuf);
            simEvalRhsAndJacobian(self.dae, self.stateVars, self.rhsExprs, n, qBuf, envVals, envDots, envDim, f0, jMat, true);
            for (let i: i32 = 0; i < n; i += 1) {
              self.qss.x0[i] = xBuf[i];
              self.qss.tx[i] = t;
              self.qss.x1[i] = f0[i];
              self.qss.diagJac[i] = jMat[i * n + i];
            }
            for (let i: i32 = 0; i < n; i += 1) {
              let acc: f64 = 0.0;
              for (let j: i32 = 0; j < n; j += 1) acc += jMat[i * n + j] * f0[j];
              self.qss.x2[i] = 0.5 * acc;
              self.qss.scheduleNextCrossing(i, t, i == idx);
            }
            stepsTaken += 1;
            simCopyF64(y, xBuf, n);
            simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
            if (recCount < maxRec) {
              timesPtr[recCount] = t;
              for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
              for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
              recCount += 1;
            }
          }
          t = tEnd;
          self.qss.evalXAll(tEnd, y);
          simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
          if (recCount < maxRec) {
            timesPtr[recCount] = t;
            for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
            recCount += 1;
          }
        },

        DaeSdeEulerMaruyama => {
          let steps: i32 = self.config.sdeSteps > 0 ? self.config.sdeSteps : 100;
          if (steps + 1 > maxRec) steps = maxRec - 1;
          let pts: i32 = self.stochasticFacet.runEulerMaruyama(
            self.stateVars,
            self.rhsExprs,
            n,
            t0,
            tEnd,
            steps,
            self.config.sdeSeed,
            envVals,
            timesPtr,
            statesPtr
          );
          recCount = pts;
          stepsTaken = pts > 0 ? pts - 1 : 0;
          t = pts > 0 ? timesPtr[pts - 1] : t0;
          for (let r: i32 = 0; r < pts; r += 1) {
            for (let i: i32 = 0; i < n; i += 1) {
              let vid: i32 = self.stateVars[i] as i32;
              if (vid >= 0 && vid < envDim) envVals[vid] = statesPtr[r * n + i];
            }
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[r * envDim + i] = envVals[i];
          }
          for (let i: i32 = 0; i < n; i += 1) y[i] = envVals[self.stateVars[i] as i32];
        },

        DaeJumpGillespie => {
          let maxEv: i32 = self.config.jumpMaxEvents > 0 ? self.config.jumpMaxEvents : 512;
          if (maxEv > maxRec) maxEv = maxRec;
          let jumpIds: ptr<i32> = self.pool.allocI32(maxEv);
          let pts: i32 = self.jumpFacet.runGillespie(
            self.stateVars,
            n,
            t0,
            tEnd,
            maxEv,
            self.config.sdeSeed,
            envVals,
            timesPtr,
            statesPtr,
            jumpIds
          );
          recCount = pts;
          stepsTaken = pts > 0 ? pts - 1 : 0;
          t = pts > 0 ? timesPtr[pts - 1] : t0;
          for (let r: i32 = 0; r < pts; r += 1) {
            for (let i: i32 = 0; i < n; i += 1) {
              let vid: i32 = self.stateVars[i] as i32;
              if (vid >= 0 && vid < envDim) envVals[vid] = statesPtr[r * n + i];
            }
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[r * envDim + i] = envVals[i];
          }
          for (let i: i32 = 0; i < n; i += 1) y[i] = envVals[self.stateVars[i] as i32];
        },

        DaeBvpCollocation => {
          // Single-shooting integration followed by BVP boundary residual evaluation
          let dt: f64 = self.config.dtInit > 0.0 ? self.config.dtInit : (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < self.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            self.tsit5.beginStep(t, dt, y);
            simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.tsit5.evalY, envVals, envDim, self.tsit5.evalK);
            while (self.tsit5.nextEval()) {
              simEvalRhsVec(self.dae, self.stateVars, self.rhsExprs, n, self.tsit5.evalY, envVals, envDim, self.tsit5.evalK);
            }
            let sr: StepResult = self.tsit5.stepResult();
            if (sr.status == StepStatus.Accepted) {
              t = self.tsit5.t;
              dt = self.tsit5.dt;
              stepsTaken += 1;
              simScatterStateToEnv(self.stateVars, y, n, envVals, envDim);
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
            } else {
              dt = self.tsit5.dt;
              rejectedSteps += 1;
              if (dt < 1.0e-15) { status = DaeSimStatus.SimConvergenceFailed; break; }
            }
          }
          if (self.bvpFacet.bcCount > 0) {
            let yaEnv: ptr<f64> = self.pool.allocF64(envDim);
            let ybEnv: ptr<f64> = self.pool.allocF64(envDim);
            let bcRes: ptr<f64> = self.pool.allocF64(self.bvpFacet.bcCount);
            simCopyF64(yaEnv, self.yCur, envDim);
            simScatterStateToEnv(self.stateVars, self.yInit, n, yaEnv, envDim);
            simCopyF64(ybEnv, envVals, envDim);
            let cnt: i32 = self.bvpFacet.evalBoundaryResiduals(yaEnv, ybEnv, envVals, bcRes);
            bvpResMax = simMaxAbsVec(bcRes, cnt);
          }
        },
        _ => {
          status = DaeSimStatus.SimInvalidConfig;
        }
      }

      simCopyF64(self.yCur, envVals, envDim);
    }

    self.lastResult = AdvancedDaeResult {
      status: status,
      stepsTaken: stepsTaken,
      rejectedSteps: rejectedSteps,
      finalTime: t,
      stlMargin: self.lastResult.stlMargin,
      homotopyStatus: self.lastHomotopyStatus,
      sbgMatchStatus: self.lastMatchStatus,
      aliasedVarCount: self.aliasTable.count,
      recordedPoints: recCount,
      timesPtr: timesPtr,
      statesPtr: statesPtr,
      envTrajPtr: envTrajPtr,
      envDim: envDim,
      bvpMaxResidual: bvpResMax,
    };
    return self.lastResult;
  }

  export fn evaluateStlMargin(self: ptr<AdvancedDaeSimulator>, rootStl: StlNodeId): f64 {
    if (self.lastResult.recordedPoints <= 0 || self.lastResult.envDim <= 0) {
      return 0.0;
    }
    let margin: f64 = self.uncertaintyFacet.evalTrajectoryRobustness(
      rootStl,
      self.lastResult.timesPtr,
      self.lastResult.envTrajPtr,
      self.lastResult.recordedPoints,
      self.lastResult.envDim
    );
    self.lastResult.stlMargin = margin;
    return margin;
  }

  export fn finalState(self: ptr<AdvancedDaeSimulator>, stateIdx: i32): f64 {
    if (stateIdx < 0 || stateIdx >= self.nStates) return 0.0;
    let vid: i32 = self.stateVars[stateIdx] as i32;
    if (vid < 0 || vid >= self.dae.varCount) return 0.0;
    return self.yCur[vid];
  }
}
