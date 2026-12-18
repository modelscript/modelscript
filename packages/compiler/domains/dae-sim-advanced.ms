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
} from "../std/numeric/ode/integrators";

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

  export defaults(): AdvancedDaeConfig {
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
    cfg.sdeSeed = 1337i64;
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
function simCopyF64(dst: ptr<f64>, src: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@no_gc
function simScatterStateToEnv(stateVars: ptr<VarId>, yState: ptr<f64>, nStates: i32, envVals: ptr<f64>, envDim: i32): void {
  for (let i: i32 = 0; i < nStates; i += 1) {
    let vid: i32 = stateVars[i] as i32;
    if (vid >= 0 && vid < envDim) {
      envVals[vid] = yState[i];
    }
  }
}

@no_gc
function simEvalRhsVec(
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
    outF[i] = evalDaeExpr(dae, eid, envVals) if (eid as i32) >= 0 else 0.0;
  }
}

@no_gc
function simEvalRhsAndJacobian(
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
      outF[row] = evalDaeExpr(dae, eid, envVals) if (eid as i32) >= 0 else 0.0;
    }
    return;
  }

  for (let i: i32 = 0; i < envDim; i += 1) envDots[i] = 0.0;
  for (let col: i32 = 0; col < nStates; col += 1) {
    let vid: i32 = stateVars[col] as i32;
    if (vid >= 0 && vid < envDim) envDots[vid] = 1.0;
    for (let row: i32 = 0; row < nStates; row += 1) {
      let eid: ExprId = rhsExprs[row];
      let dv: DualVal = evalDaeExprDual(dae, eid, envVals, envDots) if (eid as i32) >= 0 else DualVal { val: 0.0, dot: 0.0 };
      if (col == 0) outF[row] = dv.val;
      outJ[row * nStates + col] = dv.dot;
    }
    if (vid >= 0 && vid < envDim) envDots[vid] = 0.0;
  }
}

@no_gc
function simRecordPoint(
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
function simMaxAbsVec(v: ptr<f64>, n: i32): f64 {
  let m: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let a: f64 = fabs(v[i]);
    if (!isFiniteF64(a)) return a;
    if (a > m) m = a;
  }
  return m;
}

