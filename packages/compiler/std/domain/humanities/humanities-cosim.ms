// SPDX-License-Identifier: AGPL-3.0-or-later
// Digital Humanities (Standoff Graph Arena, Quantitative Cliodynamics/SIR/Linguistic DAE Models,
// Nelson-Oppen Humanities Coordinator) & Multi-Physics / FMI Co-Simulation Suite
// (WasmCosimMaster, MultiphysicsPortCoupler, LiveCosimOrchestrator).
//
// Ported from:
//   - packages/runtime/src/humanities/standoff_graph_arena.ts
//   - packages/runtime/src/humanities/quantitative_models.ts
//   - packages/runtime/src/humanities/coordinator_bridge.ts
//   - packages/runtime/src/simulation/wasm_cosim.ts
//   - packages/simulate/src/core/live-cosim-orchestrator.ts
//   - packages/simulate/src/core/multiphysics-port-coupler.ts

import { stdAlloc, stdArenaMark, stdArenaReset } from "../../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../../alloc/scratch-pool";
import { DaeBinOp, DaeBuilder, DaeCausality, DaeEqKind, ExprId, VarId } from "../../dae/dae-builder";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_VAR_PARAM, daeSolve } from "../../dae/dae-model";
import { clampF64, fabs, fmax, fmin, isFiniteF64 } from "../../math/elementary";
import { StringInterner, stringInternerIntern, stringInternerNew } from "../../text/interner";

// ============================================================================
// Type-Safe Newtypes & Enums
// ============================================================================

export newtype SpanId = i32;
export newtype StandoffEdgeId = i32;
export newtype LayerId = i32;
export newtype KindId = i32;
export newtype EntityNodeId = i32;
export newtype ParticipantId = i32;
export newtype PortBindingId = i32;

export enum HumanitiesModelKind {
  Cliodynamics = 0,
  HistoricalEpidemic = 1,
  LinguisticCompetition = 2,
}

export enum HumanitiesSatStatus {
  Sat = 0,
  Unsat = 1,
  Unknown = 2,
}

export enum HumanitiesConflictKind {
  None = 0,
  DisjointClassViolation = 1,
  IdentityConflict = 2,
  LifespanViolation = 3,
  TemporalOrderingCycle = 4,
  StratigraphicInversion = 5,
  ApparatusBoundsViolation = 6,
  MeasureDurationMismatch = 7,
}

export enum CosimMethod {
  Jacobi = 0,
  GaussSeidel = 1,
}

export enum PortCouplingRole {
  MechanicalFlange = 0,
  FluidPort = 1,
  ThermalPort = 2,
  ElectricalEmtPort = 3,
  ElectroThermalDiePort = 4,
}

// ============================================================================
// 1. StandoffGraphArena (Zero-GC SoA Standoff Annotations, standoff_graph_arena.ts)
// ============================================================================

export struct StandoffGraphArena {
  textPtr: usize;
  textLen: i32;

  internerPtr: usize;
  layerCountVal: i32;
  kindCountVal: i32;

  spanCountVal: i32;
  spanCap: i32;
  spanLayerIds: ptr<i32>;
  spanKindIds: ptr<i32>;
  spanStarts: ptr<i32>;
  spanEnds: ptr<i32>;
  spanParents: ptr<i32>;
  spanFirstOutEdge: ptr<i32>;

  edgeCountVal: i32;
  edgeCap: i32;
  edgeKindIds: ptr<i32>;
  edgeSourceSpans: ptr<i32>;
  edgeTargetSpans: ptr<i32>;
  edgeLabelIds: ptr<i32>;
  edgeNextOut: ptr<i32>;

  export create(initSpanCap: i32, initEdgeCap: i32): ptr<StandoffGraphArena> {
    let sCap: i32 = initSpanCap if initSpanCap > 16 else 256;
    let eCap: i32 = initEdgeCap if initEdgeCap > 16 else 256;
    let g: ptr<StandoffGraphArena> = stdAlloc(sizeof(StandoffGraphArena) as i32) as ptr<StandoffGraphArena>;
    g.textPtr = 0;
    g.textLen = 0;
    g.internerPtr = stringInternerNew(0, 64, 2048);
    g.layerCountVal = 0;
    g.kindCountVal = 0;

    g.spanCountVal = 0;
    g.spanCap = sCap;
    g.spanLayerIds = stdAlloc(sCap * 4) as ptr<i32>;
    g.spanKindIds = stdAlloc(sCap * 4) as ptr<i32>;
    g.spanStarts = stdAlloc(sCap * 4) as ptr<i32>;
    g.spanEnds = stdAlloc(sCap * 4) as ptr<i32>;
    g.spanParents = stdAlloc(sCap * 4) as ptr<i32>;
    g.spanFirstOutEdge = stdAlloc(sCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < sCap; i += 1) {
      g.spanParents[i] = -1;
      g.spanFirstOutEdge[i] = -1;
    }

    g.edgeCountVal = 0;
    g.edgeCap = eCap;
    g.edgeKindIds = stdAlloc(eCap * 4) as ptr<i32>;
    g.edgeSourceSpans = stdAlloc(eCap * 4) as ptr<i32>;
    g.edgeTargetSpans = stdAlloc(eCap * 4) as ptr<i32>;
    g.edgeLabelIds = stdAlloc(eCap * 4) as ptr<i32>;
    g.edgeNextOut = stdAlloc(eCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < eCap; i += 1) {
      g.edgeLabelIds[i] = -1;
      g.edgeNextOut[i] = -1;
    }
    return g;
  }

  export setText(textPtr: usize, textLen: i32): void {
    this.textPtr = textPtr;
    this.textLen = textLen;
  }

  export internLayer(namePtr: usize, nameLen: i32): LayerId {
    let before: i32 = (this.internerPtr as StringInterner).count;
    let id: i32 = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    let after: i32 = (this.internerPtr as StringInterner).count;
    if (after > before) this.layerCountVal = this.layerCountVal + 1;
    return id as LayerId;
  }

  export internKind(namePtr: usize, nameLen: i32): KindId {
    let before: i32 = (this.internerPtr as StringInterner).count;
    let id: i32 = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    let after: i32 = (this.internerPtr as StringInterner).count;
    if (after > before) this.kindCountVal = this.kindCountVal + 1;
    return id as KindId;
  }

  export addSpan(layerId: LayerId, kindId: KindId, startOffset: i32, endOffset: i32, parentSpan: SpanId): SpanId {
    if ((layerId as i32) < 0 || (kindId as i32) < 0 || startOffset < 0 || startOffset > endOffset) {
      return (-1) as SpanId;
    }
    let pId: i32 = parentSpan as i32;
    if (pId != -1 && (pId < 0 || pId >= this.spanCountVal)) return (-1) as SpanId;
    if (this.spanCountVal >= this.spanCap) standoffGrowSpans(this);

    let id: i32 = this.spanCountVal;
    this.spanCountVal = id + 1;
    this.spanLayerIds[id] = layerId as i32;
    this.spanKindIds[id] = kindId as i32;
    this.spanStarts[id] = startOffset;
    this.spanEnds[id] = endOffset;
    this.spanParents[id] = pId;
    this.spanFirstOutEdge[id] = -1;
    return id as SpanId;
  }

  export addEdge(kindId: KindId, srcSpan: SpanId, tgtSpan: SpanId, labelPtr: usize, labelLen: i32): StandoffEdgeId {
    let sId: i32 = srcSpan as i32;
    let tId: i32 = tgtSpan as i32;
    if ((kindId as i32) < 0 || sId < 0 || sId >= this.spanCountVal || tId < 0 || tId >= this.spanCountVal) {
      return (-1) as StandoffEdgeId;
    }
    if (this.edgeCountVal >= this.edgeCap) standoffGrowEdges(this);

    let id: i32 = this.edgeCountVal;
    this.edgeCountVal = id + 1;
    this.edgeKindIds[id] = kindId as i32;
    this.edgeSourceSpans[id] = sId;
    this.edgeTargetSpans[id] = tId;
    this.edgeLabelIds[id] = stringInternerIntern(this.internerPtr, labelPtr, labelLen) if (labelPtr != 0 && labelLen > 0) else -1;
    this.edgeNextOut[id] = this.spanFirstOutEdge[sId];
    this.spanFirstOutEdge[sId] = id;
    return id as StandoffEdgeId;
  }

  export getSpanStart(spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return -1;
    return this.spanStarts[i];
  }

  export getSpanEnd(spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return -1;
    return this.spanEnds[i];
  }

