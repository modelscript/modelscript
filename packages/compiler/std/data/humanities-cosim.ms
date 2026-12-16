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

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { DaeBinOp, DaeBuilder, DaeCausality, DaeEqKind, ExprId, VarId } from "../dae/dae-builder";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_VAR_PARAM, daeSolve } from "../dae/dae-model";
import { clampF64, fabs, fmax, fmin, isFiniteF64 } from "../math/elementary";
import { StringInterner, stringInternerIntern, stringInternerNew } from "../text/interner";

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

  export fn create(initSpanCap: i32, initEdgeCap: i32): ptr<StandoffGraphArena> {
    let sCap: i32 = initSpanCap > 16 ? initSpanCap : 256;
    let eCap: i32 = initEdgeCap > 16 ? initEdgeCap : 256;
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

  export fn setText(self: ptr<StandoffGraphArena>, textPtr: usize, textLen: i32): void {
    self.textPtr = textPtr;
    self.textLen = textLen;
  }

  export fn internLayer(self: ptr<StandoffGraphArena>, namePtr: usize, nameLen: i32): LayerId {
    let before: i32 = changetype<StringInterner>(self.internerPtr).count;
    let id: i32 = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    let after: i32 = changetype<StringInterner>(self.internerPtr).count;
    if (after > before) self.layerCountVal = self.layerCountVal + 1;
    return id as LayerId;
  }

  export fn internKind(self: ptr<StandoffGraphArena>, namePtr: usize, nameLen: i32): KindId {
    let before: i32 = changetype<StringInterner>(self.internerPtr).count;
    let id: i32 = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    let after: i32 = changetype<StringInterner>(self.internerPtr).count;
    if (after > before) self.kindCountVal = self.kindCountVal + 1;
    return id as KindId;
  }

  export fn addSpan(self: ptr<StandoffGraphArena>, layerId: LayerId, kindId: KindId, startOffset: i32, endOffset: i32, parentSpan: SpanId): SpanId {
    if ((layerId as i32) < 0 || (kindId as i32) < 0 || startOffset < 0 || startOffset > endOffset) {
      return (-1) as SpanId;
    }
    let pId: i32 = parentSpan as i32;
    if (pId != -1 && (pId < 0 || pId >= self.spanCountVal)) return (-1) as SpanId;
    if (self.spanCountVal >= self.spanCap) standoffGrowSpans(self);

    let id: i32 = self.spanCountVal;
    self.spanCountVal = id + 1;
    self.spanLayerIds[id] = layerId as i32;
    self.spanKindIds[id] = kindId as i32;
    self.spanStarts[id] = startOffset;
    self.spanEnds[id] = endOffset;
    self.spanParents[id] = pId;
    self.spanFirstOutEdge[id] = -1;
    return id as SpanId;
  }

  export fn addEdge(self: ptr<StandoffGraphArena>, kindId: KindId, srcSpan: SpanId, tgtSpan: SpanId, labelPtr: usize, labelLen: i32): StandoffEdgeId {
    let sId: i32 = srcSpan as i32;
    let tId: i32 = tgtSpan as i32;
    if ((kindId as i32) < 0 || sId < 0 || sId >= self.spanCountVal || tId < 0 || tId >= self.spanCountVal) {
      return (-1) as StandoffEdgeId;
    }
    if (self.edgeCountVal >= self.edgeCap) standoffGrowEdges(self);

    let id: i32 = self.edgeCountVal;
    self.edgeCountVal = id + 1;
    self.edgeKindIds[id] = kindId as i32;
    self.edgeSourceSpans[id] = sId;
    self.edgeTargetSpans[id] = tId;
    self.edgeLabelIds[id] = (labelPtr != 0 && labelLen > 0) ? stringInternerIntern(self.internerPtr, labelPtr, labelLen) : -1;
    self.edgeNextOut[id] = self.spanFirstOutEdge[sId];
    self.spanFirstOutEdge[sId] = id;
    return id as StandoffEdgeId;
  }

  export fn getSpanStart(self: ptr<StandoffGraphArena>, spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= self.spanCountVal) return -1;
    return self.spanStarts[i];
  }

  export fn getSpanEnd(self: ptr<StandoffGraphArena>, spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= self.spanCountVal) return -1;
    return self.spanEnds[i];
  }

  export fn getSpanLayer(self: ptr<StandoffGraphArena>, spanId: SpanId): LayerId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= self.spanCountVal) return (-1) as LayerId;
    return self.spanLayerIds[i] as LayerId;
  }

  export fn getSpanParent(self: ptr<StandoffGraphArena>, spanId: SpanId): SpanId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= self.spanCountVal) return (-1) as SpanId;
    return self.spanParents[i] as SpanId;
  }

  export fn queryOverlappingSpans(self: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
    return standoffQueryOverlappingKernel(self, start, end, layerFilter, outIds, maxOut);
  }

  export fn queryContainedSpans(self: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
    return standoffQueryContainedKernel(self, start, end, layerFilter, outIds, maxOut);
  }

  export fn getEdgesFrom(self: ptr<StandoffGraphArena>, spanId: SpanId, outEdges: ptr<StandoffEdgeId>, maxOut: i32): i32 {
    return standoffEdgesFromKernel(self, spanId, outEdges, maxOut);
  }

  export fn spanCount(self: ptr<StandoffGraphArena>): i32 { return self.spanCountVal; }
  export fn edgeCount(self: ptr<StandoffGraphArena>): i32 { return self.edgeCountVal; }
  export fn byteLength(self: ptr<StandoffGraphArena>): i32 {
    return self.spanCap * 24 + self.edgeCap * 20;
  }

  export fn reset(self: ptr<StandoffGraphArena>): void {
    self.textPtr = 0;
    self.textLen = 0;
    self.spanCountVal = 0;
    self.edgeCountVal = 0;
    for (let i: i32 = 0; i < self.spanCap; i += 1) {
      self.spanParents[i] = -1;
      self.spanFirstOutEdge[i] = -1;
    }
    for (let i: i32 = 0; i < self.edgeCap; i += 1) {
      self.edgeLabelIds[i] = -1;
      self.edgeNextOut[i] = -1;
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
fn standoffQueryOverlappingKernel(g: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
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
  return found < maxOut ? found : maxOut;
}

@no_gc
fn standoffQueryContainedKernel(g: ptr<StandoffGraphArena>, start: i32, end: i32, layerFilter: i32, outIds: ptr<SpanId>, maxOut: i32): i32 {
  if (start < 0 || start > end || maxOut <= 0) return 0;
  let found: i32 = 0;
  for (let i: i32 = 0; i < g.spanCountVal; i += 1) {
    if (layerFilter >= 0 && g.spanLayerIds[i] != layerFilter) continue;
    if (g.spanStarts[i] >= start && g.spanEnds[i] <= end) {
      if (found < maxOut) outIds[found] = i as SpanId;
      found += 1;
    }
  }
  return found < maxOut ? found : maxOut;
}

@no_gc
fn standoffEdgesFromKernel(g: ptr<StandoffGraphArena>, spanId: SpanId, outEdges: ptr<StandoffEdgeId>, maxOut: i32): i32 {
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

  export fn defaults(): CliodynamicsConfig {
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

  export fn defaults(): EpidemicConfig {
    return EpidemicConfig { beta: 0.3, gamma: 0.1, n0: 1000.0, s0: 999.0, i0: 1.0, r0: 0.0 };
  }
}

export struct LinguisticConfig {
  prestige: f64;
  volatility: f64;
  x0: f64;

  export fn defaults(): LinguisticConfig {
    return LinguisticConfig { prestige: 0.65, volatility: 1.31, x0: 0.5 };
  }
}

export struct QuantitativeTextModel {
  kind: HumanitiesModelKind;
  builder: ptr<DaeBuilder>;
  paramCnt: i32;
  stateCnt: i32;

  export fn buildCliodynamics(cfg: CliodynamicsConfig): ptr<QuantitativeTextModel> {
    let db: ptr<DaeBuilder> = DaeBuilder.create("CliodynamicsModel" as usize, 17);
    let vN: VarId = db.addVar("N" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.n0);
    let vS: VarId = db.addVar("S" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.s0);
    let vE: VarId = db.addVar("E" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.e0);
    let vR: VarId = db.addVar("r" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.r);
    let vK: VarId = db.addVar("K" as usize, 1, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.k > 0.0 ? cfg.k : 1.0);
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

  export fn buildHistoricalEpidemic(cfg: EpidemicConfig): ptr<QuantitativeTextModel> {
    let db: ptr<DaeBuilder> = DaeBuilder.create("HistoricalEpidemicModel" as usize, 23);
    let vS: VarId = db.addVar("S" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.s0);
    let vI: VarId = db.addVar("I" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.i0);
    let vR: VarId = db.addVar("R" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DaeCausality.Local, 0, cfg.r0);
    let vBeta: VarId = db.addVar("beta" as usize, 4, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.beta);
    let vGamma: VarId = db.addVar("gamma" as usize, 5, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.gamma);
    let vN0: VarId = db.addVar("N0" as usize, 2, DAE_TYPE_REAL, DAE_VAR_PARAM, DaeCausality.Local, 0, cfg.n0 > 0.0 ? cfg.n0 : 1000.0);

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

  export fn buildLinguisticCompetition(cfg: LinguisticConfig): ptr<QuantitativeTextModel> {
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

  export fn simulate(self: ptr<QuantitativeTextModel>, tEnd: f64, steps: i32, outStates: ptr<f64>): i32 {
    let mPtr: usize = self.builder.toModel();
    if (mPtr == 0) return -1;
    return daeSolve(mPtr, tEnd, steps, outStates);
  }

  export fn varCount(self: ptr<QuantitativeTextModel>): i32 { return self.builder.varCount; }
  export fn eqCount(self: ptr<QuantitativeTextModel>): i32 { return self.builder.eqCount; }
  export fn paramCount(self: ptr<QuantitativeTextModel>): i32 { return self.paramCnt; }
  export fn stateCount(self: ptr<QuantitativeTextModel>): i32 { return self.stateCnt; }
  export fn dae(self: ptr<QuantitativeTextModel>): ptr<DaeBuilder> { return self.builder; }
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

  export fn create(maxEntities: i32): ptr<HumanitiesCoordinator> {
    let n: i32 = maxEntities > 16 ? maxEntities : 128;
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

  export fn internSym(self: ptr<HumanitiesCoordinator>, p: usize, len: i32): EntityNodeId {
    let id: i32 = stringInternerIntern(self.internerPtr, p, len);
    if (id >= self.maxEntities) return (-1) as EntityNodeId;
    return id as EntityNodeId;
  }

  export fn addSubClass(self: ptr<HumanitiesCoordinator>, subCls: EntityNodeId, superCls: EntityNodeId): void {
    if (self.subClsCount >= 128) return;
    let i: i32 = self.subClsCount;
    self.subClsA[i] = subCls as i32;
    self.subClsB[i] = superCls as i32;
    self.subClsCount = i + 1;
  }

  export fn addDisjoint(self: ptr<HumanitiesCoordinator>, clsA: EntityNodeId, clsB: EntityNodeId): void {
    if (self.disjCount >= 128) return;
    let i: i32 = self.disjCount;
    self.disjA[i] = clsA as i32;
    self.disjB[i] = clsB as i32;
    self.disjCount = i + 1;
  }

  export fn assertInstanceOf(self: ptr<HumanitiesCoordinator>, ent: EntityNodeId, cls: EntityNodeId): void {
    if (self.instCount >= 128) return;
    let i: i32 = self.instCount;
    self.instEnt[i] = ent as i32;
    self.instCls[i] = cls as i32;
    self.instCount = i + 1;
  }

  export fn assertSameIndividual(self: ptr<HumanitiesCoordinator>, a: EntityNodeId, b: EntityNodeId): void {
    let ra: i32 = hcUfFind(self.ufParent, a as i32);
    let rb: i32 = hcUfFind(self.ufParent, b as i32);
    if (ra != rb && ra >= 0 && rb >= 0) {
      self.ufParent[rb] = ra;
      self.lastSharedEqs = self.lastSharedEqs + 1;
    }
  }

  export fn assertDifferentIndividuals(self: ptr<HumanitiesCoordinator>, a: EntityNodeId, b: EntityNodeId): void {
    if (self.diffCount >= 128) return;
    let i: i32 = self.diffCount;
    self.diffA[i] = a as i32;
    self.diffB[i] = b as i32;
    self.diffCount = i + 1;
  }

  export fn assertEntitySpan(self: ptr<HumanitiesCoordinator>, ent: EntityNodeId, startYear: i32, endYear: i32): void {
    let id: i32 = ent as i32;
    if (id < 0 || id >= self.maxEntities) return;
    if (self.entHasSpan[id] != 0) {
      if (startYear > self.entSpanStart[id]) self.entSpanStart[id] = startYear;
      if (endYear < self.entSpanEnd[id]) self.entSpanEnd[id] = endYear;
    } else {
      self.entSpanStart[id] = startYear;
      self.entSpanEnd[id] = endYear;
      self.entHasSpan[id] = 1;
    }
  }

  export fn assertBefore(self: ptr<HumanitiesCoordinator>, a: EntityNodeId, b: EntityNodeId): void {
    if (self.beforeCount >= 128) return;
    let i: i32 = self.beforeCount;
    self.beforeA[i] = a as i32;
    self.beforeB[i] = b as i32;
    self.beforeCount = i + 1;
  }

  export fn assertDuring(self: ptr<HumanitiesCoordinator>, inner: EntityNodeId, outer: EntityNodeId): void {
    if (self.duringCount >= 128) return;
    let i: i32 = self.duringCount;
    self.duringInner[i] = inner as i32;
    self.duringOuter[i] = outer as i32;
    self.duringCount = i + 1;
  }

  export fn assertWithinLifespan(self: ptr<HumanitiesCoordinator>, person: EntityNodeId, event: EntityNodeId): void {
    if (self.lifeCount >= 128) return;
    let i: i32 = self.lifeCount;
    self.lifePerson[i] = person as i32;
    self.lifeEvent[i] = event as i32;
    self.lifeCount = i + 1;
  }

  export fn assertStratigraphicAbove(self: ptr<HumanitiesCoordinator>, upperUnit: EntityNodeId, lowerUnit: EntityNodeId): void {
    if (self.stratCount >= 128) return;
    let i: i32 = self.stratCount;
    self.stratUpper[i] = upperUnit as i32;
    self.stratLower[i] = lowerUnit as i32;
    self.stratCount = i + 1;
  }

  export fn assertStemmaParent(self: ptr<HumanitiesCoordinator>, parentMs: EntityNodeId, childMs: EntityNodeId): void {
    if (self.stemmaCount >= 128) return;
    let i: i32 = self.stemmaCount;
    self.stemmaParent[i] = parentMs as i32;
    self.stemmaChild[i] = childMs as i32;
    self.stemmaCount = i + 1;
  }

  export fn assertApparatusSpan(self: ptr<HumanitiesCoordinator>, startOff: i32, endOff: i32, textLen: i32): void {
    if (startOff < 0 || startOff > endOff || endOff > textLen) self.apparatusViol = true;
  }

  export fn assertMeasureDuration(self: ptr<HumanitiesCoordinator>, numSum: i32, denSum: i32, expNum: i32, expDen: i32): void {
    if (denSum <= 0 || expDen <= 0 || (numSum * expDen) != (expNum * denSum)) self.musicViol = true;
  }

  export fn checkSat(self: ptr<HumanitiesCoordinator>): HumanitiesSatStatus {
    self.lastConflict = HumanitiesConflictKind.None;
    self.lastIterations = 1;

    // 1. Identity conflicts (sameIndividual vs differentIndividuals)
    for (let i: i32 = 0; i < self.diffCount; i += 1) {
      if (hcUfFind(self.ufParent, self.diffA[i]) == hcUfFind(self.ufParent, self.diffB[i])) {
        self.lastConflict = HumanitiesConflictKind.IdentityConflict;
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
    }

    // 2. Ontology Disjoint Class violation (with TBox subClassOf closure & UF congruence)
    for (let i: i32 = 0; i < self.instCount; i += 1) {
      let entI: i32 = hcUfFind(self.ufParent, self.instEnt[i]);
      let clsI: i32 = self.instCls[i];
      for (let j: i32 = i; j < self.instCount; j += 1) {
        let entJ: i32 = hcUfFind(self.ufParent, self.instEnt[j]);
        if (entI != entJ) continue;
        let clsJ: i32 = self.instCls[j];
        if (hcClassesDisjoint(self, clsI, clsJ)) {
          self.lastConflict = HumanitiesConflictKind.DisjointClassViolation;
          self.lastStatus = HumanitiesSatStatus.Unsat;
          return self.lastStatus;
        }
      }
    }

    // 3. Nelson-Oppen Chronology Span Fixpoint Propagation (sameIndividual + during + withinLifespan + before)
    let mark: usize = stdArenaMark();
    let lo: ptr<i32> = stdAlloc(self.maxEntities * 4) as ptr<i32>;
    let hi: ptr<i32> = stdAlloc(self.maxEntities * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.maxEntities; i += 1) {
      lo[i] = self.entSpanStart[i];
      hi[i] = self.entSpanEnd[i];
    }
    // Merge spans across UF equivalence classes
    for (let i: i32 = 0; i < self.maxEntities; i += 1) {
      let r: i32 = hcUfFind(self.ufParent, i);
      if (r != i && self.entHasSpan[i] != 0) {
        if (lo[i] > lo[r]) lo[r] = lo[i];
        if (hi[i] < hi[r]) hi[r] = hi[i];
      }
    }

    let changed: bool = true;
    let iter: i32 = 0;
    while (changed && iter < 32) {
      changed = false;
      iter += 1;
      for (let i: i32 = 0; i < self.duringCount; i += 1) {
        let inn: i32 = hcUfFind(self.ufParent, self.duringInner[i]);
        let out: i32 = hcUfFind(self.ufParent, self.duringOuter[i]);
        if (lo[out] > lo[inn]) { lo[inn] = lo[out]; changed = true; }
        if (hi[out] < hi[inn]) { hi[inn] = hi[out]; changed = true; }
      }
      for (let i: i32 = 0; i < self.lifeCount; i += 1) {
        let p: i32 = hcUfFind(self.ufParent, self.lifePerson[i]);
        let ev: i32 = hcUfFind(self.ufParent, self.lifeEvent[i]);
        if (lo[p] > lo[ev]) { lo[ev] = lo[p]; changed = true; }
        if (hi[p] < hi[ev]) { hi[ev] = hi[p]; changed = true; }
      }
      for (let i: i32 = 0; i < self.beforeCount; i += 1) {
        let a: i32 = hcUfFind(self.ufParent, self.beforeA[i]);
        let b: i32 = hcUfFind(self.ufParent, self.beforeB[i]);
        // a ends before or at b starts
        if (lo[a] > lo[b]) { lo[b] = lo[a]; changed = true; }
        if (hi[b] < hi[a]) { hi[a] = hi[b]; changed = true; }
      }
    }
    self.lastIterations = iter;

    // Check interval consistency & lifespan bounds
    for (let i: i32 = 0; i < self.maxEntities; i += 1) {
      let r: i32 = hcUfFind(self.ufParent, i);
      if (lo[r] > hi[r]) {
        self.lastConflict = self.lifeCount > 0 ? HumanitiesConflictKind.LifespanViolation : HumanitiesConflictKind.TemporalOrderingCycle;
        stdArenaReset(mark);
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
    }
    for (let i: i32 = 0; i < self.beforeCount; i += 1) {
      let a: i32 = hcUfFind(self.ufParent, self.beforeA[i]);
      let b: i32 = hcUfFind(self.ufParent, self.beforeB[i]);
      if (self.entHasSpan[a] != 0 && self.entHasSpan[b] != 0 && self.entSpanStart[a] > self.entSpanEnd[b]) {
        self.lastConflict = HumanitiesConflictKind.TemporalOrderingCycle;
        stdArenaReset(mark);
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
    }

    // 4. Stratigraphy (Harris Matrix): upper must not be strictly older than lower & no cycle
    for (let i: i32 = 0; i < self.stratCount; i += 1) {
      let u: i32 = self.stratUpper[i];
      let l: i32 = self.stratLower[i];
      if (u == l) {
        self.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
        stdArenaReset(mark);
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
      if (self.entHasSpan[u] != 0 && self.entHasSpan[l] != 0 && lo[u] < hi[l] && hi[u] < lo[l]) {
        self.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
        stdArenaReset(mark);
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
      for (let j: i32 = 0; j < self.stratCount; j += 1) {
        if (self.stratUpper[j] == l && self.stratLower[j] == u) {
          self.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
          stdArenaReset(mark);
          self.lastStatus = HumanitiesSatStatus.Unsat;
          return self.lastStatus;
        }
      }
    }

    // 5. Textual Criticism & Music Theory
    if (self.apparatusViol) {
      self.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
      stdArenaReset(mark);
      self.lastStatus = HumanitiesSatStatus.Unsat;
      return self.lastStatus;
    }
    for (let i: i32 = 0; i < self.stemmaCount; i += 1) {
      if (self.stemmaParent[i] == self.stemmaChild[i]) {
        self.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
        stdArenaReset(mark);
        self.lastStatus = HumanitiesSatStatus.Unsat;
        return self.lastStatus;
      }
    }
    if (self.musicViol) {
      self.lastConflict = HumanitiesConflictKind.MeasureDurationMismatch;
      stdArenaReset(mark);
      self.lastStatus = HumanitiesSatStatus.Unsat;
      return self.lastStatus;
    }

    stdArenaReset(mark);
    self.lastStatus = HumanitiesSatStatus.Sat;
    return self.lastStatus;
  }

  export fn conflictKind(self: ptr<HumanitiesCoordinator>): HumanitiesConflictKind { return self.lastConflict; }
  export fn iterations(self: ptr<HumanitiesCoordinator>): i32 { return self.lastIterations; }
  export fn sharedEqualityCount(self: ptr<HumanitiesCoordinator>): i32 { return self.lastSharedEqs; }
}

@no_gc
fn hcUfFind(parent: ptr<i32>, x: i32): i32 {
  if (x < 0) return -1;
  let r: i32 = x;
  while (parent[r] != r) r = parent[r];
  return r;
}

@no_gc
fn hcIsSubClass(hc: ptr<HumanitiesCoordinator>, sub: i32, sup: i32): bool {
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
fn hcClassesDisjoint(hc: ptr<HumanitiesCoordinator>, clsA: i32, clsB: i32): bool {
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

  export fn create(method: CosimMethod, maxIterations: i32, tolerance: f64, relaxation: f64): ptr<WasmCosimMaster> {
    let m: ptr<WasmCosimMaster> = stdAlloc(sizeof(WasmCosimMaster) as i32) as ptr<WasmCosimMaster>;
    m.method = method;
    m.maxIterations = maxIterations > 0 ? maxIterations : 10;
    m.tolerance = tolerance > 0.0 ? tolerance : 1e-6;
    m.relaxation = clampF64(relaxation > 0.0 ? relaxation : 1.0, 0.01, 1.0);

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

  export fn addParticipant(self: ptr<WasmCosimMaster>, fmiVersion: i32, numVars: i32, stepRatio: i32): ParticipantId {
    let idx: i32 = self.partCount;
    if (idx >= self.partCap || self.totalVars + numVars > self.varCap) return (-1) as ParticipantId;
    let nv: i32 = numVars > 0 ? numVars : 2;
    self.partFmiVer[idx] = fmiVersion == 3 ? 3 : 2;
    self.partStepRatio[idx] = stepRatio > 0 ? stepRatio : 1;
    self.partVarOffset[idx] = self.totalVars;
    self.partVarCount[idx] = nv;
    self.partDecayRate[idx] = 0.0;
    self.partInputGain[idx] = 0.0;
    self.totalVars = self.totalVars + nv;
    self.partCount = idx + 1;
    return idx as ParticipantId;
  }

  export fn setParticipantDynamics(self: ptr<WasmCosimMaster>, pid: ParticipantId, decayRate: f64, inputGain: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= self.partCount) return;
    self.partDecayRate[p] = decayRate;
    self.partInputGain[p] = inputGain;
  }

  export fn setVar(self: ptr<WasmCosimMaster>, pid: ParticipantId, vr: i32, val: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= self.partCount) return;
    if (vr < 0 || vr >= self.partVarCount[p]) return;
    let slot: i32 = self.partVarOffset[p] + vr;
    self.varVals[slot] = val;
    self.varPrevVals[slot] = val;
  }

  export fn getVar(self: ptr<WasmCosimMaster>, pid: ParticipantId, vr: i32): f64 {
    let p: i32 = pid as i32;
    if (p < 0 || p >= self.partCount) return 0.0;
    if (vr < 0 || vr >= self.partVarCount[p]) return 0.0;
    return self.varVals[self.partVarOffset[p] + vr];
  }

  export fn addCoupling(self: ptr<WasmCosimMaster>, srcPid: ParticipantId, srcVr: i32, dstPid: ParticipantId, dstVr: i32, scale: f64, offset: f64): i32 {
    let idx: i32 = self.cplCount;
    if (idx >= self.cplCap) return -1;
    self.cplSrcPart[idx] = srcPid as i32;
    self.cplSrcVr[idx] = srcVr;
    self.cplDstPart[idx] = dstPid as i32;
    self.cplDstVr[idx] = dstVr;
    self.cplScale[idx] = scale;
    self.cplOffset[idx] = offset;
    self.cplCount = idx + 1;
    return idx;
  }

  export fn propagateCouplings(self: ptr<WasmCosimMaster>): f64 {
    return cosimPropagateKernel(self);
  }

  export fn step(self: ptr<WasmCosimMaster>, stepSize: f64): i32 {
    return cosimStepKernel(self, stepSize);
  }

  export fn participantCount(self: ptr<WasmCosimMaster>): i32 { return self.partCount; }
  export fn couplingCount(self: ptr<WasmCosimMaster>): i32 { return self.cplCount; }
  export fn lastIterations(self: ptr<WasmCosimMaster>): i32 { return self.lastIters; }
  export fn lastMaxDelta(self: ptr<WasmCosimMaster>): f64 { return self.lastDelta; }
}

@no_gc
fn cosimPropagateKernel(m: ptr<WasmCosimMaster>): f64 {
  let maxDelta: f64 = 0.0;
  let omega: f64 = m.relaxation;
  for (let i: i32 = 0; i < m.cplCount; i += 1) {
    let sp: i32 = m.cplSrcPart[i];
    let dp: i32 = m.cplDstPart[i];
    let sSlot: i32 = m.partVarOffset[sp] + m.cplSrcVr[i];
    let dSlot: i32 = m.partVarOffset[dp] + m.cplDstVr[i];
    let srcVal: f64 = (m.method == CosimMethod.Jacobi) ? m.varPrevVals[sSlot] : m.varVals[sSlot];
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
fn cosimStepKernel(m: ptr<WasmCosimMaster>, stepSize: f64): i32 {
  let nVars: i32 = m.totalVars;
  let mark: usize = stdArenaMark();
  let startState: ptr<f64> = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
  for (let i: i32 = 0; i < nVars; i += 1) {
    startState[i] = m.varVals[i];
    m.varPrevVals[i] = m.varVals[i];
  }

  let maxIter: i32 = (m.method == CosimMethod.Jacobi) ? 1 : m.maxIterations;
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
fn cosimAdvanceParticipant(m: ptr<WasmCosimMaster>, p: i32, dt: f64): void {
  let rate: f64 = m.partDecayRate[p];
  let gain: f64 = m.partInputGain[p];
  if (rate == 0.0 && gain == 0.0) return;
  let off: i32 = m.partVarOffset[p];
  let cnt: i32 = m.partVarCount[p];
  let ratio: i32 = m.partStepRatio[p];
  let subDt: f64 = dt / (ratio as f64);
  let x: f64 = m.varVals[off];
  let u: f64 = cnt > 1 ? m.varVals[off + 1] : 0.0;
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

  export fn create(): ptr<MultiphysicsPortCoupler> {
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

  export fn registerBinding(
    self: ptr<MultiphysicsPortCoupler>,
    role: PortCouplingRole,
    ax: f64,
    ay: f64,
    az: f64,
    areaM2: f64,
    fluidDensity: f64,
    effectiveRadiusM: f64,
  ): PortBindingId {
    let idx: i32 = self.bindCount;
    if (idx >= self.bindCap) return (-1) as PortBindingId;
    self.roles[idx] = role as i32;
    self.axisX[idx] = ax;
    self.axisY[idx] = ay;
    self.axisZ[idx] = az;
    self.areaM2[idx] = areaM2 > 0.0 ? areaM2 : 0.01;
    self.fluidDensity[idx] = fluidDensity > 0.0 ? fluidDensity : 1.225;
    self.effectiveRadiusM[idx] = effectiveRadiusM > 0.0 ? effectiveRadiusM : 1.0;

    self.nominalRonOhm[idx] = 1.5e-3;
    self.dieTempCoeff[idx] = 0.004;
    self.refTempDegC[idx] = 25.0;
    self.heatCapJPerK[idx] = 40.0;
    self.thermalResKPerW[idx] = 0.05;

    self.oneDMassFlow[idx] = 0.0;
    self.oneDPressure[idx] = 101325.0;
    self.oneDForce[idx] = 0.0;
    self.oneDOmega[idx] = 0.0;
    self.oneDPowerLoss[idx] = 0.0;
    self.contMassFlow[idx] = 0.0;
    self.contPressure[idx] = 101325.0;
    self.contDispProj[idx] = 0.0;
    self.contTorqueNm[idx] = 0.0;
    self.has1D[idx] = 0;
    self.hasCont[idx] = 0;

    self.etHeatFlux[idx] = 0.0;
    self.etDieTemp[idx] = 25.0;
    self.etUpdatedRon[idx] = 1.5e-3;
    self.etIntElecJ[idx] = 0.0;
    self.etIntContJ[idx] = 0.0;

    self.bindCount = idx + 1;
    return idx as PortBindingId;
  }

  export fn configureElectroThermal(
    self: ptr<MultiphysicsPortCoupler>,
    bid: PortBindingId,
    nomRon: f64,
    alphaT: f64,
    tRefDegC: f64,
    cTh: f64,
    rTh: f64,
  ): void {
    let i: i32 = bid as i32;
    if (i < 0 || i >= self.bindCount) return;
    self.nominalRonOhm[i] = nomRon;
    self.dieTempCoeff[i] = alphaT;
    self.refTempDegC[i] = tRefDegC;
    self.heatCapJPerK[i] = cTh > 1e-3 ? cTh : 40.0;
    self.thermalResKPerW[i] = rTh > 1e-5 ? rTh : 0.05;
    self.etDieTemp[i] = tRefDegC;
    self.etUpdatedRon[i] = nomRon;
  }

  export fn sync1DToContinuum(self: ptr<MultiphysicsPortCoupler>, bid: PortBindingId, valA: f64, valB: f64, dt: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= self.bindCount) return 0.0;
    self.has1D[i] = 1;
    let role: PortCouplingRole = self.roles[i] as PortCouplingRole;
    match (role) {
      FluidPort => {
        self.oneDMassFlow[i] = valA;
        self.oneDPressure[i] = valB;
        return valA / (self.fluidDensity[i] * self.areaM2[i]); // normal speed m/s
      },
      MechanicalFlange => {
        self.oneDForce[i] = valA;
        return valA;
      },
      ElectricalEmtPort => {
        self.oneDOmega[i] = valA;
        return valA * self.effectiveRadiusM[i]; // tip speed m/s
      },
      ElectroThermalDiePort => {
        let pLoss: f64 = valA;
        let area: f64 = self.areaM2[i];
        let qFlux: f64 = pLoss / area;
        self.oneDPowerLoss[i] = pLoss;
        self.etHeatFlux[i] = qFlux;
        if (dt > 0.0) {
          let surfaceHeatW: f64 = qFlux * area;
          self.etIntElecJ[i] = self.etIntElecJ[i] + pLoss * dt;
          self.etIntContJ[i] = self.etIntContJ[i] + surfaceHeatW * dt;
          let coolingW: f64 = (self.etDieTemp[i] - self.refTempDegC[i]) / self.thermalResKPerW[i];
          self.etDieTemp[i] = self.etDieTemp[i] + ((surfaceHeatW - coolingW) / self.heatCapJPerK[i]) * dt;
        }
        self.etUpdatedRon[i] = self.nominalRonOhm[i] * (1.0 + self.dieTempCoeff[i] * (self.etDieTemp[i] - self.refTempDegC[i]));
        return qFlux;
      },
      _ => { return valA; }
    }
  }

  export fn syncContinuumTo1D(self: ptr<MultiphysicsPortCoupler>, bid: PortBindingId, v0: f64, v1: f64, v2: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= self.bindCount) return 0.0;
    self.hasCont[i] = 1;
    let role: PortCouplingRole = self.roles[i] as PortCouplingRole;
    match (role) {
      FluidPort => {
        self.contPressure[i] = v0;
        self.contMassFlow[i] = v1;
        return v0;
      },
      MechanicalFlange => {
        let proj: f64 = v0 * self.axisX[i] + v1 * self.axisY[i] + v2 * self.axisZ[i];
        self.contDispProj[i] = proj;
        return proj;
      },
      ElectricalEmtPort => {
        let fProj: f64 = v0 * self.axisX[i] + v1 * self.axisY[i] + v2 * self.axisZ[i];
        let torque: f64 = self.effectiveRadiusM[i] * fProj;
        self.contTorqueNm[i] = torque;
        return torque;
      },
      ElectroThermalDiePort => {
        if (isFiniteF64(v0) && v0 > -273.15) {
          self.etDieTemp[i] = v0;
          self.etUpdatedRon[i] = self.nominalRonOhm[i] * (1.0 + self.dieTempCoeff[i] * (v0 - self.refTempDegC[i]));
        }
        return self.etUpdatedRon[i];
      },
      _ => { return v0; }
    }
  }

  export fn verifyConservation(self: ptr<MultiphysicsPortCoupler>, massTol: f64, pressureTol: f64): bool {
    let maxMass: f64 = 0.0;
    let maxPres: f64 = 0.0;
    let maxEtJ: f64 = 0.0;
    let maxEtRel: f64 = 0.0;

    for (let i: i32 = 0; i < self.bindCount; i += 1) {
      let role: PortCouplingRole = self.roles[i] as PortCouplingRole;
      if (role == PortCouplingRole.FluidPort && self.has1D[i] != 0 && self.hasCont[i] != 0) {
        let imb: f64 = fabs(self.oneDMassFlow[i] + self.contMassFlow[i]);
        let pd: f64 = fabs(self.oneDPressure[i] - self.contPressure[i]);
        if (imb > maxMass) maxMass = imb;
        if (pd > maxPres) maxPres = pd;
      } else if (role == PortCouplingRole.ElectroThermalDiePort) {
        let imbJ: f64 = fabs(self.etIntElecJ[i] - self.etIntContJ[i]);
        let denom: f64 = fmax(1e-12, fabs(self.etIntElecJ[i]));
        let rel: f64 = imbJ / denom;
        if (imbJ > maxEtJ) maxEtJ = imbJ;
        if (rel > maxEtRel) maxEtRel = rel;
      }
    }

    self.lastMassImbalance = maxMass;
    self.lastPressureDelta = maxPres;
    self.lastEtImbalanceJ = maxEtJ;
    self.lastEtRelDrift = maxEtRel;
    let okMass: bool = massTol <= 0.0 || maxMass <= massTol;
    let okPres: bool = pressureTol <= 0.0 || maxPres <= pressureTol;
    self.lastConservative = okMass && okPres && maxEtRel < 1e-6;
    return self.lastConservative;
  }

  export fn isConservative(self: ptr<MultiphysicsPortCoupler>): bool { return self.lastConservative; }
  export fn massFluxImbalance(self: ptr<MultiphysicsPortCoupler>): f64 { return self.lastMassImbalance; }
  export fn pressureDelta(self: ptr<MultiphysicsPortCoupler>): f64 { return self.lastPressureDelta; }
  export fn electroThermalRelDrift(self: ptr<MultiphysicsPortCoupler>): f64 { return self.lastEtRelDrift; }
  export fn getDieTemp(self: ptr<MultiphysicsPortCoupler>, bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    return (i >= 0 && i < self.bindCount) ? self.etDieTemp[i] : 0.0;
  }
  export fn getUpdatedRon(self: ptr<MultiphysicsPortCoupler>, bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    return (i >= 0 && i < self.bindCount) ? self.etUpdatedRon[i] : 0.0;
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

  export fn create(macroDt: f64, lbmSubSteps: i32, mass: f64, stiffness: f64, baseDamping: f64): ptr<LiveCosimOrchestrator> {
    let o: ptr<LiveCosimOrchestrator> = stdAlloc(sizeof(LiveCosimOrchestrator) as i32) as ptr<LiveCosimOrchestrator>;
    o.macroDt = macroDt > 0.0 ? macroDt : 0.005;
    o.lbmSubSteps = lbmSubSteps > 0 ? lbmSubSteps : 5;
    o.mass = mass > 0.0 ? mass : 1.0;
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

  export fn enableAitken(self: ptr<LiveCosimOrchestrator>, initialOmega: f64, minOmega: f64, maxOmega: f64): void {
    self.useAitken = true;
    self.aitkenOmegaVal = clampF64(initialOmega, 0.01, 1.0);
    self.aitkenMinOmega = minOmega > 0.0 ? minOmega : 0.05;
    self.aitkenMaxOmega = maxOmega > self.aitkenMinOmega ? maxOmega : 1.0;
  }

  export fn attachPortCoupler(self: ptr<LiveCosimOrchestrator>, coupler: ptr<MultiphysicsPortCoupler>): void {
    self.coupler = coupler;
  }

  export fn step(self: ptr<LiveCosimOrchestrator>, thrustN: f64, cfdDragN: f64, feaDispM: f64): f64 {
    let dt: f64 = self.macroDt;
    self.stepIndex = self.stepIndex + 1;

    // 1. Aitken dynamic relaxation for FSI added-mass stabilization
    let rawDisp: f64 = self.structCompliance;
    let effDisp: f64 = rawDisp;
    if (self.useAitken) {
      let residual: f64 = rawDisp - self.relaxedDisp;
      if (self.stepIndex > 1 && fabs(residual - self.prevResidual) > 1e-12) {
        let deltaR: f64 = residual - self.prevResidual;
        let newOmega: f64 = -self.aitkenOmegaVal * (self.prevResidual / deltaR);
        self.aitkenOmegaVal = clampF64(newOmega, self.aitkenMinOmega, self.aitkenMaxOmega);
      }
      self.relaxedDisp = self.relaxedDisp + self.aitkenOmegaVal * residual;
      self.prevResidual = residual;
      effDisp = self.relaxedDisp;
    }

    let sVel: f64 = (effDisp - self.prevStructDisp) / dt;
    self.prevStructDisp = effDisp;
    self.structVel = sVel;

    // 2. CFD sub-cycled aerodynamic drag + 1D symplectic Euler integration
    let aeroDrag: f64 = fabs(cfdDragN);
    let velSign: f64 = self.vel < 0.0 ? -1.0 : 1.0;
    let signedDrag: f64 = velSign * aeroDrag;
    let netForce: f64 = thrustN - self.stiffness * self.pos - self.baseDamping * self.vel - signedDrag;
    let a: f64 = netForce / self.mass;
    let newVel: f64 = self.vel + a * dt;
    let newPos: f64 = self.pos + newVel * dt;

    self.accel = a;
    self.vel = newVel;
    self.pos = newPos;
    self.lastThrust = thrustN;
    self.lastDrag = aeroDrag;
    self.structCompliance = feaDispM;
    self.curTime = self.curTime + dt;

    if ((self.coupler as usize) != 0) {
      self.lastConservativeVal = self.coupler.verifyConservation(1e-6, 1.0);
    }
    return self.pos;
  }

  export fn position(self: ptr<LiveCosimOrchestrator>): f64 { return self.pos; }
  export fn velocity(self: ptr<LiveCosimOrchestrator>): f64 { return self.vel; }
  export fn acceleration(self: ptr<LiveCosimOrchestrator>): f64 { return self.accel; }
  export fn structuralCompliance(self: ptr<LiveCosimOrchestrator>): f64 { return self.structCompliance; }
  export fn structuralVelocity(self: ptr<LiveCosimOrchestrator>): f64 { return self.structVel; }
  export fn aitkenOmega(self: ptr<LiveCosimOrchestrator>): f64 { return self.aitkenOmegaVal; }
  export fn appliedThrust(self: ptr<LiveCosimOrchestrator>): f64 { return self.lastThrust; }
  export fn aerodynamicDrag(self: ptr<LiveCosimOrchestrator>): f64 { return self.lastDrag; }
  export fn time(self: ptr<LiveCosimOrchestrator>): f64 { return self.curTime; }
  export fn isConservative(self: ptr<LiveCosimOrchestrator>): bool { return self.lastConservativeVal; }
}