@no_gc
function simEvalTapeForwardSafe(tape: ptr<AdTape>, varVals: ptr<f64>, numVars: i32, tBuf: ptr<f64>): void {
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
      tBuf[i] = varVals[a] if (a >= 0 && a < numVars) else 0.0;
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
function simEvalTapeReverseSafe(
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
function simEvalTapesSystemSafe(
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
    outR[row] = tBuf[outIdx] if (outIdx >= 0 && outIdx < tape.length) else 0.0;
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

  export create(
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

    let envCap: i32 = dae.varCount if (dae as usize) != 0 && dae.varCount > 16 else 64;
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

  export dispose(): void {
    if ((this.homotopy as usize) != 0) {
      this.homotopy.dispose();
      this.homotopy = 0 as ptr<HomotopySolver>;
    }
    if (this.ownsPool && (this.pool as usize) != 0) {
      this.pool.dispose();
      this.pool = 0 as ptr<ScratchPool>;
    }
  }

  export addStateEquation(
    varId: VarId,
    rhsExpr: ExprId,
    y0: f64
  ): SimEqId {
    if (this.nStates >= this.stateCap) {
      let nc: i32 = this.stateCap * 2;
      let nv: ptr<VarId> = stdAlloc(nc * 4) as ptr<VarId>;
      let nr: ptr<ExprId> = stdAlloc(nc * 4) as ptr<ExprId>;
      let ny: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.nStates; i += 1) {
        nv[i] = this.stateVars[i];
        nr[i] = this.rhsExprs[i];
        ny[i] = this.yInit[i];
      }
      this.stateVars = nv;
      this.rhsExprs = nr;
      this.yInit = ny;
      this.stateCap = nc;
    }
    let idx: i32 = this.nStates;
    this.stateVars[idx] = varId;
    this.rhsExprs[idx] = rhsExpr;
    this.yInit[idx] = y0;
    let vid: i32 = varId as i32;
    if (vid >= 0 && vid < this.dae.varCount) {
      this.yCur[vid] = y0;
    }
    this.nStates = idx + 1;
    return idx as SimEqId;
  }

  export registerVectorAlias(
    elimVarId: i32,
    targetVarId: i32,
    lo: i32,
    hi: i32,
    elimOff: i32,
    targetOff: i32,
    elimLen: i32,
    relSign: i32
  ): bool {
    return this.aliasTable.tryAddVectorAlias(
      elimVarId,
      targetVarId,
      SbgInterval.make(lo, 1, hi),
      elimOff,
      targetOff,
      elimLen,
      relSign
    );
  }

  export addVectorCoupling(
    dims: i32,
    eqDom: ptr<SbgSet>,
    unkDom: ptr<SbgSet>,
    eqArenaId: i32,
    unkArenaId: i32,
    gainPtr: ptr<i32>,
    offPtr: ptr<i32>
  ): SbgEdgeId {
    if (this.sbgGraph.dims != dims && dims > 0) {
      this.sbgGraph = SbgGraph.create(dims, 0 as ptr<SbgSet>, 0 as ptr<SbgSet>, 0 as ptr<SbgPwlMap>, 0 as ptr<SbgPwlMap>);
    }
    let eqNode: SbgNodeId = this.sbgGraph.addNode(SbgNodeKind.Equation, eqArenaId, eqDom);
    let unkNode: SbgNodeId = this.sbgGraph.addNode(SbgNodeKind.StateDer, unkArenaId, unkDom);
    return this.sbgGraph.addEdge(eqNode, unkNode, eqDom, gainPtr, offPtr);
  }

  // Runs SBG vector alias resolution, connected components, and bipartite matching.
  export causalizeVectorSystem(): SbgMatchResult {
    sbgAliasResolveHot(this.aliasTable);

    // If caller did not populate custom array nodes, synthesize 1D SBG graph from registered states
    if (this.sbgGraph.nodeCount == 0 && this.nStates > 0) {
      let n: i32 = this.nStates;
      let domSet: ptr<SbgSet> = SbgSet.fromInterval(1, 1, n);
      let g: ptr<SbgGraph> = SbgGraph.create(
        1,
        domSet,
        domSet,
        SbgPwlMap.identity(domSet),
        SbgPwlMap.identity(domSet)
      );
      let gain: ptr<i32> = this.pool.allocI32(1);
      let off: ptr<i32> = this.pool.allocI32(1);
      gain[0] = 1;
      off[0] = 0;
      for (let i: i32 = 0; i < n; i += 1) {
        let ptSet: ptr<SbgSet> = SbgSet.fromInterval(i + 1, 1, i + 1);
        let eqN: SbgNodeId = g.addNode(SbgNodeKind.Equation, i, ptSet);
        let unN: SbgNodeId = g.addNode(SbgNodeKind.StateDer, this.stateVars[i] as i32, ptSet);
        g.addEdge(eqN, unN, ptSet, gain, off);
      }
      this.sbgGraph = g;
    }

    let _comps: ptr<SbgPwlMap> = this.sbgGraph.connectedComponents();
    let mr: SbgMatchResult = this.sbgGraph.matchBipartite();
    this.lastMatchStatus = mr.status;
    this.lastResult.sbgMatchStatus = mr.status;
    this.lastResult.aliasedVarCount = this.aliasTable.count;
    if (mr.isFullEquationMatch && this.lastResult.status == DaeSimStatus.SimPending) {
      this.lastResult.status = DaeSimStatus.SimCausalized;
    }
    return mr;
  }

  // Solves initialization either via compiled AdTapes or via reverse-communication on registered DAE RHS.
  export initializeHomotopy(
    tapes: ptr<usize>,
    outIndices: ptr<i32>,
    z0: ptr<f64>,
    totalVars: i32,
    outZ: ptr<f64>
  ): HomotopyStatus {
    let n: i32 = this.nStates if this.nStates > 0 else (totalVars if totalVars > 0 else 1);
    if ((this.homotopy as usize) == 0 || this.homotopy.n != n) {
      if ((this.homotopy as usize) != 0) this.homotopy.dispose();
      this.homotopy = HomotopySolver.create(n, this.config.homotopyStrategy, this.pool);
    }

    let zStart: ptr<f64> = z0 if (z0 as usize) != 0 else this.yInit;
    let st: HomotopyStatus = HomotopyStatus.Pending;

    if ((tapes as usize) != 0) {
      let tv: i32 = totalVars if totalVars > n else n;
      let maxTapeLen: i32 = 1;
      for (let r: i32 = 0; r < n; r += 1) {
        let tr: ptr<AdTape> = tapes[r] as ptr<AdTape>;
        if (tr.length > maxTapeLen) maxTapeLen = tr.length;
      }
      with (scratchScope(this.pool)) {
        let tBuf: ptr<f64> = this.pool.allocF64(maxTapeLen);
        let dtBuf: ptr<f64> = this.pool.allocF64(maxTapeLen);
        let gradsBuf: ptr<f64> = this.pool.allocF64(tv);
        let rVec: ptr<f64> = this.pool.allocF64(n);
        let jMat: ptr<f64> = this.pool.allocF64(n * n);

        this.homotopy.beginReverseComm(zStart);
        while (this.homotopy.needsEval()) {
          let zEval: ptr<f64> = this.homotopy.evalZ();
          let needJ: bool = this.homotopy.evalNeedsJacobian();
          simEvalTapesSystemSafe(n, tapes, outIndices, zEval, tv, tBuf, dtBuf, gradsBuf, rVec, jMat, needJ);
          this.homotopy.submitEval(rVec, jMat);
        }
        st = this.homotopy.status;
        if ((outZ as usize) != 0) {
          simCopyF64(outZ, this.homotopy.z, n);
        }
      }
    } else if (this.nStates > 0) {
      let envDim: i32 = this.dae.varCount if this.dae.varCount > n else n;
      with (scratchScope(this.pool)) {
        let envVals: ptr<f64> = this.pool.allocF64(envDim);
        let envDots: ptr<f64> = this.pool.allocF64(envDim);
        let rVec: ptr<f64> = this.pool.allocF64(n);
        let jMat: ptr<f64> = this.pool.allocF64(n * n);
        simCopyF64(envVals, this.yCur, envDim);

        this.homotopy.beginReverseComm(zStart);
        while (this.homotopy.needsEval()) {
          let zEval: ptr<f64> = this.homotopy.evalZ();
          let needJ: bool = this.homotopy.evalNeedsJacobian();
          simEvalRhsAndJacobian(
            this.dae,
            this.stateVars,
            this.rhsExprs,
            n,
            zEval,
            envVals,
            envDots,
            envDim,
            rVec,
            jMat,
            needJ
          );
          this.homotopy.submitEval(rVec, jMat);
        }
        st = this.homotopy.status;
        if ((outZ as usize) != 0) {
          simCopyF64(outZ, this.homotopy.z, n);
        }
      }
    } else {
      st = HomotopyStatus.Diverged;
    }

    this.lastHomotopyStatus = st;
    this.lastResult.homotopyStatus = st;
    if (st == HomotopyStatus.Converged) {
      if ((outZ as usize) != 0 && this.nStates > 0) {
        simCopyF64(this.yInit, outZ, this.nStates);
        simScatterStateToEnv(this.stateVars, outZ, this.nStates, this.yCur, this.dae.varCount);
      }
      this.lastResult.status = DaeSimStatus.SimInitialized;
    }
    return st;
  }

  ensureWorkspaces(n: i32): void {
    if (this.wsDim == n && (this.tsit5 as usize) != 0) return;
    let atol: f64 = this.config.atol;
    let rtol: f64 = this.config.rtol;
    this.tsit5 = Tsit5Workspace.create(this.pool, n, atol, rtol);
    this.radau5 = Radau5Workspace.create(this.pool, n, atol, rtol);
    this.rodas4p = Rodas4PWorkspace.create(this.pool, n, atol, rtol);
    this.trbdf2 = TrBdf2Workspace.create(this.pool, n, atol, rtol);
    this.qss = QssWorkspace.create(this.pool, n, this.config.qssOrder, this.config.qssLiqss, atol, rtol);
    this.wsDim = n;
  }

  export integrate(): AdvancedDaeResult {
    let n: i32 = this.nStates;
    let t0: f64 = this.config.t0;
    let tEnd: f64 = this.config.tEnd;
    if (n <= 0 || tEnd < t0 || this.config.maxSteps <= 0) {
      this.lastResult.status = DaeSimStatus.SimInvalidConfig;
      return this.lastResult;
    }

    this.ensureWorkspaces(n);

    let envDim: i32 = this.dae.varCount if this.dae.varCount > n else n;
    let maxRec: i32 = this.config.maxSteps + 2;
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

    with (scratchScope(this.pool)) {
      let y: ptr<f64> = this.pool.allocF64(n);
      let yNew: ptr<f64> = this.pool.allocF64(n);
      let f0: ptr<f64> = this.pool.allocF64(n);
      let fStage: ptr<f64> = this.pool.allocF64(n);
      let dfdt: ptr<f64> = this.pool.allocF64(n);
      let jMat: ptr<f64> = this.pool.allocF64(n * n);
      let yStage: ptr<f64> = this.pool.allocF64(n);
      let envVals: ptr<f64> = this.pool.allocF64(envDim);
      let envDots: ptr<f64> = this.pool.allocF64(envDim);

      simCopyF64(y, this.yInit, n);
      simCopyF64(envVals, this.yCur, envDim);
      simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
      for (let i: i32 = 0; i < n; i += 1) dfdt[i] = 0.0;

      // Record initial point
      timesPtr[0] = t0;
      for (let i: i32 = 0; i < n; i += 1) statesPtr[i] = y[i];
      for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[i] = envVals[i];
      recCount = 1;

      if (this.delayFacet.channelCount() > 0) {
        this.delayFacet.recordHistory(t0, envVals, envDim);
      }

      switch (this.config.integrator) {
        DaeTsit5 => {
          let dt: f64 = this.config.dtInit if this.config.dtInit > 0.0 else (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < this.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            this.tsit5.beginStep(t, dt, y);
            simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.tsit5.evalY, envVals, envDim, this.tsit5.evalK);
            while (this.tsit5.nextEval()) {
              simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.tsit5.evalY, envVals, envDim, this.tsit5.evalK);
            }
            let sr: StepResult = this.tsit5.stepResult();
            if (sr.status == StepStatus.Accepted) {
              t = this.tsit5.t;
              dt = this.tsit5.dt;
              stepsTaken += 1;
              simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
              if (this.delayFacet.channelCount() > 0) {
                this.delayFacet.recordHistory(t, envVals, envDim);
              }
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
            } else {
              dt = this.tsit5.dt;
              rejectedSteps += 1;
              if (dt < 1.0e-15) {
                status = DaeSimStatus.SimConvergenceFailed;
                break;
              }
            }
          }
        },

        DaeRadau5 => {
          let dt: f64 = this.config.dtInit if this.config.dtInit > 0.0 else (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < this.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(this.dae, this.stateVars, this.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!this.radau5.factorDecoupled(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            this.radau5.resetStages();
            let newtonOk: bool = false;
            for (let it: i32 = 0; it < 10; it += 1) {
              for (let stg: i32 = 0; stg < 3; stg += 1) {
                this.radau5.evalStageY(stg, y, yStage);
                let fDst: ptr<f64> = ((this.radau5.fAll as usize) + ((stg * n * 8) as usize)) as ptr<f64>;
                simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, yStage, envVals, envDim, fDst);
              }
              let _mr: f64 = this.radau5.stageResidual(dt, false, 0 as ptr<f64>);
              let delta: f64 = this.radau5.newtonSolveAndUpdate(y);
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
            let err: f64 = this.radau5.errorEstimate(dt, false, 0 as ptr<f64>, f0, y);
            if (err <= 1.0 || dt <= 1.0e-12) {
              this.radau5.acceptStep(y);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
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
          let dt: f64 = this.config.dtInit if this.config.dtInit > 0.0 else (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < this.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(this.dae, this.stateVars, this.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!this.rodas4p.assembleAndFactor(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            let stOk: bool = this.rodas4p.stageStep(1, dt, false, 0 as ptr<f64>, y, f0, dfdt);
            for (let stg: i32 = 2; stg <= 6 && stOk; stg += 1) {
              simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.rodas4p.yStage, envVals, envDim, fStage);
              stOk = this.rodas4p.stageStep(stg, dt, false, 0 as ptr<f64>, y, fStage, dfdt);
            }
            let err: f64 = this.rodas4p.errorNormAndFinish(y, yNew);
            if (err <= 1.0 || dt <= 1.0e-12) {
              simCopyF64(y, yNew, n);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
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
          let dt: f64 = this.config.dtInit if this.config.dtInit > 0.0 else (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < this.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            simEvalRhsAndJacobian(this.dae, this.stateVars, this.rhsExprs, n, y, envVals, envDots, envDim, f0, jMat, true);
            if (!this.trbdf2.assembleAndFactor(dt, false, 0 as ptr<f64>, jMat)) {
              dt *= 0.5;
              rejectedSteps += 1;
              if (dt < 1.0e-14) { status = DaeSimStatus.SimSingularSystem; break; }
              continue;
            }
            for (let i: i32 = 0; i < n; i += 1) {
              this.trbdf2.yGamma[i] = y[i] + 0.5 * TRBDF2_GAMMA * dt * f0[i];
            }
            for (let it: i32 = 0; it < 8; it += 1) {
              simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.trbdf2.yGamma, envVals, envDim, this.trbdf2.fGamma);
              let d1: f64 = this.trbdf2.trStageNewtonStep(dt, false, 0 as ptr<f64>, y, f0);
              if (d1 < 1.0e-4) break;
            }
            for (let i: i32 = 0; i < n; i += 1) {
              this.trbdf2.yNew[i] = this.trbdf2.yGamma[i];
            }
            for (let it: i32 = 0; it < 8; it += 1) {
              simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.trbdf2.yNew, envVals, envDim, this.trbdf2.fNew);
              let d2: f64 = this.trbdf2.bdf2StageNewtonStep(dt, false, 0 as ptr<f64>, y);
              if (d2 < 1.0e-4) break;
            }
            simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.trbdf2.yNew, envVals, envDim, this.trbdf2.fNew);
            let err: f64 = this.trbdf2.errorEstimate(dt, y, f0);
            if (err <= 1.0 || dt <= 1.0e-12) {
              simCopyF64(y, this.trbdf2.yNew, n);
              t += dt;
              stepsTaken += 1;
              simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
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
          let qBuf: ptr<f64> = this.pool.allocF64(n);
          let xBuf: ptr<f64> = this.pool.allocF64(n);
          this.qss.init(t0, y);
          this.qss.evalQAll(t0, qBuf);
          simEvalRhsAndJacobian(this.dae, this.stateVars, this.rhsExprs, n, qBuf, envVals, envDots, envDim, f0, jMat, true);
          for (let i: i32 = 0; i < n; i += 1) {
            this.qss.x1[i] = f0[i];
            this.qss.diagJac[i] = jMat[i * n + i];
          }
          for (let i: i32 = 0; i < n; i += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < n; j += 1) acc += jMat[i * n + j] * f0[j];
            this.qss.x2[i] = 0.5 * acc;
            this.qss.scheduleNextCrossing(i, t0, true);
          }

          while (stepsTaken < this.config.maxSteps) {
            let idx: i32 = this.qss.findMinEvent();
            if (idx < 0) break;
            let tNext: f64 = this.qss.nextEventTime[idx];
            if (tNext > tEnd) break;
            t = tNext;
            this.qss.advanceQuantizedState(idx, t);
            this.qss.evalXAll(t, xBuf);
            this.qss.evalQAll(t, qBuf);
            simEvalRhsAndJacobian(this.dae, this.stateVars, this.rhsExprs, n, qBuf, envVals, envDots, envDim, f0, jMat, true);
            for (let i: i32 = 0; i < n; i += 1) {
              this.qss.x0[i] = xBuf[i];
              this.qss.tx[i] = t;
              this.qss.x1[i] = f0[i];
              this.qss.diagJac[i] = jMat[i * n + i];
            }
            for (let i: i32 = 0; i < n; i += 1) {
              let acc: f64 = 0.0;
              for (let j: i32 = 0; j < n; j += 1) acc += jMat[i * n + j] * f0[j];
              this.qss.x2[i] = 0.5 * acc;
              this.qss.scheduleNextCrossing(i, t, i == idx);
            }
            stepsTaken += 1;
            simCopyF64(y, xBuf, n);
            simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
            if (recCount < maxRec) {
              timesPtr[recCount] = t;
              for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
              for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
              recCount += 1;
            }
          }
          t = tEnd;
          this.qss.evalXAll(tEnd, y);
          simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
          if (recCount < maxRec) {
            timesPtr[recCount] = t;
            for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
            recCount += 1;
          }
        },

        DaeSdeEulerMaruyama => {
          let steps: i32 = this.config.sdeSteps if this.config.sdeSteps > 0 else 100;
          if (steps + 1 > maxRec) steps = maxRec - 1;
          let pts: i32 = this.stochasticFacet.runEulerMaruyama(
            this.stateVars,
            this.rhsExprs,
            n,
            t0,
            tEnd,
            steps,
            this.config.sdeSeed,
            envVals,
            timesPtr,
            statesPtr
          );
          recCount = pts;
          stepsTaken = pts - 1 if pts > 0 else 0;
          t = timesPtr[pts - 1] if pts > 0 else t0;
          for (let r: i32 = 0; r < pts; r += 1) {
            for (let i: i32 = 0; i < n; i += 1) {
              let vid: i32 = this.stateVars[i] as i32;
              if (vid >= 0 && vid < envDim) envVals[vid] = statesPtr[r * n + i];
            }
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[r * envDim + i] = envVals[i];
          }
          for (let i: i32 = 0; i < n; i += 1) y[i] = envVals[this.stateVars[i] as i32];
        },

        DaeJumpGillespie => {
          let maxEv: i32 = this.config.jumpMaxEvents if this.config.jumpMaxEvents > 0 else 512;
          if (maxEv > maxRec) maxEv = maxRec;
          let jumpIds: ptr<i32> = this.pool.allocI32(maxEv);
          let pts: i32 = this.jumpFacet.runGillespie(
            this.stateVars,
            n,
            t0,
            tEnd,
            maxEv,
            this.config.sdeSeed,
            envVals,
            timesPtr,
            statesPtr,
            jumpIds
          );
          recCount = pts;
          stepsTaken = pts - 1 if pts > 0 else 0;
          t = timesPtr[pts - 1] if pts > 0 else t0;
          for (let r: i32 = 0; r < pts; r += 1) {
            for (let i: i32 = 0; i < n; i += 1) {
              let vid: i32 = this.stateVars[i] as i32;
              if (vid >= 0 && vid < envDim) envVals[vid] = statesPtr[r * n + i];
            }
            for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[r * envDim + i] = envVals[i];
          }
          for (let i: i32 = 0; i < n; i += 1) y[i] = envVals[this.stateVars[i] as i32];
        },

        DaeBvpCollocation => {
          // Single-shooting integration followed by BVP boundary residual evaluation
          let dt: f64 = this.config.dtInit if this.config.dtInit > 0.0 else (tEnd - t0) * 0.05;
          while (t < tEnd - 1.0e-13 && stepsTaken < this.config.maxSteps) {
            if (t + dt > tEnd) dt = tEnd - t;
            this.tsit5.beginStep(t, dt, y);
            simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.tsit5.evalY, envVals, envDim, this.tsit5.evalK);
            while (this.tsit5.nextEval()) {
              simEvalRhsVec(this.dae, this.stateVars, this.rhsExprs, n, this.tsit5.evalY, envVals, envDim, this.tsit5.evalK);
            }
            let sr: StepResult = this.tsit5.stepResult();
            if (sr.status == StepStatus.Accepted) {
              t = this.tsit5.t;
              dt = this.tsit5.dt;
              stepsTaken += 1;
              simScatterStateToEnv(this.stateVars, y, n, envVals, envDim);
              if (recCount < maxRec) {
                timesPtr[recCount] = t;
                for (let i: i32 = 0; i < n; i += 1) statesPtr[recCount * n + i] = y[i];
                for (let i: i32 = 0; i < envDim; i += 1) envTrajPtr[recCount * envDim + i] = envVals[i];
                recCount += 1;
              }
            } else {
              dt = this.tsit5.dt;
              rejectedSteps += 1;
              if (dt < 1.0e-15) { status = DaeSimStatus.SimConvergenceFailed; break; }
            }
          }
          if (this.bvpFacet.bcCount > 0) {
            let yaEnv: ptr<f64> = this.pool.allocF64(envDim);
            let ybEnv: ptr<f64> = this.pool.allocF64(envDim);
            let bcRes: ptr<f64> = this.pool.allocF64(this.bvpFacet.bcCount);
            simCopyF64(yaEnv, this.yCur, envDim);
            simScatterStateToEnv(this.stateVars, this.yInit, n, yaEnv, envDim);
            simCopyF64(ybEnv, envVals, envDim);
            let cnt: i32 = this.bvpFacet.evalBoundaryResiduals(yaEnv, ybEnv, envVals, bcRes);
            bvpResMax = simMaxAbsVec(bcRes, cnt);
          }
        },
        _ => {
          status = DaeSimStatus.SimInvalidConfig;
        }
      }

      simCopyF64(this.yCur, envVals, envDim);
    }

    this.lastResult = AdvancedDaeResult {
      status: status,
      stepsTaken: stepsTaken,
      rejectedSteps: rejectedSteps,
      finalTime: t,
      stlMargin: this.lastResult.stlMargin,
      homotopyStatus: this.lastHomotopyStatus,
      sbgMatchStatus: this.lastMatchStatus,
      aliasedVarCount: this.aliasTable.count,
      recordedPoints: recCount,
      timesPtr: timesPtr,
      statesPtr: statesPtr,
      envTrajPtr: envTrajPtr,
      envDim: envDim,
      bvpMaxResidual: bvpResMax,
    };
    return this.lastResult;
  }

  export evaluateStlMargin(rootStl: StlNodeId): f64 {
    if (this.lastResult.recordedPoints <= 0 || this.lastResult.envDim <= 0) {
      return 0.0;
    }
    let margin: f64 = this.uncertaintyFacet.evalTrajectoryRobustness(
      rootStl,
      this.lastResult.timesPtr,
      this.lastResult.envTrajPtr,
      this.lastResult.recordedPoints,
      this.lastResult.envDim
    );
    this.lastResult.stlMargin = margin;
    return margin;
  }

  export finalState(stateIdx: i32): f64 {
    if (stateIdx < 0 || stateIdx >= this.nStates) return 0.0;
    let vid: i32 = this.stateVars[stateIdx] as i32;
    if (vid < 0 || vid >= this.dae.varCount) return 0.0;
    return this.yCur[vid];
  }
}