  export getSpanLayer(spanId: SpanId): LayerId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return (-1) as LayerId;
    return this.spanLayerIds[i] as LayerId;
  }

  export getSpanParent(spanId: SpanId): SpanId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return (-1) as SpanId;
    return this.spanParents[i] as SpanId;
  }

  export queryOverlappingSpans(start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
    return standoffQueryOverlappingKernel(this, start, end, layerFilter, outIds, maxOut);
  }

  export queryContainedSpans(start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
    return standoffQueryContainedKernel(this, start, end, layerFilter, outIds, maxOut);
  }

  export getEdgesFrom(spanId: SpanId, outEdges: ptr<StandoffEdgeId>, maxOut: i32): i32 {
    return standoffEdgesFromKernel(this, spanId, outEdges, maxOut);
  }

  export spanCount(): i32 { return this.spanCountVal; }
  export edgeCount(): i32 { return this.edgeCountVal; }
  export byteLength(): i32 {
    return this.spanCap * 24 + this.edgeCap * 20;
  }

  export reset(): void {
    this.textPtr = 0;
    this.textLen = 0;
    this.spanCountVal = 0;
    this.edgeCountVal = 0;
    for (let i: i32 = 0; i < this.spanCap; i += 1) {
      this.spanParents[i] = -1;
      this.spanFirstOutEdge[i] = -1;
    }
    for (let i: i32 = 0; i < this.edgeCap; i += 1) {
      this.edgeLabelIds[i] = -1;
      this.edgeNextOut[i] = -1;
    }
  }
}

function standoffGrowSpans(g: ptr<StandoffGraphArena>): void {
  let nc: i32 = g.spanCap * 2;
  let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < g.spanCap; i += 1) {
    nl[i] = g.spanLayerIds[i]; nk[i] = g.spanKindIds[i];
    ns[i] = g.spanStarts[i]; ne[i] = g.spanEnds[i];
    np[i] = g.spanParents[i]; nf[i] = g.spanFirstOutEdge[i];
  }
  for (let i: i32 = g.spanCap; i < nc; i += 1) { np[i] = -1; nf[i] = -1; }
  g.spanLayerIds = nl; g.spanKindIds = nk; g.spanStarts = ns;
  g.spanEnds = ne; g.spanParents = np; g.spanFirstOutEdge = nf;
  g.spanCap = nc;
}

function standoffGrowEdges(g: ptr<StandoffGraphArena>): void {
  let nc: i32 = g.edgeCap * 2;
  let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < g.edgeCap; i += 1) {
    nk[i] = g.edgeKindIds[i]; ns[i] = g.edgeSourceSpans[i];
    nt[i] = g.edgeTargetSpans[i]; nl[i] = g.edgeLabelIds[i];
    nn[i] = g.edgeNextOut[i];
  }
  for (let i: i32 = g.edgeCap; i < nc; i += 1) { nl[i] = -1; nn[i] = -1; }
  g.edgeKindIds = nk; g.edgeSourceSpans = ns; g.edgeTargetSpans = nt;
  g.edgeLabelIds = nl; g.edgeNextOut = nn;
  g.edgeCap = nc;
}

@no_gc
function standoffQueryOverlappingKernel(g: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
  if (start < 0 || start > end || maxOut <= 0) return 0;
  let found: i32 = 0;
  for (let i: i32 = 0; i < g.spanCountVal; i += 1) {
    if (layerFilter >= 0 && g.spanLayerIds[i] != layerFilter) continue;
    let s: i32 = g.spanStarts[i];
    let e: i32 = g.spanEnds[i];
    let overlaps: bool = (s < end && start < e) || (s == e && start <= s && s <= end) || (start == end && s <= start && start <= e);
    if (overlaps) {
      if (found < maxOut) outIds[found] = i as SpanId;
      found += 1;
    }
  }
  return found if found < maxOut else maxOut;
}

@no_gc
function standoffQueryContainedKernel(g: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
  if (start < 0 || start > end || maxOut <= 0) return 0;
  let found: i32 = 0;
  for (let i: i32 = 0; i < g.spanCountVal; i += 1) {
    if (layerFilter >= 0 && g.spanLayerIds[i] != layerFilter) continue;
    if (g.spanStarts[i] >= start && g.spanEnds[i] <= end) {
      if (found < maxOut) outIds[found] = i as SpanId;
      found += 1;
    }
  }
  return found if found < maxOut else maxOut;
}

@no_gc
function standoffEdgesFromKernel(g: ptr<StandoffGraphArena>, spanId: SpanId, outEdges: ptr<StandoffEdgeId>, maxOut: i32): i32 {
  let sId: i32 = spanId as i32;
  if (sId < 0 || sId >= g.spanCountVal || maxOut <= 0) return 0;
  let count: i32 = 0;
  let eid: i32 = g.spanFirstOutEdge[sId];
  while (eid != -1 && count < maxOut) {
    outEdges[count] = eid as StandoffEdgeId;
    count += 1;
    eid = g.edgeNextOut[eid];
  }
  let lo: i32 = 0;
  let hi: i32 = count - 1;
  while (lo < hi) {
    let tmp: StandoffEdgeId = outEdges[lo];
    outEdges[lo] = outEdges[hi];
    outEdges[hi] = tmp;
    lo += 1;
    hi -= 1;
  }
  return count;
}

// ============================================================================
// 2. QuantitativeTextModel (Cliodynamics, SIR Epidemic, Linguistic Competition)
// ============================================================================

export struct CliodynamicsConfig {
  r: f64;
  k: f64;
  alpha: f64;
  beta: f64;
  n0: f64;
  s0: f64;
  e0: f64;

  export defaults(): CliodynamicsConfig {
    return CliodynamicsConfig { r: 0.02, k: 1.0, alpha: 0.05, beta: 0.01, n0: 0.5, s0: 1.0, e0: 0.1 };
  }
}

export struct EpidemicConfig {
  beta: f64;
  gamma: f64;
  n0: f64;
  s0: f64;
  i0: f64;
  r0: f64;

  export defaults(): EpidemicConfig {
    return EpidemicConfig { beta: 0.3, gamma: 0.1, n0: 1000.0, s0: 999.0, i0: 1.0, r0: 0.0 };
  }
}

export struct LinguisticConfig {
  prestige: f64;
  volatility: f64;
  x0: f64;

  export defaults(): LinguisticConfig {
    return LinguisticConfig { prestige: 0.65, volatility: 1.31, x0: 0.5 };
  }
}

export struct QuantitativeTextModel {
  kind: HumanitiesModelKind;
  builder: ptr<DaeBuilder>;
  paramCnt: i32;
  stateCnt: i32;

  export buildCliodynamics(cfg: CliodynamicsConfig): ptr<QuantitativeTextModel> {
    let db: ptr<DaeBuilder> = DaeBuilder.create("CliodynamicsModel" as usize, 17);
    let vN: VarId = db.addVar("N" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.n0);
    let vS: VarId = db.addVar("S" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.s0);
    let vE: VarId = db.addVar("E" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.e0);
    let vR: VarId = db.addVar("r" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.r);
    let vK: VarId = db.addVar("K" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.k if cfg.k > 0.0 else 1.0);
    let vA: VarId = db.addVar("alpha" as usize, 5, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.alpha);
    let vB: VarId = db.addVar("beta" as usize, 4, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.beta);

    let eN: ExprId = db.exprVar(vN);
    let eS: ExprId = db.exprVar(vS);
    let eE: ExprId = db.exprVar(vE);
    let eR: ExprId = db.exprVar(vR);
    let eK: ExprId = db.exprVar(vK);
    let eA: ExprId = db.exprVar(vA);
    let eB: ExprId = db.exprVar(vB);
    let one: ExprId = db.exprReal(1.0);

    // der(N) = r * N * (1 - N / K) - alpha * E * N
    let oneMinusNK: ExprId = db.exprBin(DaeBinOp.Sub, one, db.exprBin(DaeBinOp.Div, eN, eK));
    let growth: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eR, eN), oneMinusNK);
    let drag: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eA, eE), eN);
    db.addEq(DaeEqKind.Simple, db.exprDer(eN), db.exprBin(DaeBinOp.Sub, growth, drag), false);

    // der(S) = beta * N - alpha * E * S
    let tax: ExprId = db.exprBin(DaeBinOp.Mul, eB, eN);
    let drain: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eA, eE), eS);
    db.addEq(DaeEqKind.Simple, db.exprDer(eS), db.exprBin(DaeBinOp.Sub, tax, drain), false);

    // der(E) = beta * (N / K) * E - alpha * S * E
    let recruit: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eB, db.exprBin(DaeBinOp.Div, eN, eK)), eE);
    let check: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eA, eS), eE);
    db.addEq(DaeEqKind.Simple, db.exprDer(eE), db.exprBin(DaeBinOp.Sub, recruit, check), false);

    let m: ptr<QuantitativeTextModel> = stdAlloc(sizeof(QuantitativeTextModel) as i32) as ptr<QuantitativeTextModel>;
    m.kind = HumanitiesModelKind.Cliodynamics;
    m.builder = db;
    m.paramCnt = 4;
    m.stateCnt = 3;
    return m;
  }

  export buildHistoricalEpidemic(cfg: EpidemicConfig): ptr<QuantitativeTextModel> {
    let db: ptr<DaeBuilder> = DaeBuilder.create("HistoricalEpidemicModel" as usize, 23);
    let vS: VarId = db.addVar("S" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.s0);
    let vI: VarId = db.addVar("I" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.i0);
    let vR: VarId = db.addVar("R" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.r0);
    let vBeta: VarId = db.addVar("beta" as usize, 4, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.beta);
    let vGamma: VarId = db.addVar("gamma" as usize, 5, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.gamma);
    let vN0: VarId = db.addVar("N0" as usize, 2, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.n0 if cfg.n0 > 0.0 else 1000.0);

    let eS: ExprId = db.exprVar(vS);
    let eI: ExprId = db.exprVar(vI);
    let eR: ExprId = db.exprVar(vR);
    let eBeta: ExprId = db.exprVar(vBeta);
    let eGamma: ExprId = db.exprVar(vGamma);
    let eN0: ExprId = db.exprVar(vN0);

    let infFlux: ExprId = db.exprBin(DaeBinOp.Div, db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eBeta, eS), eI), eN0);
    let recFlux: ExprId = db.exprBin(DaeBinOp.Mul, eGamma, eI);

    db.addEq(DaeEqKind.Simple, db.exprDer(eS), db.exprNeg(infFlux), false);
    db.addEq(DaeEqKind.Simple, db.exprDer(eI), db.exprBin(DaeBinOp.Sub, infFlux, recFlux), false);
    db.addEq(DaeEqKind.Simple, db.exprDer(eR), recFlux, false);

    let m: ptr<QuantitativeTextModel> = stdAlloc(sizeof(QuantitativeTextModel) as i32) as ptr<QuantitativeTextModel>;
    m.kind = HumanitiesModelKind.HistoricalEpidemic;
    m.builder = db;
    m.paramCnt = 3;
    m.stateCnt = 3;
    return m;
  }

  export buildLinguisticCompetition(cfg: LinguisticConfig): ptr<QuantitativeTextModel> {
    let db: ptr<DaeBuilder> = DaeBuilder.create("LinguisticCompetitionModel" as usize, 26);
    let x0: f64 = clampF64(cfg.x0, 0.0, 1.0);
    let sVal: f64 = clampF64(cfg.prestige, 0.0, 1.0);
    let vX: VarId = db.addVar("x" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, x0);
    let vS: VarId = db.addVar("s" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, sVal);
    let vA: VarId = db.addVar("a" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.volatility);

    let eX: ExprId = db.exprVar(vX);
    let eS: ExprId = db.exprVar(vS);
    let eA: ExprId = db.exprVar(vA);
    let one: ExprId = db.exprReal(1.0);
    let oneMinusX: ExprId = db.exprBin(DaeBinOp.Sub, one, eX);
    let oneMinusS: ExprId = db.exprBin(DaeBinOp.Sub, one, eS);

    let gainA: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, oneMinusX, eS), db.exprBin(DaeBinOp.Pow, eX, eA));
    let lossA: ExprId = db.exprBin(DaeBinOp.Mul, db.exprBin(DaeBinOp.Mul, eX, oneMinusS), db.exprBin(DaeBinOp.Pow, oneMinusX, eA));
    db.addEq(DaeEqKind.Simple, db.exprDer(eX), db.exprBin(DaeBinOp.Sub, gainA, lossA), false);

    let m: ptr<QuantitativeTextModel> = stdAlloc(sizeof(QuantitativeTextModel) as i32) as ptr<QuantitativeTextModel>;
    m.kind = HumanitiesModelKind.LinguisticCompetition;
    m.builder = db;
    m.paramCnt = 2;
    m.stateCnt = 1;
    return m;
  }

  export simulate(tEnd: f64, steps: i32, outStates: ptr<f64>): i32 {
    let mPtr: usize = this.builder.toModel();
    if (mPtr == 0) return -1;
    return daeSolve(mPtr, tEnd, steps, outStates);
  }

  export varCount(): i32 { return this.builder.varCount; }
  export eqCount(): i32 { return this.builder.eqCount; }
  export paramCount(): i32 { return this.paramCnt; }
  export stateCount(): i32 { return this.stateCnt; }
  export dae(): ptr<DaeBuilder> { return this.builder; }
}

// ============================================================================
// 3. HumanitiesCoordinator (Nelson-Oppen 5-Oracle Bridge, coordinator_bridge.ts)
// ============================================================================

export struct HumanitiesCoordinator {
  internerPtr: usize;

  // Entity / Class universe
  maxEntities: i32;
  entSpanStart: ptr<i32>;
  entSpanEnd: ptr<i32>;
  entHasSpan: ptr<u8>;
  ufParent: ptr<i32>; // sameIndividual equivalence classes

  // Different individuals pairs
  diffA: ptr<i32>;
  diffB: ptr<i32>;
  diffCount: i32;

  // Ontology TBox & ABox
  subClsA: ptr<i32>; // subClass
  subClsB: ptr<i32>; // superClass
  subClsCount: i32;

  disjA: ptr<i32>;
  disjB: ptr<i32>;
  disjCount: i32;

  instEnt: ptr<i32>;
  instCls: ptr<i32>;
  instCount: i32;

  // Chronology ordering & lifespan
  beforeA: ptr<i32>;
  beforeB: ptr<i32>;
  beforeCount: i32;

  duringInner: ptr<i32>;
  duringOuter: ptr<i32>;
  duringCount: i32;

  lifePerson: ptr<i32>;
  lifeEvent: ptr<i32>;
  lifeCount: i32;

  // Stratigraphy (Harris Matrix): upperUnit is younger/above lowerUnit
  stratUpper: ptr<i32>;
  stratLower: ptr<i32>;
  stratCount: i32;

  // Textual Criticism (Stemma DAG & Apparatus span bounds)
  stemmaParent: ptr<i32>;
  stemmaChild: ptr<i32>;
  stemmaCount: i32;
  apparatusViol: bool;

  // Music Theory (Rational measure duration balance)
  musicViol: bool;

  lastStatus: HumanitiesSatStatus;
  lastConflict: HumanitiesConflictKind;
  lastIterations: i32;
  lastSharedEqs: i32;

  export create(maxEntities: i32): ptr<HumanitiesCoordinator> {
    let n: i32 = maxEntities if maxEntities > 16 else 128;
    let hc: ptr<HumanitiesCoordinator> = stdAlloc(sizeof(HumanitiesCoordinator) as i32) as ptr<HumanitiesCoordinator>;
    hc.internerPtr = stringInternerNew(0, 128, 4096);
    hc.maxEntities = n;

    hc.entSpanStart = stdAlloc(n * 4) as ptr<i32>;
    hc.entSpanEnd = stdAlloc(n * 4) as ptr<i32>;
    hc.entHasSpan = stdAlloc(n) as ptr<u8>;
    hc.ufParent = stdAlloc(n * 4) as ptr<i32>;
    for (let i: i32 = 0; i < n; i += 1) {
      hc.entSpanStart[i] = -1000000;
      hc.entSpanEnd[i] = 1000000;
      hc.entHasSpan[i] = 0;
      hc.ufParent[i] = i;
    }

    let cCap: i32 = 128;
    hc.diffA = stdAlloc(cCap * 4) as ptr<i32>;
    hc.diffB = stdAlloc(cCap * 4) as ptr<i32>;
    hc.diffCount = 0;

    hc.subClsA = stdAlloc(cCap * 4) as ptr<i32>;
    hc.subClsB = stdAlloc(cCap * 4) as ptr<i32>;
    hc.subClsCount = 0;

    hc.disjA = stdAlloc(cCap * 4) as ptr<i32>;
    hc.disjB = stdAlloc(cCap * 4) as ptr<i32>;
    hc.disjCount = 0;

    hc.instEnt = stdAlloc(cCap * 4) as ptr<i32>;
    hc.instCls = stdAlloc(cCap * 4) as ptr<i32>;
    hc.instCount = 0;

    hc.beforeA = stdAlloc(cCap * 4) as ptr<i32>;
    hc.beforeB = stdAlloc(cCap * 4) as ptr<i32>;
    hc.beforeCount = 0;

    hc.duringInner = stdAlloc(cCap * 4) as ptr<i32>;
    hc.duringOuter = stdAlloc(cCap * 4) as ptr<i32>;
    hc.duringCount = 0;

    hc.lifePerson = stdAlloc(cCap * 4) as ptr<i32>;
    hc.lifeEvent = stdAlloc(cCap * 4) as ptr<i32>;
    hc.lifeCount = 0;

    hc.stratUpper = stdAlloc(cCap * 4) as ptr<i32>;
    hc.stratLower = stdAlloc(cCap * 4) as ptr<i32>;
    hc.stratCount = 0;

    hc.stemmaParent = stdAlloc(cCap * 4) as ptr<i32>;
    hc.stemmaChild = stdAlloc(cCap * 4) as ptr<i32>;
    hc.stemmaCount = 0;
    hc.apparatusViol = false;
    hc.musicViol = false;

    hc.lastStatus = HumanitiesSatStatus.Sat;
    hc.lastConflict = HumanitiesConflictKind.None;
    hc.lastIterations = 0;
    hc.lastSharedEqs = 0;
    return hc;
  }

  export internSym(p: usize, len: i32): EntityNodeId {
    let id: i32 = stringInternerIntern(this.internerPtr, p, len);
    if (id >= this.maxEntities) return (-1) as EntityNodeId;
    return id as EntityNodeId;
  }

  export addSubClass(subCls: EntityNodeId, superCls: EntityNodeId): void {
    if (this.subClsCount >= 128) return;
    let i: i32 = this.subClsCount;
    this.subClsA[i] = subCls as i32;
    this.subClsB[i] = superCls as i32;
    this.subClsCount = i + 1;
  }

  export addDisjoint(clsA: EntityNodeId, clsB: EntityNodeId): void {
    if (this.disjCount >= 128) return;
    let i: i32 = this.disjCount;
    this.disjA[i] = clsA as i32;
    this.disjB[i] = clsB as i32;
    this.disjCount = i + 1;
  }

  export assertInstanceOf(ent: EntityNodeId, cls: EntityNodeId): void {
    if (this.instCount >= 128) return;
    let i: i32 = this.instCount;
    this.instEnt[i] = ent as i32;
    this.instCls[i] = cls as i32;
    this.instCount = i + 1;
  }

  export assertSameIndividual(a: EntityNodeId, b: EntityNodeId): void {
    let ra: i32 = hcUfFind(this.ufParent, a as i32);
    let rb: i32 = hcUfFind(this.ufParent, b as i32);
    if (ra != rb && ra >= 0 && rb >= 0) {
      this.ufParent[rb] = ra;
      this.lastSharedEqs = this.lastSharedEqs + 1;
    }
  }

  export assertDifferentIndividuals(a: EntityNodeId, b: EntityNodeId): void {
    if (this.diffCount >= 128) return;
    let i: i32 = this.diffCount;
    this.diffA[i] = a as i32;
    this.diffB[i] = b as i32;
    this.diffCount = i + 1;
  }

  export assertEntitySpan(ent: EntityNodeId, startYear: i32, endYear: i32): void {
    let id: i32 = ent as i32;
    if (id < 0 || id >= this.maxEntities) return;
    if (this.entHasSpan[id] != 0) {
      if (startYear > this.entSpanStart[id]) this.entSpanStart[id] = startYear;
      if (endYear < this.entSpanEnd[id]) this.entSpanEnd[id] = endYear;
    } else {
      this.entSpanStart[id] = startYear;
      this.entSpanEnd[id] = endYear;
      this.entHasSpan[id] = 1;
    }
  }

  export assertBefore(a: EntityNodeId, b: EntityNodeId): void {
    if (this.beforeCount >= 128) return;
    let i: i32 = this.beforeCount;
    this.beforeA[i] = a as i32;
    this.beforeB[i] = b as i32;
    this.beforeCount = i + 1;
  }

  export assertDuring(inner: EntityNodeId, outer: EntityNodeId): void {
    if (this.duringCount >= 128) return;
    let i: i32 = this.duringCount;
    this.duringInner[i] = inner as i32;
    this.duringOuter[i] = outer as i32;
    this.duringCount = i + 1;
  }

  export assertWithinLifespan(person: EntityNodeId, event: EntityNodeId): void {
    if (this.lifeCount >= 128) return;
    let i: i32 = this.lifeCount;
    this.lifePerson[i] = person as i32;
    this.lifeEvent[i] = event as i32;
    this.lifeCount = i + 1;
  }

  export assertStratigraphicAbove(upperUnit: EntityNodeId, lowerUnit: EntityNodeId): void {
    if (this.stratCount >= 128) return;
    let i: i32 = this.stratCount;
    this.stratUpper[i] = upperUnit as i32;
    this.stratLower[i] = lowerUnit as i32;
    this.stratCount = i + 1;
  }

  export assertStemmaParent(parentMs: EntityNodeId, childMs: EntityNodeId): void {
    if (this.stemmaCount >= 128) return;
    let i: i32 = this.stemmaCount;
    this.stemmaParent[i] = parentMs as i32;
    this.stemmaChild[i] = childMs as i32;
    this.stemmaCount = i + 1;
  }

  export assertApparatusSpan(startOff: i32, endOff: i32, textLen: i32): void {
    if (startOff < 0 || startOff > endOff || endOff > textLen) this.apparatusViol = true;
  }

  export assertMeasureDuration(numSum: i32, denSum: i32, expNum: i32, expDen: i32): void {
    if (denSum <= 0 || expDen <= 0 || (numSum * expDen) != (expNum * denSum)) this.musicViol = true;
  }

  export checkSat(): HumanitiesSatStatus {
    this.lastConflict = HumanitiesConflictKind.None;
    this.lastIterations = 1;

    // 1. Identity conflicts (sameIndividual vs differentIndividuals)
    for (let i: i32 = 0; i < this.diffCount; i += 1) {
      if (hcUfFind(this.ufParent, this.diffA[i]) == hcUfFind(this.ufParent, this.diffB[i])) {
        this.lastConflict = HumanitiesConflictKind.IdentityConflict;
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
    }

    // 2. Ontology Disjoint Class violation (with TBox subClassOf closure & UF congruence)
    for (let i: i32 = 0; i < this.instCount; i += 1) {
      let entI: i32 = hcUfFind(this.ufParent, this.instEnt[i]);
      let clsI: i32 = this.instCls[i];
      for (let j: i32 = i; j < this.instCount; j += 1) {
        let entJ: i32 = hcUfFind(this.ufParent, this.instEnt[j]);
        if (entI != entJ) continue;
        let clsJ: i32 = this.instCls[j];
        if (hcClassesDisjoint(this, clsI, clsJ)) {
          this.lastConflict = HumanitiesConflictKind.DisjointClassViolation;
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }
    }

    // 3. Nelson-Oppen Chronology Span Fixpoint Propagation (sameIndividual + during + withinLifespan + before)
    let mark: usize = stdArenaMark();
    let lo: ptr<i32> = stdAlloc(this.maxEntities * 4) as ptr<i32>;
    let hi: ptr<i32> = stdAlloc(this.maxEntities * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.maxEntities; i += 1) {
      lo[i] = this.entSpanStart[i];
      hi[i] = this.entSpanEnd[i];
    }
    // Merge spans across UF equivalence classes
    for (let i: i32 = 0; i < this.maxEntities; i += 1) {
      let r: i32 = hcUfFind(this.ufParent, i);
      if (r != i && this.entHasSpan[i] != 0) {
        if (lo[i] > lo[r]) lo[r] = lo[i];
        if (hi[i] < hi[r]) hi[r] = hi[i];
      }
    }

    let changed: bool = true;
    let iter: i32 = 0;
    while (changed && iter < 32) {
      changed = false;
      iter += 1;
      for (let i: i32 = 0; i < this.duringCount; i += 1) {
        let inn: i32 = hcUfFind(this.ufParent, this.duringInner[i]);
        let out: i32 = hcUfFind(this.ufParent, this.duringOuter[i]);
        if (lo[out] > lo[inn]) { lo[inn] = lo[out]; changed = true; }
        if (hi[out] < hi[inn]) { hi[inn] = hi[out]; changed = true; }
      }
      for (let i: i32 = 0; i < this.lifeCount; i += 1) {
        let p: i32 = hcUfFind(this.ufParent, this.lifePerson[i]);
        let ev: i32 = hcUfFind(this.ufParent, this.lifeEvent[i]);
        if (lo[p] > lo[ev]) { lo[ev] = lo[p]; changed = true; }
        if (hi[p] < hi[ev]) { hi[ev] = hi[p]; changed = true; }
      }
      for (let i: i32 = 0; i < this.beforeCount; i += 1) {
        let a: i32 = hcUfFind(this.ufParent, this.beforeA[i]);
        let b: i32 = hcUfFind(this.ufParent, this.beforeB[i]);
        // a ends before or at b starts
        if (lo[a] > lo[b]) { lo[b] = lo[a]; changed = true; }
        if (hi[b] < hi[a]) { hi[a] = hi[b]; changed = true; }
      }
    }
    this.lastIterations = iter;

    // Check interval consistency & lifespan bounds
    for (let i: i32 = 0; i < this.maxEntities; i += 1) {
      let r: i32 = hcUfFind(this.ufParent, i);
      if (lo[r] > hi[r]) {
        this.lastConflict = HumanitiesConflictKind.LifespanViolation if this.lifeCount > 0 else HumanitiesConflictKind.TemporalOrderingCycle;
        stdArenaReset(mark);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
    }
    for (let i: i32 = 0; i < this.beforeCount; i += 1) {
      let a: i32 = hcUfFind(this.ufParent, this.beforeA[i]);
      let b: i32 = hcUfFind(this.ufParent, this.beforeB[i]);
      if (this.entHasSpan[a] != 0 && this.entHasSpan[b] != 0 && this.entSpanStart[a] > this.entSpanEnd[b]) {
        this.lastConflict = HumanitiesConflictKind.TemporalOrderingCycle;
        stdArenaReset(mark);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
    }

    // 4. Stratigraphy (Harris Matrix): upper must not be strictly older than lower & no cycle
    for (let i: i32 = 0; i < this.stratCount; i += 1) {
      let u: i32 = this.stratUpper[i];
      let l: i32 = this.stratLower[i];
      if (u == l) {
        this.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
        stdArenaReset(mark);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
      if (this.entHasSpan[u] != 0 && this.entHasSpan[l] != 0 && lo[u] < hi[l] && hi[u] < lo[l]) {
        this.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
        stdArenaReset(mark);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
      for (let j: i32 = 0; j < this.stratCount; j += 1) {
        if (this.stratUpper[j] == l && this.stratLower[j] == u) {
          this.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
          stdArenaReset(mark);
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }
    }

    // 5. Textual Criticism & Music Theory
    if (this.apparatusViol) {
      this.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
      stdArenaReset(mark);
      this.lastStatus = HumanitiesSatStatus.Unsat;
      return this.lastStatus;
    }
    for (let i: i32 = 0; i < this.stemmaCount; i += 1) {
      if (this.stemmaParent[i] == this.stemmaChild[i]) {
        this.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
        stdArenaReset(mark);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
    }
    if (this.musicViol) {
      this.lastConflict = HumanitiesConflictKind.MeasureDurationMismatch;
      stdArenaReset(mark);
      this.lastStatus = HumanitiesSatStatus.Unsat;
      return this.lastStatus;
    }

    stdArenaReset(mark);
    this.lastStatus = HumanitiesSatStatus.Sat;
    return this.lastStatus;
  }

  export conflictKind(): HumanitiesConflictKind { return this.lastConflict; }
  export iterations(): i32 { return this.lastIterations; }
  export sharedEqualityCount(): i32 { return this.lastSharedEqs; }
}

@no_gc
function hcUfFind(parent: ptr<i32>, x: i32): i32 {
  if (x < 0) return -1;
  let r: i32 = x;
  while (parent[r] != r) r = parent[r];
  return r;
}

@no_gc
function hcIsSubClass(hc: ptr<HumanitiesCoordinator>, sub: i32, sup: i32): bool {
  if (sub == sup) return true;
  // Bounded BFS up to 16 hops
  let cur: i32 = sub;
  for (let hop: i32 = 0; hop < 16; hop += 1) {
    let foundNext: bool = false;
    for (let i: i32 = 0; i < hc.subClsCount; i += 1) {
      if (hc.subClsA[i] == cur) {
        if (hc.subClsB[i] == sup) return true;
        cur = hc.subClsB[i];
        foundNext = true;
        break;
      }
    }
    if (!foundNext) break;
  }
  return false;
}

@no_gc
function hcClassesDisjoint(hc: ptr<HumanitiesCoordinator>, clsA: i32, clsB: i32): bool {
  for (let i: i32 = 0; i < hc.disjCount; i += 1) {
    let dA: i32 = hc.disjA[i];
    let dB: i32 = hc.disjB[i];
    if ((hcIsSubClass(hc, clsA, dA) && hcIsSubClass(hc, clsB, dB)) ||
        (hcIsSubClass(hc, clsA, dB) && hcIsSubClass(hc, clsB, dA))) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// 4. WasmCosimMaster (Jacobi & Gauss-Seidel FMI Co-Simulation Master, wasm_cosim.ts)
// ============================================================================

export struct WasmCosimMaster {
  method: CosimMethod;
  maxIterations: i32;
  tolerance: f64;
  relaxation: f64;

  // Participants SoA
  partCount: i32;
  partCap: i32;
  partFmiVer: ptr<i32>;
  partStepRatio: ptr<i32>;
  partVarOffset: ptr<i32>;
  partVarCount: ptr<i32>;
  partDecayRate: ptr<f64>;  // linear internal dynamics dx/dt = -rate*x + gain*u
  partInputGain: ptr<f64>;

  // Flat Variable Value Buffers (zero-copy SoA)
  totalVars: i32;
  varCap: i32;
  varVals: ptr<f64>;
  varPrevVals: ptr<f64>;

  // Couplings SoA: dst = src * scale + offset
  cplCount: i32;
  cplCap: i32;
  cplSrcPart: ptr<i32>;
  cplSrcVr: ptr<i32>;
  cplDstPart: ptr<i32>;
  cplDstVr: ptr<i32>;
  cplScale: ptr<f64>;
  cplOffset: ptr<f64>;

  lastIters: i32;
  lastDelta: f64;

  export create(method: CosimMethod, maxIterations: i32, tolerance: f64, relaxation: f64): ptr<WasmCosimMaster> {
    let m: ptr<WasmCosimMaster> = stdAlloc(sizeof(WasmCosimMaster) as i32) as ptr<WasmCosimMaster>;
    m.method = method;
    m.maxIterations = maxIterations if maxIterations > 0 else 10;
    m.tolerance = tolerance if tolerance > 0.0 else 1e-6;
    m.relaxation = clampF64(relaxation if relaxation > 0.0 else 1.0, 0.01, 1.0);

    let pCap: i32 = 32;
    m.partCount = 0; m.partCap = pCap;
    m.partFmiVer = stdAlloc(pCap * 4) as ptr<i32>;
    m.partStepRatio = stdAlloc(pCap * 4) as ptr<i32>;
    m.partVarOffset = stdAlloc(pCap * 4) as ptr<i32>;
    m.partVarCount = stdAlloc(pCap * 4) as ptr<i32>;
    m.partDecayRate = stdAlloc(pCap * 8) as ptr<f64>;
    m.partInputGain = stdAlloc(pCap * 8) as ptr<f64>;

    let vCap: i32 = 256;
    m.totalVars = 0; m.varCap = vCap;
    m.varVals = stdAlloc(vCap * 8) as ptr<f64>;
    m.varPrevVals = stdAlloc(vCap * 8) as ptr<f64>;
    for (let i: i32 = 0; i < vCap; i += 1) { m.varVals[i] = 0.0; m.varPrevVals[i] = 0.0; }

    let cCap: i32 = 64;
    m.cplCount = 0; m.cplCap = cCap;
    m.cplSrcPart = stdAlloc(cCap * 4) as ptr<i32>;
    m.cplSrcVr = stdAlloc(cCap * 4) as ptr<i32>;
    m.cplDstPart = stdAlloc(cCap * 4) as ptr<i32>;
    m.cplDstVr = stdAlloc(cCap * 4) as ptr<i32>;
    m.cplScale = stdAlloc(cCap * 8) as ptr<f64>;
    m.cplOffset = stdAlloc(cCap * 8) as ptr<f64>;

    m.lastIters = 0;
    m.lastDelta = 0.0;
    return m;
  }

  export addParticipant(fmiVersion: i32, numVars: i32, stepRatio: i32): ParticipantId {
    let idx: i32 = this.partCount;
    if (idx >= this.partCap || this.totalVars + numVars > this.varCap) return (-1) as ParticipantId;
    let nv: i32 = numVars if numVars > 0 else 2;
    this.partFmiVer[idx] = 3 if fmiVersion == 3 else 2;
    this.partStepRatio[idx] = stepRatio if stepRatio > 0 else 1;
    this.partVarOffset[idx] = this.totalVars;
    this.partVarCount[idx] = nv;
    this.partDecayRate[idx] = 0.0;
    this.partInputGain[idx] = 0.0;
    this.totalVars = this.totalVars + nv;
    this.partCount = idx + 1;
    return idx as ParticipantId;
  }

  export setParticipantDynamics(pid: ParticipantId, decayRate: f64, inputGain: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return;
    this.partDecayRate[p] = decayRate;
    this.partInputGain[p] = inputGain;
  }

  export setVar(pid: ParticipantId, vr: i32, val: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return;
    if (vr < 0 || vr >= this.partVarCount[p]) return;
    let slot: i32 = this.partVarOffset[p] + vr;
    this.varVals[slot] = val;
    this.varPrevVals[slot] = val;
  }

  export getVar(pid: ParticipantId, vr: i32): f64 {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return 0.0;
    if (vr < 0 || vr >= this.partVarCount[p]) return 0.0;
    return this.varVals[this.partVarOffset[p] + vr];
  }

  export addCoupling(srcPid: ParticipantId, srcVr: i32, dstPid: ParticipantId, dstVr: i32, scale: f64, offset: f64): i32 {
    let idx: i32 = this.cplCount;
    if (idx >= this.cplCap) return -1;
    this.cplSrcPart[idx] = srcPid as i32;
    this.cplSrcVr[idx] = srcVr;
    this.cplDstPart[idx] = dstPid as i32;
    this.cplDstVr[idx] = dstVr;
    this.cplScale[idx] = scale;
    this.cplOffset[idx] = offset;
    this.cplCount = idx + 1;
    return idx;
  }

  export propagateCouplings(): f64 {
    return cosimPropagateKernel(this);
  }

  export step(stepSize: f64): i32 {
    return cosimStepKernel(this, stepSize);
  }

  export participantCount(): i32 { return this.partCount; }
  export couplingCount(): i32 { return this.cplCount; }
  export lastIterations(): i32 { return this.lastIters; }
  export lastMaxDelta(): f64 { return this.lastDelta; }
}

@no_gc
function cosimPropagateKernel(m: ptr<WasmCosimMaster>): f64 {
  let maxDelta: f64 = 0.0;
  let omega: f64 = m.relaxation;
  for (let i: i32 = 0; i < m.cplCount; i += 1) {
    let sp: i32 = m.cplSrcPart[i];
    let dp: i32 = m.cplDstPart[i];
    let sSlot: i32 = m.partVarOffset[sp] + m.cplSrcVr[i];
    let dSlot: i32 = m.partVarOffset[dp] + m.cplDstVr[i];
    let srcVal: f64 = m.varPrevVals[sSlot] if (m.method == CosimMethod.Jacobi) else m.varVals[sSlot];
    let target: f64 = srcVal * m.cplScale[i] + m.cplOffset[i];
    let oldVal: f64 = m.varVals[dSlot];
    let nextVal: f64 = oldVal + omega * (target - oldVal);
    let d: f64 = fabs(nextVal - oldVal);
    if (d > maxDelta) maxDelta = d;
    m.varVals[dSlot] = nextVal;
  }
  m.lastDelta = maxDelta;
  return maxDelta;
}

@no_gc
function cosimStepKernel(m: ptr<WasmCosimMaster>, stepSize: f64): i32 {
  let nVars: i32 = m.totalVars;
  let mark: usize = stdArenaMark();
  let startState: ptr<f64> = stdAlloc((nVars if nVars > 0 else 1) * 8) as ptr<f64>;
  for (let i: i32 = 0; i < nVars; i += 1) {
    startState[i] = m.varVals[i];
    m.varPrevVals[i] = m.varVals[i];
  }

  let maxIter: i32 = 1 if (m.method == CosimMethod.Jacobi) else m.maxIterations;
  let iters: i32 = 0;

  for (let iter: i32 = 0; iter < maxIter; iter += 1) {
    iters += 1;
    if (iter > 0) {
      for (let i: i32 = 0; i < m.partCount; i += 1) {
        let off: i32 = m.partVarOffset[i];
        m.varVals[off] = startState[off];
      }
    }

    if (m.method == CosimMethod.Jacobi) {
      cosimPropagateKernel(m);
      for (let p: i32 = 0; p < m.partCount; p += 1) {
        cosimAdvanceParticipant(m, p, stepSize);
      }
      for (let i: i32 = 0; i < nVars; i += 1) m.varPrevVals[i] = m.varVals[i];
      cosimPropagateKernel(m);
    } else {
      let maxD: f64 = 0.0;
      for (let p: i32 = 0; p < m.partCount; p += 1) {
        for (let c: i32 = 0; c < m.cplCount; c += 1) {
          if (m.cplDstPart[c] == p) {
            let sSlot: i32 = m.partVarOffset[m.cplSrcPart[c]] + m.cplSrcVr[c];
            let dSlot: i32 = m.partVarOffset[p] + m.cplDstVr[c];
            let target: f64 = m.varVals[sSlot] * m.cplScale[c] + m.cplOffset[c];
            let oldVal: f64 = m.varVals[dSlot];
            let nextVal: f64 = oldVal + m.relaxation * (target - oldVal);
            let diff: f64 = fabs(nextVal - oldVal);
            if (diff > maxD) maxD = diff;
            m.varVals[dSlot] = nextVal;
          }
        }
        cosimAdvanceParticipant(m, p, stepSize);
      }
      m.lastDelta = maxD;
      if (iter > 0 && maxD <= m.tolerance) break;
    }
  }

  stdArenaReset(mark);
  m.lastIters = iters;
  return iters;
}

@no_gc
function cosimAdvanceParticipant(m: ptr<WasmCosimMaster>, p: i32, dt: f64): void {
  let rate: f64 = m.partDecayRate[p];
  let gain: f64 = m.partInputGain[p];
  if (rate == 0.0 && gain == 0.0) return;
  let off: i32 = m.partVarOffset[p];
  let cnt: i32 = m.partVarCount[p];
  let ratio: i32 = m.partStepRatio[p];
  let subDt: f64 = dt / (ratio as f64);
  let x: f64 = m.varVals[off];
  let u: f64 = m.varVals[off + 1] if cnt > 1 else 0.0;
  for (let s: i32 = 0; s < ratio; s += 1) {
    // RK2 midpoint sub-step for dx/dt = -rate*x + gain*u
    let k1: f64 = -rate * x + gain * u;
    let xMid: f64 = x + 0.5 * subDt * k1;
    let k2: f64 = -rate * xMid + gain * u;
    x = x + subDt * k2;
  }
  m.varVals[off] = x;
}

// ============================================================================
// 5. MultiphysicsPortCoupler (1D-3D Conservative Interface Coupling)
// ============================================================================

export struct MultiphysicsPortCoupler {
  bindCount: i32;
  bindCap: i32;
  roles: ptr<i32>;
  axisX: ptr<f64>;
  axisY: ptr<f64>;
  axisZ: ptr<f64>;
  areaM2: ptr<f64>;
  fluidDensity: ptr<f64>;
  effectiveRadiusM: ptr<f64>;
  nominalRonOhm: ptr<f64>;
  dieTempCoeff: ptr<f64>;
  refTempDegC: ptr<f64>;
  heatCapJPerK: ptr<f64>;
  thermalResKPerW: ptr<f64>;

  // 1D & 3D Cached Interface Values SoA
  oneDMassFlow: ptr<f64>;
  oneDPressure: ptr<f64>;
  oneDForce: ptr<f64>;
  oneDOmega: ptr<f64>;
  oneDPowerLoss: ptr<f64>;

  contMassFlow: ptr<f64>;
  contPressure: ptr<f64>;
  contDispProj: ptr<f64>;
  contTorqueNm: ptr<f64>;
  has1D: ptr<u8>;
  hasCont: ptr<u8>;

  // Electro-thermal die state SoA
  etHeatFlux: ptr<f64>;
  etDieTemp: ptr<f64>;
  etUpdatedRon: ptr<f64>;
  etIntElecJ: ptr<f64>;
  etIntContJ: ptr<f64>;

  // Conservation metrics
  lastConservative: bool;
  lastMassImbalance: f64;
  lastPressureDelta: f64;
  lastEtImbalanceJ: f64;
  lastEtRelDrift: f64;

  export create(): ptr<MultiphysicsPortCoupler> {
    let cap: i32 = 32;
    let c: ptr<MultiphysicsPortCoupler> = stdAlloc(sizeof(MultiphysicsPortCoupler) as i32) as ptr<MultiphysicsPortCoupler>;
    c.bindCount = 0; c.bindCap = cap;
    c.roles = stdAlloc(cap * 4) as ptr<i32>;
    c.axisX = stdAlloc(cap * 8) as ptr<f64>;
    c.axisY = stdAlloc(cap * 8) as ptr<f64>;
    c.axisZ = stdAlloc(cap * 8) as ptr<f64>;
    c.areaM2 = stdAlloc(cap * 8) as ptr<f64>;
    c.fluidDensity = stdAlloc(cap * 8) as ptr<f64>;
    c.effectiveRadiusM = stdAlloc(cap * 8) as ptr<f64>;
    c.nominalRonOhm = stdAlloc(cap * 8) as ptr<f64>;
    c.dieTempCoeff = stdAlloc(cap * 8) as ptr<f64>;
    c.refTempDegC = stdAlloc(cap * 8) as ptr<f64>;
    c.heatCapJPerK = stdAlloc(cap * 8) as ptr<f64>;
    c.thermalResKPerW = stdAlloc(cap * 8) as ptr<f64>;

    c.oneDMassFlow = stdAlloc(cap * 8) as ptr<f64>;
    c.oneDPressure = stdAlloc(cap * 8) as ptr<f64>;
    c.oneDForce = stdAlloc(cap * 8) as ptr<f64>;
    c.oneDOmega = stdAlloc(cap * 8) as ptr<f64>;
    c.oneDPowerLoss = stdAlloc(cap * 8) as ptr<f64>;

    c.contMassFlow = stdAlloc(cap * 8) as ptr<f64>;
    c.contPressure = stdAlloc(cap * 8) as ptr<f64>;
    c.contDispProj = stdAlloc(cap * 8) as ptr<f64>;
    c.contTorqueNm = stdAlloc(cap * 8) as ptr<f64>;
    c.has1D = stdAlloc(cap) as ptr<u8>;
    c.hasCont = stdAlloc(cap) as ptr<u8>;

    c.etHeatFlux = stdAlloc(cap * 8) as ptr<f64>;
    c.etDieTemp = stdAlloc(cap * 8) as ptr<f64>;
    c.etUpdatedRon = stdAlloc(cap * 8) as ptr<f64>;
    c.etIntElecJ = stdAlloc(cap * 8) as ptr<f64>;
    c.etIntContJ = stdAlloc(cap * 8) as ptr<f64>;

    c.lastConservative = true;
    c.lastMassImbalance = 0.0;
    c.lastPressureDelta = 0.0;
    c.lastEtImbalanceJ = 0.0;
    c.lastEtRelDrift = 0.0;
    return c;
  }

  export registerBinding(
    role: PortCouplingRole,
    ax: f64,
    ay: f64,
    az: f64,
    areaM2: f64,
    fluidDensity: f64,
    effectiveRadiusM: f64,
  ): PortBindingId {
    let idx: i32 = this.bindCount;
    if (idx >= this.bindCap) return (-1) as PortBindingId;
    this.roles[idx] = role as i32;
    this.axisX[idx] = ax;
    this.axisY[idx] = ay;
    this.axisZ[idx] = az;
    this.areaM2[idx] = areaM2 if areaM2 > 0.0 else 0.01;
    this.fluidDensity[idx] = fluidDensity if fluidDensity > 0.0 else 1.225;
    this.effectiveRadiusM[idx] = effectiveRadiusM if effectiveRadiusM > 0.0 else 1.0;

    this.nominalRonOhm[idx] = 1.5e-3;
    this.dieTempCoeff[idx] = 0.004;
    this.refTempDegC[idx] = 25.0;
    this.heatCapJPerK[idx] = 40.0;
    this.thermalResKPerW[idx] = 0.05;

    this.oneDMassFlow[idx] = 0.0;
    this.oneDPressure[idx] = 101325.0;
    this.oneDForce[idx] = 0.0;
    this.oneDOmega[idx] = 0.0;
    this.oneDPowerLoss[idx] = 0.0;
    this.contMassFlow[idx] = 0.0;
    this.contPressure[idx] = 101325.0;
    this.contDispProj[idx] = 0.0;
    this.contTorqueNm[idx] = 0.0;
    this.has1D[idx] = 0;
    this.hasCont[idx] = 0;

    this.etHeatFlux[idx] = 0.0;
    this.etDieTemp[idx] = 25.0;
    this.etUpdatedRon[idx] = 1.5e-3;
    this.etIntElecJ[idx] = 0.0;
    this.etIntContJ[idx] = 0.0;

    this.bindCount = idx + 1;
    return idx as PortBindingId;
  }

  export configureElectroThermal(
    bid: PortBindingId,
    nomRon: f64,
    alphaT: f64,
    tRefDegC: f64,
    cTh: f64,
    rTh: f64,
  ): void {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return;
    this.nominalRonOhm[i] = nomRon;
    this.dieTempCoeff[i] = alphaT;
    this.refTempDegC[i] = tRefDegC;
    this.heatCapJPerK[i] = cTh if cTh > 1e-3 else 40.0;
    this.thermalResKPerW[i] = rTh if rTh > 1e-5 else 0.05;
    this.etDieTemp[i] = tRefDegC;
    this.etUpdatedRon[i] = nomRon;
  }

  export sync1DToContinuum(bid: PortBindingId, valA: f64, valB: f64, dt: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    this.has1D[i] = 1;
    let role: PortCouplingRole = this.roles[i] as PortCouplingRole;
    switch (role) {
      FluidPort => {
        this.oneDMassFlow[i] = valA;
        this.oneDPressure[i] = valB;
        return valA / (this.fluidDensity[i] * this.areaM2[i]); // normal speed m/s
      },
      MechanicalFlange => {
        this.oneDForce[i] = valA;
        return valA;
      },
      ElectricalEmtPort => {
        this.oneDOmega[i] = valA;
        return valA * this.effectiveRadiusM[i]; // tip speed m/s
      },
      ElectroThermalDiePort => {
        let pLoss: f64 = valA;
        let area: f64 = this.areaM2[i];
        let qFlux: f64 = pLoss / area;
        this.oneDPowerLoss[i] = pLoss;
        this.etHeatFlux[i] = qFlux;
        if (dt > 0.0) {
          let surfaceHeatW: f64 = qFlux * area;
          this.etIntElecJ[i] = this.etIntElecJ[i] + pLoss * dt;
          this.etIntContJ[i] = this.etIntContJ[i] + surfaceHeatW * dt;
          let coolingW: f64 = (this.etDieTemp[i] - this.refTempDegC[i]) / this.thermalResKPerW[i];
          this.etDieTemp[i] = this.etDieTemp[i] + ((surfaceHeatW - coolingW) / this.heatCapJPerK[i]) * dt;
        }
        this.etUpdatedRon[i] = this.nominalRonOhm[i] * (1.0 + this.dieTempCoeff[i] * (this.etDieTemp[i] - this.refTempDegC[i]));
        return qFlux;
      },
      _ => { return valA; }
    }
  }

  export syncContinuumTo1D(bid: PortBindingId, v0: f64, v1: f64, v2: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    this.hasCont[i] = 1;
    let role: PortCouplingRole = this.roles[i] as PortCouplingRole;
    switch (role) {
      FluidPort => {
        this.contPressure[i] = v0;
        this.contMassFlow[i] = v1;
        return v0;
      },
      MechanicalFlange => {
        let proj: f64 = v0 * this.axisX[i] + v1 * this.axisY[i] + v2 * this.axisZ[i];
        this.contDispProj[i] = proj;
        return proj;
      },
      ElectricalEmtPort => {
        let fProj: f64 = v0 * this.axisX[i] + v1 * this.axisY[i] + v2 * this.axisZ[i];
        let torque: f64 = this.effectiveRadiusM[i] * fProj;
        this.contTorqueNm[i] = torque;
        return torque;
      },
      ElectroThermalDiePort => {
        if (isFiniteF64(v0) && v0 > -273.15) {
          this.etDieTemp[i] = v0;
          this.etUpdatedRon[i] = this.nominalRonOhm[i] * (1.0 + this.dieTempCoeff[i] * (v0 - this.refTempDegC[i]));
        }
        return this.etUpdatedRon[i];
      },
      _ => { return v0; }
    }
  }

  export verifyConservation(massTol: f64, pressureTol: f64): bool {
    let maxMass: f64 = 0.0;
    let maxPres: f64 = 0.0;
    let maxEtJ: f64 = 0.0;
    let maxEtRel: f64 = 0.0;

    for (let i: i32 = 0; i < this.bindCount; i += 1) {
      let role: PortCouplingRole = this.roles[i] as PortCouplingRole;
      if (role == PortCouplingRole.FluidPort && this.has1D[i] != 0 && this.hasCont[i] != 0) {
        let imb: f64 = fabs(this.oneDMassFlow[i] + this.contMassFlow[i]);
        let pd: f64 = fabs(this.oneDPressure[i] - this.contPressure[i]);
        if (imb > maxMass) maxMass = imb;
        if (pd > maxPres) maxPres = pd;
      } else if (role == PortCouplingRole.ElectroThermalDiePort) {
        let imbJ: f64 = fabs(this.etIntElecJ[i] - this.etIntContJ[i]);
        let denom: f64 = fmax(1e-12, fabs(this.etIntElecJ[i]));
        let rel: f64 = imbJ / denom;
        if (imbJ > maxEtJ) maxEtJ = imbJ;
        if (rel > maxEtRel) maxEtRel = rel;
      }
    }

    this.lastMassImbalance = maxMass;
    this.lastPressureDelta = maxPres;
    this.lastEtImbalanceJ = maxEtJ;
    this.lastEtRelDrift = maxEtRel;
    let okMass: bool = massTol <= 0.0 || maxMass <= massTol;
    let okPres: bool = pressureTol <= 0.0 || maxPres <= pressureTol;
    this.lastConservative = okMass && okPres && maxEtRel < 1e-6;
    return this.lastConservative;
  }

  export isConservative(): bool { return this.lastConservative; }
  export massFluxImbalance(): f64 { return this.lastMassImbalance; }
  export pressureDelta(): f64 { return this.lastPressureDelta; }
  export electroThermalRelDrift(): f64 { return this.lastEtRelDrift; }
  export getDieTemp(bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    return this.etDieTemp[i] if (i >= 0 && i < this.bindCount) else 0.0;
  }
  export getUpdatedRon(bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    return this.etUpdatedRon[i] if (i >= 0 && i < this.bindCount) else 0.0;
  }
}

// ============================================================================
// 6. LiveCosimOrchestrator (1D-3D FSI Master with Aitken Dynamic Relaxation)
// ============================================================================

export struct LiveCosimOrchestrator {
  macroDt: f64;
  lbmSubSteps: i32;
  mass: f64;
  stiffness: f64;
  baseDamping: f64;

  // Aitken dynamic relaxation parameters & state
  useAitken: bool;
  aitkenOmegaVal: f64;
  aitkenMinOmega: f64;
  aitkenMaxOmega: f64;
  prevResidual: f64;
  relaxedDisp: f64;
  prevStructDisp: f64;
  stepIndex: i32;

  // Synchronized multi-physics state
  curTime: f64;
  pos: f64;
  vel: f64;
  accel: f64;
  lastThrust: f64;
  lastDrag: f64;
  structCompliance: f64;
  structVel: f64;

  coupler: ptr<MultiphysicsPortCoupler>;
  lastConservativeVal: bool;

  export create(macroDt: f64, lbmSubSteps: i32, mass: f64, stiffness: f64, baseDamping: f64): ptr<LiveCosimOrchestrator> {
    let o: ptr<LiveCosimOrchestrator> = stdAlloc(sizeof(LiveCosimOrchestrator) as i32) as ptr<LiveCosimOrchestrator>;
    o.macroDt = macroDt if macroDt > 0.0 else 0.005;
    o.lbmSubSteps = lbmSubSteps if lbmSubSteps > 0 else 5;
    o.mass = mass if mass > 0.0 else 1.0;
    o.stiffness = stiffness;
    o.baseDamping = baseDamping;

    o.useAitken = false;
    o.aitkenOmegaVal = 0.5;
    o.aitkenMinOmega = 0.05;
    o.aitkenMaxOmega = 1.0;
    o.prevResidual = 0.0;
    o.relaxedDisp = 0.0;
    o.prevStructDisp = 0.0;
    o.stepIndex = 0;

    o.curTime = 0.0;
    o.pos = 0.0;
    o.vel = 0.0;
    o.accel = 0.0;
    o.lastThrust = 0.0;
    o.lastDrag = 0.0;
    o.structCompliance = 0.0;
    o.structVel = 0.0;
    o.coupler = 0 as ptr<MultiphysicsPortCoupler>;
    o.lastConservativeVal = true;
    return o;
  }

  export enableAitken(initialOmega: f64, minOmega: f64, maxOmega: f64): void {
    this.useAitken = true;
    this.aitkenOmegaVal = clampF64(initialOmega, 0.01, 1.0);
    this.aitkenMinOmega = minOmega if minOmega > 0.0 else 0.05;
    this.aitkenMaxOmega = maxOmega if maxOmega > this.aitkenMinOmega else 1.0;
  }

  export attachPortCoupler(coupler: ptr<MultiphysicsPortCoupler>): void {
    this.coupler = coupler;
  }

  export step(thrustN: f64, cfdDragN: f64, feaDispM: f64): f64 {
    let dt: f64 = this.macroDt;
    this.stepIndex = this.stepIndex + 1;

    // 1. Aitken dynamic relaxation for FSI added-mass stabilization
    let rawDisp: f64 = this.structCompliance;
    let effDisp: f64 = rawDisp;
    if (this.useAitken) {
      let residual: f64 = rawDisp - this.relaxedDisp;
      if (this.stepIndex > 1 && fabs(residual - this.prevResidual) > 1e-12) {
        let deltaR: f64 = residual - this.prevResidual;
        let newOmega: f64 = -this.aitkenOmegaVal * (this.prevResidual / deltaR);
        this.aitkenOmegaVal = clampF64(newOmega, this.aitkenMinOmega, this.aitkenMaxOmega);
      }
      this.relaxedDisp = this.relaxedDisp + this.aitkenOmegaVal * residual;
      this.prevResidual = residual;
      effDisp = this.relaxedDisp;
    }

    let sVel: f64 = (effDisp - this.prevStructDisp) / dt;
    this.prevStructDisp = effDisp;
    this.structVel = sVel;

    // 2. CFD sub-cycled aerodynamic drag + 1D symplectic Euler integration
    let aeroDrag: f64 = fabs(cfdDragN);
    let velSign: f64 = -1.0 if this.vel < 0.0 else 1.0;
    let signedDrag: f64 = velSign * aeroDrag;
    let netForce: f64 = thrustN - this.stiffness * this.pos - this.baseDamping * this.vel - signedDrag;
    let a: f64 = netForce / this.mass;
    let newVel: f64 = this.vel + a * dt;
    let newPos: f64 = this.pos + newVel * dt;

    this.accel = a;
    this.vel = newVel;
    this.pos = newPos;
    this.lastThrust = thrustN;
    this.lastDrag = aeroDrag;
    this.structCompliance = feaDispM;
    this.curTime = this.curTime + dt;

    if ((this.coupler as usize) != 0) {
      this.lastConservativeVal = this.coupler.verifyConservation(1e-6, 1.0);
    }
    return this.pos;
  }

  export position(): f64 { return this.pos; }
  export velocity(): f64 { return this.vel; }
  export acceleration(): f64 { return this.accel; }
  export structuralCompliance(): f64 { return this.structCompliance; }
  export structuralVelocity(): f64 { return this.structVel; }
  export aitkenOmega(): f64 { return this.aitkenOmegaVal; }
  export appliedThrust(): f64 { return this.lastThrust; }
  export aerodynamicDrag(): f64 { return this.lastDrag; }
  export time(): f64 { return this.curTime; }
  export isConservative(): bool { return this.lastConservativeVal; }
}
